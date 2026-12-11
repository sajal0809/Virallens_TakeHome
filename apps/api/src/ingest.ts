import { chunkDocument, embeddingText, type Chunk } from './chunk.js';
import type { AllowedMimeType } from './config.js';
import { toVector, withUser } from './db.js';
import { briefDocument, embed, LlmError } from './llm.js';
import { parseDocument, UnreadableDocumentError } from './parse.js';
import { readFileBytes } from './storage.js';

const MAX_CHUNKS = 4000; // ~6M characters; keeps a single ingestion inside the function time limit

/**
 * Parse → chunk → embed → store → promote. The new version only becomes
 * searchable (is_current) after every chunk is stored, and promotion deletes the
 * previous version's chunks in the same transaction, so there is never a moment
 * where answers can come from the old version or from a half-ingested new one.
 */
export async function ingestDocument(userId: string, documentId: string): Promise<void> {
  const doc = await withUser(userId, async (db) => {
    const { rows } = await db.query<{
      title: string;
      blob_pathname: string;
      mime_type: AllowedMimeType;
    }>('select title, blob_pathname, mime_type from documents where id = $1 and user_id = $2', [
      documentId,
      userId,
    ]);
    return rows[0];
  });
  if (!doc) throw new Error('Document not found');

  try {
    const bytes = await readFileBytes(doc.blob_pathname);
    const parsed = await parseDocument(bytes, doc.mime_type);
    const chunks = chunkDocument(parsed);
    if (chunks.length === 0) throw new UnreadableDocumentError('No text could be extracted from this file.');
    if (chunks.length > MAX_CHUNKS) {
      throw new UnreadableDocumentError(
        `This document is too large (${chunks.length} sections). Split it into smaller files.`,
      );
    }

    const [vectors, brief] = await Promise.all([
      embed(chunks.map((c) => embeddingText(doc.title, c))),
      briefDocument(doc.title, briefingExcerpt(chunks)).catch(() => null), // a brief is nice-to-have
    ]);

    const warnings = [...parsed.warnings];
    if (brief?.contains_instructions_to_ai) {
      warnings.push(
        'This document contains text that tries to instruct an AI assistant. It is treated as plain content and never followed.',
      );
    }

    await withUser(userId, async (db) => {
      await insertChunks(db, userId, documentId, chunks, vectors);
      await db.query(
        `update documents
            set status = 'ready', error = null, page_count = $2, chunk_count = $3,
                summary = $4, suggested_questions = $5, warnings = $6, updated_at = now()
          where id = $1`,
        [
          documentId,
          parsed.pageCount,
          chunks.length,
          brief?.summary ?? null,
          JSON.stringify(brief?.suggested_questions?.slice(0, 4) ?? []),
          JSON.stringify(warnings),
        ],
      );
      await promoteVersion(db, documentId);
    });
  } catch (err) {
    const message =
      err instanceof UnreadableDocumentError
        ? err.message
        : err instanceof LlmError && err.status === 429
          ? 'The AI service is at its rate limit. Wait a minute, then click Retry.'
          : 'Processing failed. Please try uploading the file again.';
    if (!(err instanceof UnreadableDocumentError)) {
      // Log the failure without document content.
      console.error('ingest failed', { documentId, error: err instanceof Error ? err.message : String(err) });
    }
    await withUser(userId, (db) =>
      db.query(
        `update documents set status = 'failed', error = $2, updated_at = now() where id = $1`,
        [documentId, message],
      ),
    );
  }
}

async function insertChunks(
  db: import('./db.js').Db,
  userId: string,
  documentId: string,
  chunks: Chunk[],
  vectors: number[][],
) {
  await db.query('delete from chunks where document_id = $1', [documentId]); // idempotent retries
  const BATCH = 100;
  for (let i = 0; i < chunks.length; i += BATCH) {
    const slice = chunks.slice(i, i + BATCH);
    const params: unknown[] = [];
    const values = slice.map((c, j) => {
      const v = vectors[i + j];
      if (!v) throw new Error('embedding count mismatch');
      params.push(documentId, userId, c.index, c.pageStart, c.pageEnd, c.section, c.content, toVector(v), c.linePages);
      const b = j * 9;
      return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7}, $${b + 8}::vector, $${b + 9}::int[])`;
    });
    await db.query(
      `insert into chunks (document_id, user_id, chunk_index, page_start, page_end, section, content, embedding, line_pages)
       values ${values.join(', ')}`,
      params,
    );
  }
}

/**
 * Make `documentId` the current version of its family and remove every other
 * version's chunks, atomically (we are inside withUser's transaction).
 */
async function promoteVersion(db: import('./db.js').Db, documentId: string) {
  const { rows } = await db.query<{ family_id: string }>(
    'select family_id from documents where id = $1 for update',
    [documentId],
  );
  const family = rows[0]?.family_id;
  if (!family) throw new Error('Document disappeared during ingestion');
  // Lock the whole family so two concurrent replacements serialise.
  await db.query('select id from documents where family_id = $1 for update', [family]);
  const { rows: newer } = await db.query(
    `select 1 from documents
      where family_id = $1 and is_current
        and version > (select version from documents where id = $2)`,
    [family, documentId],
  );
  if (newer.length > 0) {
    // A newer version finished first; this one stays as history, unsearchable.
    await db.query('delete from chunks where document_id = $1', [documentId]);
    return;
  }
  await db.query('update documents set is_current = false where family_id = $1 and is_current', [family]);
  await db.query('update documents set is_current = true where id = $1', [documentId]);
  await db.query(
    `delete from chunks c using documents d
      where c.document_id = d.id and d.family_id = $1 and d.id <> $2`,
    [family, documentId],
  );
}

/** Beginning of the document plus evenly spaced samples, so long files are briefed fairly. */
function briefingExcerpt(chunks: Chunk[], budget = 14_000): string {
  const head = chunks.slice(0, 4).map((c) => c.content);
  const rest = chunks.slice(4);
  const step = Math.max(1, Math.floor(rest.length / 8));
  const samples = rest.filter((_, i) => i % step === 0).slice(0, 8).map((c) => c.content);
  let out = '';
  for (const part of [...head, ...samples]) {
    if (out.length + part.length > budget) break;
    out += `${part}\n…\n`;
  }
  return out;
}
