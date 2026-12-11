import { chunkDocument, embeddingText, type Chunk } from './chunk.js';
import { config, type AllowedMimeType } from './config.js';
import { toVector, withUser } from './db.js';
import { briefDocument, embed, EMBED_BATCH, EMBED_BATCH_CHARS, LlmError, OCR_MAX_BYTES, OCR_MAX_PAGES, ocrPdf } from './llm.js';
import { parseDocument, parseOcrText, ScannedPdfError, UnreadableDocumentError } from './parse.js';
import { readFileBytes } from './storage.js';
import { contentOverlap, familyTitle, LIKELY_VERSION_OVERLAP, sameDocumentName, shingles } from './versions.js';

const MAX_CHUNKS = 4000; // ~6M characters

/**
 * Vercel stops a function after 300 s. No new embedding batch starts after this
 * point, so a long document pauses cleanly with its finished batches saved.
 */
const START_NEW_BATCH_MS = 180_000;

/** Indexing stopped part-way (rate limit or time budget); finished batches are saved. */
export class IngestPausedError extends Error {
  constructor(
    public done: number,
    public total: number,
  ) {
    super(`Indexing paused at ${done} of ${total} sections`);
  }
}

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
    const parsed = await parseDocument(bytes, doc.mime_type).catch((err: unknown) =>
      err instanceof ScannedPdfError ? readScan(bytes, err.pageCount) : Promise.reject(err),
    );
    const chunks = chunkDocument(parsed);
    if (chunks.length === 0) throw new UnreadableDocumentError('No text could be extracted from this file.');
    if (chunks.length > MAX_CHUNKS) {
      throw new UnreadableDocumentError(
        `This document is too large (${chunks.length} sections). Split it into smaller files.`,
      );
    }
    const cap = config.maxSectionsPerFile;
    if (chunks.length > cap) {
      const lastPage = chunks[cap - 1]?.pageEnd ?? chunks[cap - 1]?.pageStart;
      throw new UnreadableDocumentError(
        `This file has ${chunks.length} sections; this free demo indexes up to ${cap} per file` +
          (lastPage ? ` (about the first ${lastPage} pages of this one)` : '') +
          '. Split it into smaller files and upload them to the same chat.',
      );
    }

    // Long documents are embedded in batches, each saved as soon as it is done. An
    // earlier attempt that paused left its batches behind: reuse them (same file,
    // same parser, so the same chunks) and embed only what is missing.
    const started = Date.now();
    const done = await withUser(userId, async (db) => {
      await db.query('update documents set chunk_count = $2, updated_at = now() where id = $1', [documentId, chunks.length]);
      const { rows } = await db.query<{ chunk_index: number; content: string }>(
        'select chunk_index, content from chunks where document_id = $1',
        [documentId],
      );
      const kept = new Set(rows.filter((r) => chunks[r.chunk_index]?.content === r.content).map((r) => r.chunk_index));
      if (kept.size !== rows.length) {
        await db.query('delete from chunks where document_id = $1 and not (chunk_index = any ($2::int[]))', [
          documentId,
          [...kept],
        ]);
      }
      return kept;
    });
    const todo = chunks.filter((c) => !done.has(c.index));
    for (const batch of embeddingBatches(todo, (c) => embeddingText(doc.title, c).length)) {
      if (Date.now() - started > START_NEW_BATCH_MS) throw new IngestPausedError(done.size, chunks.length);
      let vectors: number[][];
      try {
        // Full retries: each waits as long as the provider asks (capped at 30 s), so a run
        // keeps indexing through per-minute limits until its time budget is used.
        vectors = await embed(batch.map((c) => embeddingText(doc.title, c)));
      } catch (err) {
        if (err instanceof LlmError && err.status === 429) throw new IngestPausedError(done.size, chunks.length);
        throw err;
      }
      await withUser(userId, (db) => insertChunks(db, userId, documentId, batch, vectors));
      for (const c of batch) done.add(c.index);
    }

    const brief = await briefDocument(doc.title, briefingExcerpt(chunks)).catch(() => null); // a brief is nice-to-have

    const warnings = [...parsed.warnings];
    if (brief?.contains_instructions_to_ai) {
      warnings.push(
        'This document contains text that tries to instruct an AI assistant. It is treated as plain content and never followed.',
      );
    }

    await withUser(userId, async (db) => {
      await db.query(
        `update documents
            set status = 'ready', error = null, error_code = null, error_permanent = false, page_count = $2, chunk_count = $3,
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
    await flagLikelyVersion(userId, documentId, doc.title, chunks).catch((err: unknown) => {
      // Only a hint for the user; never fail an upload over it. No document text in logs.
      console.error('version check failed', { documentId, error: err instanceof Error ? err.message : String(err) });
    });
  } catch (err) {
    const message =
      err instanceof IngestPausedError
        ? `Indexed ${err.done} of ${err.total} sections so far. It carries on automatically (free AI tier limits).`
        : err instanceof UnreadableDocumentError
        ? err.message
        : err instanceof LlmError && err.status === 429
          ? 'The AI service is at its rate limit. Wait a minute, then click Retry.'
          : 'Processing failed. Please try uploading the file again.';
    if (!(err instanceof UnreadableDocumentError) && !(err instanceof IngestPausedError)) {
      // Log the failure without document content.
      console.error('ingest failed', { documentId, error: err instanceof Error ? err.message : String(err) });
    }
    await withUser(userId, (db) =>
      db.query(
        `update documents set status = 'failed', error = $2, error_permanent = $3, error_code = $4, updated_at = now() where id = $1`,
        [documentId, message, err instanceof UnreadableDocumentError, err instanceof IngestPausedError ? 'paused' : null],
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
       values ${values.join(', ')}
       on conflict (document_id, chunk_index) do nothing`,
      params,
    );
  }
}

/**
 * Turn a standalone document into the next version of another family, then
 * promote it (which deletes the old version's chunks in this same transaction).
 */
export async function mergeIntoFamily(
  db: import('./db.js').Db,
  userId: string,
  documentId: string,
  intoFamilyId: string,
): Promise<'ok' | 'not_found' | 'not_ready' | 'conflict'> {
  const { rows } = await db.query<{ family_id: string; status: string; versions: number; conversation_id: string }>(
    `select d.family_id, d.status, d.conversation_id,
            (select count(*)::int from documents f where f.family_id = d.family_id) as versions
       from documents d where d.id = $1 and d.user_id = $2 for update`,
    [documentId, userId],
  );
  const doc = rows[0];
  if (!doc) return 'not_found';
  if (doc.status !== 'ready') return 'not_ready';
  if (doc.versions > 1 || doc.family_id === intoFamilyId) return 'conflict';
  // Only within one chat: each chat's files are its own.
  const { rows: target } = await db.query<{ max: number | null; title: string | null }>(
    `select max(version) as max,
            (array_agg(title order by is_current desc, version desc))[1] as title
       from documents where family_id = $1 and user_id = $2 and conversation_id = $3`,
    [intoFamilyId, userId, doc.conversation_id],
  );
  if (target[0]?.max == null) return 'not_found';
  // Off first: a family may have only one current version (unique index).
  await db.query(
    `update documents
        set family_id = $2, version = $3, title = $4, is_current = false,
            likely_version_of = null, keep_separate = false, updated_at = now()
      where id = $1`,
    [documentId, intoFamilyId, target[0].max + 1, familyTitle(target[0].title ?? '')],
  );
  await promoteVersion(db, documentId);
  return 'ok';
}

/** Consecutive groups of at most EMBED_BATCH items and EMBED_BATCH_CHARS characters. */
export function embeddingBatches<T>(items: T[], length: (item: T) => number): T[][] {
  const out: T[][] = [];
  let current: T[] = [];
  let chars = 0;
  for (const item of items) {
    const n = length(item);
    if (current.length > 0 && (current.length >= EMBED_BATCH || chars + n > EMBED_BATCH_CHARS)) {
      out.push(current);
      current = [];
      chars = 0;
    }
    current.push(item);
    chars += n;
  }
  if (current.length > 0) out.push(current);
  return out;
}

/** A scanned PDF: have the model read the page images (OCR), within size limits. */
async function readScan(bytes: Uint8Array, pageCount: number) {
  if (bytes.byteLength > OCR_MAX_BYTES || pageCount > OCR_MAX_PAGES) {
    throw new UnreadableDocumentError(
      `This looks like a scanned PDF. Scans up to ${OCR_MAX_PAGES} pages and ${OCR_MAX_BYTES / 1024 / 1024} MB can be read; split it into smaller files.`,
    );
  }
  const text = await ocrPdf(bytes);
  if (text === null) {
    throw new UnreadableDocumentError('No selectable text found. This looks like a scanned PDF, and reading scans (OCR) is not set up here.');
  }
  return parseOcrText(text, pageCount);
}

const COMPARE_CHUNKS = 60; // ~90K characters from the start of each document is plenty to compare

/**
 * A document uploaded as new (not as a new version) may still be a newer version
 * of one the user already has. If its name matches, or most of its wording
 * appears in another current document, record that so the app can offer to
 * replace the old one. Until the user decides, both stay searchable and the
 * answer prompt shows each source's upload date.
 */
async function flagLikelyVersion(
  userId: string,
  documentId: string,
  title: string,
  chunks: Chunk[],
): Promise<void> {
  await withUser(userId, async (db) => {
    const { rows: self } = await db.query<{
      family_id: string;
      file_name: string;
      keep_separate: boolean;
      versions: number;
      conversation_id: string;
    }>(
      `select d.family_id, d.file_name, d.keep_separate, d.conversation_id,
              (select count(*)::int from documents f where f.family_id = d.family_id) as versions
         from documents d where d.id = $1 and d.user_id = $2`,
      [documentId, userId],
    );
    const me = self[0];
    if (!me || me.keep_separate || me.versions > 1) return; // a deliberate new version, or the user said keep both

    // Candidates: the other current documents in the same chat, closest in meaning first.
    const { rows: centreRows } = await db.query<{ centre: string | null }>(
      'select avg(embedding)::text as centre from chunks where document_id = $1 and chunk_index < $2',
      [documentId, COMPARE_CHUNKS],
    );
    const centre = centreRows[0]?.centre;
    if (!centre) return;
    const { rows: candidates } = await db.query<{ id: string; family_id: string; title: string; file_name: string }>(
      `select d.id, d.family_id, d.title, d.file_name
         from documents d join chunks c on c.document_id = d.id
        where d.user_id = $1 and c.user_id = $1 and d.conversation_id = $4
          and d.is_current and d.status = 'ready' and d.family_id <> $2
        group by d.id
        order by avg(c.embedding) <=> $3::vector
        limit 5`,
      [userId, me.family_id, centre, me.conversation_id],
    );
    const mine = shingles(chunks.slice(0, COMPARE_CHUNKS).map((c) => c.content).join('\n'));
    let best: { familyId: string; score: number } | null = null;
    for (const c of candidates) {
      const nameMatch = sameDocumentName(title, c.title) || sameDocumentName(me.file_name, c.file_name);
      const { rows: text } = await db.query<{ content: string }>(
        'select content from chunks where document_id = $1 order by chunk_index limit $2',
        [c.id, COMPARE_CHUNKS],
      );
      const overlap = contentOverlap(mine, shingles(text.map((t) => t.content).join('\n')));
      const score = Math.max(overlap, nameMatch ? 1 : 0);
      if (score >= LIKELY_VERSION_OVERLAP && (!best || score > best.score)) best = { familyId: c.family_id, score };
    }
    if (best) {
      await db.query('update documents set likely_version_of = $2 where id = $1', [documentId, best.familyId]);
    }
  });
}


/**
 * Make `documentId` the current version of its family and remove every other
 * version's chunks, atomically (we are inside withUser's transaction).
 */
export async function promoteVersion(db: import('./db.js').Db, documentId: string) {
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
