/**
 * Integration tests against a real Postgres with pgvector.
 * Run with TEST_DATABASE_URL pointing at a throwaway database owned by a
 * NON-superuser role (superusers bypass RLS, which would hide bugs).
 * OpenAI is mocked with a deterministic bag-of-words embedding.
 */
import { createHash } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

/** Set to make the next embedding calls fail with a rate limit (simulates the free tier). */
const embedControl = { failAfterCalls: Infinity, calls: 0, texts: 0 };

vi.mock('../src/llm.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/llm.js')>();
  return {
    ...real,
    EMBED_BATCH: 4,
    embed: async (texts: string[]) => {
      embedControl.calls++;
      if (embedControl.calls > embedControl.failAfterCalls) throw new real.LlmError('rate limited', 429);
      embedControl.texts += texts.length;
      return texts.map(fakeEmbedding);
    },
    briefDocument: async () => ({ summary: 'A test document.', suggested_questions: [], contains_instructions_to_ai: false }),
  };
});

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
    const { runMigrations } = await import('../src/migrate.js');
    await runMigrations(admin);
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

  const chats = new Map<string, string>();
  async function newChat(userId: string, title = 'Test chat') {
    return db.withUser(userId, async (c) => {
      const { rows } = await c.query<{ id: string }>(
        'insert into conversations (user_id, title) values ($1, $2) returning id',
        [userId, title],
      );
      return rows[0]!.id;
    });
  }
  async function defaultChat(userId: string) {
    if (!chats.has(userId)) chats.set(userId, await newChat(userId));
    return chats.get(userId)!;
  }

  async function upload(
    userId: string,
    text: string,
    familyId?: string,
    version = 1,
    names: { title: string; fileName: string } = { title: 'Fee schedule', fileName: 'fees.txt' },
    chat?: string,
  ) {
    const conversationId = chat ?? (await defaultChat(userId));
    const pathname = `${storage.userPrefix(userId)}${Math.random().toString(36).slice(2)}.txt`;
    await storage.writeLocalFile(pathname, new TextEncoder().encode(text));
    const id = await db.withUser(userId, async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `insert into documents (user_id, family_id, version, title, file_name, mime_type, size_bytes, blob_pathname, conversation_id)
         values ($1, coalesce($2, gen_random_uuid()), $3, $5, $6, 'text/plain', 10, $4, $7) returning id`,
        [userId, familyId ?? null, version, pathname, names.title, names.fileName, conversationId],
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

  it('flags a re-upload with a new name as a likely version, and merging makes it the only one searched', async () => {
    const policy = (limit: number) =>
      `Travel policy. Employees must submit expense claims within 30 days of travel. Hotel per night EUR ${limit}. ` +
      'Economy class is required for flights under six hours. Meals are reimbursed up to EUR 60 per day with receipts.';
    const user = '00000000-0000-4000-8000-0000000000c1';
    await admin.query(`insert into users (id, email, password_hash) values ($1, 'c@x.test', 'x')`, [user]);
    const oldId = await upload(user, policy(150), undefined, 1, { title: 'travel policy', fileName: 'travel-policy.pdf' });
    const other = await upload(user, 'Acme Freight GmbH invoices are payable within 45 days of delivery to Northwind.', undefined, 1, {
      title: 'acme msa',
      fileName: 'acme-msa.docx',
    });
    const newId = await upload(user, policy(180), undefined, 1, { title: 'expenses 2026', fileName: 'expenses-2026.pdf' });

    const flags = await db.withUser(user, (c) =>
      c.query<{ id: string; likely_version_of: string | null; family_id: string }>(
        'select id, likely_version_of, family_id from documents where user_id = $1',
        [user],
      ),
    );
    const byId = new Map(flags.rows.map((r) => [r.id, r]));
    expect(byId.get(newId)!.likely_version_of).toBe(byId.get(oldId)!.family_id); // same text, different name
    expect(byId.get(other)!.likely_version_of).toBeNull();

    // Until the user chooses, both answer, and each source carries its upload date.
    const before = await search(user, 'hotel per night');
    const beforeIds = before.sources.map((s) => s.documentId);
    expect(beforeIds).toContain(oldId);
    expect(beforeIds).toContain(newId);
    expect(before.sources[0]!.uploadedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const result = await db.withUser(user, (c) => ingest.mergeIntoFamily(c, user, newId, byId.get(oldId)!.family_id));
    expect(result).toBe('ok');
    const after = await search(user, 'hotel per night');
    expect(after.sources.map((s) => s.documentId)).not.toContain(oldId);
    expect(after.sources.find((s) => s.documentId === newId)!.content).toContain('EUR 180');
    const merged = await db.withUser(user, (c) =>
      c.query('select version, is_current, title, likely_version_of from documents where id = $1', [newId]),
    );
    expect(merged.rows[0]).toMatchObject({ version: 2, is_current: true, title: 'travel policy', likely_version_of: null });
    const oldChunks = await db.withUser(user, (c) =>
      c.query('select count(*)::int as n from chunks where document_id = $1', [oldId]),
    );
    expect(oldChunks.rows[0].n).toBe(0);
  });

  it('refuses to merge into another user\'s document or a document into itself', async () => {
    const mine = await upload(alice, 'A short standalone note about parking at the Rotterdam office.', undefined, 1, {
      title: 'parking note',
      fileName: 'parking.txt',
    });
    const bobsDoc = await upload(bob, 'Bob keeps his own notes here.', undefined, 1, { title: 'bob notes', fileName: 'bob.txt' });
    const familyOf = async (userId: string, id: string) =>
      (await db.withUser(userId, (c) => c.query('select family_id from documents where id = $1', [id]))).rows[0].family_id;
    const bobsFamily = await familyOf(bob, bobsDoc);
    const myFamily = await familyOf(alice, mine);
    expect(await db.withUser(alice, (c) => ingest.mergeIntoFamily(c, alice, mine, bobsFamily))).toBe('not_found');
    expect(await db.withUser(alice, (c) => ingest.mergeIntoFamily(c, alice, mine, myFamily))).toBe('conflict');
    expect(await db.withUser(alice, (c) => ingest.mergeIntoFamily(c, alice, bobsDoc, myFamily))).toBe('not_found');
  });

  it('answers in a chat come only from that chat\'s files', async () => {
    const user = '00000000-0000-4000-8000-0000000000d1';
    await admin.query(`insert into users (id, email, password_hash) values ($1, 'd@x.test', 'x')`, [user]);
    const chatA = await newChat(user, 'Contracts');
    const chatB = await newChat(user, 'Policies');
    const inA = await upload(user, 'The warehouse lease in Lyon runs until 2029 and costs EUR 40,000 per year.', undefined, 1, { title: 'lease', fileName: 'lease.txt' }, chatA);
    const inB = await upload(user, 'Employees may claim a hotel up to EUR 180 per night when travelling.', undefined, 1, { title: 'travel', fileName: 'travel.txt' }, chatB);
    const q = 'hotel per night lease Lyon';
    const searchIn = (conversationId: string) =>
      db.withUser(user, (c) => retrieval.retrieve(c, user, q, fakeEmbedding(q), { conversationId }));
    expect((await searchIn(chatA)).sources.map((s) => s.documentId)).toEqual([inA]);
    expect((await searchIn(chatB)).sources.map((s) => s.documentId)).toEqual([inB]);

    // A file with the same text in another chat is not offered as a version of it.
    const copy = await upload(user, 'The warehouse lease in Lyon runs until 2029 and costs EUR 40,000 per year.', undefined, 1, { title: 'lease', fileName: 'lease.txt' }, chatB);
    const flag = await db.withUser(user, (c) => c.query('select likely_version_of from documents where id = $1', [copy]));
    expect(flag.rows[0].likely_version_of).toBeNull();
    const familyA = (await db.withUser(user, (c) => c.query('select family_id from documents where id = $1', [inA]))).rows[0].family_id;
    expect(await db.withUser(user, (c) => ingest.mergeIntoFamily(c, user, copy, familyA))).toBe('not_found');

    // Deleting a chat takes its files with it (the route also deletes the stored files).
    await db.withUser(user, (c) => c.query('delete from conversations where id = $1', [chatA]));
    const left = await db.withUser(user, (c) => c.query('select id from documents where user_id = $1', [user]));
    expect(left.rows.map((r) => r.id).sort()).toEqual([inB, copy].sort());
    const chunks = await db.withUser(user, (c) => c.query('select count(*)::int as n from chunks where document_id = $1', [inA]));
    expect(chunks.rows[0].n).toBe(0);
  });

  it('a long document paused by a rate limit resumes where it stopped, without redoing saved batches', async () => {
    const user = '00000000-0000-4000-8000-0000000000e1';
    await admin.query(`insert into users (id, email, password_hash) values ($1, 'e@x.test', 'x')`, [user]);
    const text = Array.from({ length: 40 }, (_, i) => `Depot ${i} handled ${1000 + i} shipments in March. `.repeat(12)).join('\n\n');
    embedControl.calls = 0;
    embedControl.texts = 0;
    embedControl.failAfterCalls = 2; // two batches succeed, then the free tier says no
    const id = await upload(user, text, undefined, 1, { title: 'depots', fileName: 'depots.txt' });

    const read = () =>
      db.withUser(user, async (c) => {
        const d = await c.query('select status, error_code, chunk_count, is_current from documents where id = $1', [id]);
        const n = await c.query('select count(*)::int as n from chunks where document_id = $1', [id]);
        return { ...d.rows[0], stored: n.rows[0].n };
      });
    const paused = await read();
    expect(paused).toMatchObject({ status: 'failed', error_code: 'paused', is_current: false });
    expect(paused.stored).toBe(8); // 2 batches of 4 kept
    expect(paused.chunk_count).toBeGreaterThan(8);
    // Nothing from a half-indexed document is searchable.
    expect((await search(user, 'Depot shipments March')).sources.map((s) => s.documentId)).not.toContain(id);

    embedControl.failAfterCalls = Infinity;
    const before = embedControl.texts;
    await ingest.ingestDocument(user, id);
    const finished = await read();
    expect(finished).toMatchObject({ status: 'ready', error_code: null, is_current: true });
    expect(finished.stored).toBe(paused.chunk_count);
    expect(embedControl.texts - before).toBe(paused.chunk_count - 8); // only the missing ones were embedded
    expect((await search(user, 'Depot shipments March')).sources.map((s) => s.documentId)).toContain(id);
  });

  it('refuses a file over the per-file section cap with a clear message, without using any embeddings', async () => {
    const user = '00000000-0000-4000-8000-0000000000f1';
    await admin.query(`insert into users (id, email, password_hash) values ($1, 'f@x.test', 'x')`, [user]);
    process.env.MAX_SECTIONS_PER_FILE = '3';
    try {
      const text = Array.from({ length: 20 }, (_, i) => `Clause ${i}: the supplier delivers on time. `.repeat(20)).join('\n\n');
      embedControl.failAfterCalls = Infinity;
      const before = embedControl.texts;
      const id = await upload(user, text, undefined, 1, { title: 'big contract', fileName: 'big.txt' });
      const d = await db.withUser(user, (c) =>
        c.query('select status, error, error_permanent from documents where id = $1', [id]),
      );
      expect(d.rows[0]).toMatchObject({ status: 'failed', error_permanent: true });
      expect(d.rows[0].error).toMatch(/this free demo indexes up to 3 per file.*Split it/);
      expect(embedControl.texts).toBe(before);
    } finally {
      delete process.env.MAX_SECTIONS_PER_FILE;
    }
  });
});
