/**
 * Integration tests against a real Postgres with pgvector.
 * Run with TEST_DATABASE_URL pointing at a throwaway database owned by a
 * NON-superuser role (superusers bypass RLS, which would hide bugs).
 * OpenAI is mocked with a deterministic bag-of-words embedding.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

vi.mock('../src/llm.js', () => ({
  embed: async (texts: string[]) => texts.map(fakeEmbedding),
  briefDocument: async () => ({ summary: 'A test document.', suggested_questions: [], contains_instructions_to_ai: false }),
}));

function fakeEmbedding(text: string): number[] {
  const v = new Array<number>(1536).fill(0);
  for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    const h = createHash('sha1').update(word).digest();
    v[h.readUInt16BE(0) % 1536]! += 1;
  }
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / norm);
}

run('database behaviour', () => {
  let admin: pg.Client;
  let db: typeof import('../src/db.js');
  let ingest: typeof import('../src/ingest.js');
  let retrieval: typeof import('../src/retrieve.js');
  let storage: typeof import('../src/storage.js');
  const alice = '00000000-0000-4000-8000-00000000000a';
  const bob = '00000000-0000-4000-8000-00000000000b';

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    process.env.BLOB_READ_WRITE_TOKEN = '';
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`
      drop table if exists messages, conversations, chunks, documents, users, schema_migrations cascade;
      drop function if exists redact_messages_citing_document, app_user_id cascade;`);
    const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');
    await admin.query(await readFile(path.join(dir, '001_init.sql'), 'utf8'));
    await admin.query(
      `insert into users (id, email, password_hash) values ($1, 'a@x.test', 'x'), ($2, 'b@x.test', 'x')`,
      [alice, bob],
    );
    db = await import('../src/db.js');
    ingest = await import('../src/ingest.js');
    retrieval = await import('../src/retrieve.js');
    storage = await import('../src/storage.js');
  });

  afterAll(async () => {
    await admin?.end();
    await db?.getPool().end();
  });

  async function upload(userId: string, text: string, familyId?: string, version = 1) {
    const pathname = `${storage.userPrefix(userId)}${Math.random().toString(36).slice(2)}.txt`;
    await storage.writeLocalFile(pathname, new TextEncoder().encode(text));
    const id = await db.withUser(userId, async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `insert into documents (user_id, family_id, version, title, file_name, mime_type, size_bytes, blob_pathname)
         values ($1, coalesce($2, gen_random_uuid()), $3, 'Fee schedule', 'fees.txt', 'text/plain', 10, $4) returning id`,
        [userId, familyId ?? null, version, pathname],
      );
      return rows[0]!.id;
    });
    await ingest.ingestDocument(userId, id);
    return id;
  }

  const search = (userId: string, q: string) =>
    db.withUser(userId, (c) => retrieval.retrieve(c, userId, q, fakeEmbedding(q)));

  it("never returns another user's chunks, even without a WHERE clause", async () => {
    await upload(alice, 'The annual platform fee is 1200 dollars. Alice secret project Falcon.');
    const asBob = await search(bob, 'platform fee Falcon');
    expect(asBob.sources).toHaveLength(0);

    const raw = await db.withUser(bob, (c) => c.query('select * from chunks'));
    expect(raw.rowCount).toBe(0);

    const asAlice = await search(alice, 'platform fee');
    expect(asAlice.sources[0]?.content).toContain('1200 dollars');
  });

  it('returns nothing when no user is set on the connection', async () => {
    const { rowCount } = await db.getPool().query('select * from documents');
    expect(rowCount).toBe(0);
  });

  it("rejects writing a row into someone else's account", async () => {
    await expect(
      db.withUser(bob, (c) =>
        c.query(
          `insert into conversations (user_id, title) values ($1, 'sneaky')`,
          [alice],
        ),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('answers only from the newest version after a document is replaced', async () => {
    const v1 = await upload(alice, 'Late payment penalty is 5 percent per month.');
    const family = await db.withUser(alice, async (c) =>
      (await c.query<{ family_id: string }>('select family_id from documents where id = $1', [v1])).rows[0]!.family_id,
    );
    const v2 = await upload(alice, 'Late payment penalty is 2 percent per month.', family, 2);

    const result = await search(alice, 'late payment penalty');
    const penaltyChunks = result.sources.filter((s) => s.content.includes('penalty'));
    expect(penaltyChunks.map((s) => s.documentId)).toEqual([v2]);

    const state = await db.withUser(alice, (c) =>
      c.query<{ id: string; is_current: boolean; chunks: number }>(
        `select d.id, d.is_current, (select count(*)::int from chunks where document_id = d.id) as chunks
           from documents d where family_id = $1 order by version`,
        [family],
      ),
    );
    expect(state.rows).toEqual([
      { id: v1, is_current: false, chunks: 0 },
      { id: v2, is_current: true, chunks: 1 },
    ]);
  });

  it('deleting a document removes its chunks and redacts answers that cited it', async () => {
    const docId = await upload(alice, 'Office opens at 9am.');
    const messageId = await db.withUser(alice, async (c) => {
      const conv = await c.query<{ id: string }>(
        `insert into conversations (user_id) values ($1) returning id`,
        [alice],
      );
      const { rows } = await c.query<{ id: string }>(
        `insert into messages (conversation_id, user_id, role, content, citations, cited_document_ids)
         values ($1, $2, 'assistant', 'The office opens at 9am [1].', '[{"text":"Office opens at 9am."}]', $3)
         returning id`,
        [conv.rows[0]!.id, alice, [docId]],
      );
      return rows[0]!.id;
    });

    await db.withUser(alice, (c) => c.query('delete from documents where id = $1', [docId]));

    const after = await db.withUser(alice, async (c) => ({
      chunks: (await c.query('select 1 from chunks where document_id = $1', [docId])).rowCount,
      message: (await c.query('select content, status, citations from messages where id = $1', [messageId])).rows[0],
    }));
    expect(after.chunks).toBe(0);
    expect(after.message.status).toBe('redacted');
    expect(after.message.content).not.toContain('9am');
    expect(after.message.citations).toEqual([]);
  });

  it('marks unreadable files as failed with a useful message', async () => {
    const id = await upload(alice, '   \n\n  ');
    const doc = await db.withUser(alice, (c) =>
      c.query<{ status: string; error: string }>('select status, error from documents where id = $1', [id]),
    );
    expect(doc.rows[0]).toMatchObject({ status: 'failed', error: 'This document contains no text.' });
  });
});
