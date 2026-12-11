import express, { Router } from 'express';
import { handleUpload, type HandleUploadBody } from '@vercel/blob/client';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { requireUser, userOf } from '../auth.js';
import { ALLOWED_MIME_TYPES, config } from '../config.js';
import { withUser } from '../db.js';
import { ingestDocument, mergeIntoFamily } from '../ingest.js';
import { familyTitle } from '../versions.js';
import { deleteFiles, isOwnPathname, openFileStream, usingBlob, userPrefix, writeLocalFile } from '../storage.js';

export const documentsRouter = Router();
documentsRouter.use(requireUser);

const STALE_PROCESSING_MINUTES = 10;

const DOCUMENT_COLUMNS = `
  id, family_id, version, is_current, title, file_name, mime_type, size_bytes, status,
  case when status = 'processing' and updated_at < now() - interval '${STALE_PROCESSING_MINUTES} minutes'
       then 'Processing was interrupted. Retry or delete this upload.' else error end as error,
  case when status = 'processing' and updated_at < now() - interval '${STALE_PROCESSING_MINUTES} minutes'
       then 'failed' else status end as display_status,
  page_count, chunk_count, summary, suggested_questions, warnings, likely_version_of, error_permanent, error_code,
  case when status <> 'ready' then (select count(*)::int from chunks c where c.document_id = documents.id) end as indexed_chunks,
  created_at`;

// ---------------------------------------------------------------------------
// Upload step 1: a short-lived token that only permits uploading into the
// caller's own users/<id>/ prefix, private access, allowed types and size.
// ---------------------------------------------------------------------------
documentsRouter.post('/uploads/token', async (req, res) => {
  const user = userOf(req);
  if (!usingBlob()) {
    res.status(400).json({ error: 'Blob storage is not configured; use direct upload.' });
    return;
  }
  const json = await handleUpload({
    body: req.body as HandleUploadBody,
    request: req,
    onBeforeGenerateToken: async (pathname) => {
      if (!isOwnPathname(user.id, pathname)) throw new Error('Invalid upload path');
      return {
        allowedContentTypes: [...ALLOWED_MIME_TYPES],
        maximumSizeInBytes: config.maxUploadBytes,
        addRandomSuffix: true,
      };
    },
  });
  res.json(json);
});

// Local development only: the browser posts bytes straight to the API.
documentsRouter.post(
  '/uploads/local',
  express.raw({ type: () => true, limit: config.maxUploadBytes }),
  async (req, res) => {
    const user = userOf(req);
    if (usingBlob()) {
      res.status(404).end();
      return;
    }
    const name = String(req.query.name ?? 'upload').replace(/[^\w.\- ]+/g, '_').slice(0, 120);
    const pathname = `${userPrefix(user.id)}${randomUUID()}-${name}`;
    await writeLocalFile(pathname, req.body as Buffer);
    res.json({ pathname });
  },
);

// ---------------------------------------------------------------------------
// Upload step 2: register the uploaded file as a document (or a new version of
// one) and ingest it. The request stays open until ingestion finishes.
// ---------------------------------------------------------------------------
const createSchema = z.object({
  pathname: z.string().min(1).max(500),
  title: z.string().trim().min(1).max(300),
  fileName: z.string().min(1).max(300),
  mimeType: z.enum(ALLOWED_MIME_TYPES),
  sizeBytes: z.number().int().positive().max(config.maxUploadBytes),
  /** The chat this file is uploaded into; answers in that chat come only from its files. */
  conversationId: z.string().uuid(),
  /** Set to upload a new version of an existing document. */
  replacesFamilyId: z.string().uuid().optional(),
  /** The user was told this looks like another document's new version and chose to keep both. */
  keepSeparate: z.boolean().optional(),
});

documentsRouter.post('/documents', async (req, res) => {
  const user = userOf(req);
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid input' });
    return;
  }
  const input = parsed.data;
  if (!isOwnPathname(user.id, input.pathname)) {
    res.status(403).json({ error: 'That file does not belong to you' });
    return;
  }

  const created = await withUser(user.id, async (db) => {
    const { rowCount: ownsChat } = await db.query('select 1 from conversations where id = $1 and user_id = $2', [
      input.conversationId,
      user.id,
    ]);
    if (!ownsChat) return null;
    let familyId: string | null = null;
    let version = 1;
    let title = input.title;
    if (input.replacesFamilyId) {
      // A new version keeps the document's existing title, whatever the new file is called.
      // It must be a document in the same chat.
      const { rows } = await db.query<{ max: number | null; title: string | null }>(
        `select max(version) as max,
                (array_agg(title order by is_current desc, version desc))[1] as title
           from documents where family_id = $1 and user_id = $2 and conversation_id = $3`,
        [input.replacesFamilyId, user.id, input.conversationId],
      );
      if (rows[0]?.max == null) return null;
      familyId = input.replacesFamilyId;
      version = rows[0].max + 1;
      title = familyTitle(rows[0].title ?? title);
    }
    const { rows } = await db.query<{ id: string }>(
      `insert into documents (user_id, family_id, version, title, file_name, mime_type, size_bytes, blob_pathname, keep_separate, conversation_id)
       values ($1, coalesce($2, gen_random_uuid()), $3, $4, $5, $6, $7, $8, $9, $10)
       returning id`,
      [
        user.id,
        familyId,
        version,
        title,
        input.fileName,
        input.mimeType,
        input.sizeBytes,
        input.pathname,
        input.keepSeparate ?? false,
        input.conversationId,
      ],
    );
    return rows[0]?.id ?? null;
  });
  if (!created) {
    res.status(404).json({ error: 'This chat, or the document you are replacing, no longer exists' });
    return;
  }

  await ingestDocument(user.id, created);
  res.status(201).json({ document: await getDocument(user.id, created) });
});

documentsRouter.post('/documents/:id/retry', async (req, res) => {
  const user = userOf(req);
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  const exists = await withUser(user.id, async (db) => {
    const { rowCount } = await db.query(
      `update documents set status = 'processing', error = null, updated_at = now()
        where id = $1 and user_id = $2 and status <> 'ready'`,
      [id.data, user.id],
    );
    return (rowCount ?? 0) > 0;
  });
  if (!exists) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  await ingestDocument(user.id, id.data);
  res.json({ document: await getDocument(user.id, id.data) });
});

// ---------------------------------------------------------------------------
// A document uploaded as new turned out to be a newer version of another one.
// Merge: it becomes that document's next version, which deletes the old
// version's searchable text in the same transaction (see promoteVersion), and
// answers that cited the old version are then shown as outdated.
// ---------------------------------------------------------------------------
const mergeSchema = z.object({ intoFamilyId: z.string().uuid() });

documentsRouter.post('/documents/:id/merge', async (req, res) => {
  const user = userOf(req);
  const id = z.string().uuid().safeParse(req.params.id);
  const body = mergeSchema.safeParse(req.body);
  if (!id.success || !body.success) {
    res.status(400).json({ error: 'Invalid input' });
    return;
  }
  const result = await withUser(user.id, (db) => mergeIntoFamily(db, user.id, id.data, body.data.intoFamilyId));
  if (result === 'not_found') {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  if (result !== 'ok') {
    res.status(409).json({
      error: result === 'not_ready' ? 'Wait until the document is ready.' : 'This document already has versions of its own.',
    });
    return;
  }
  res.json({ document: await getDocument(user.id, id.data) });
});

documentsRouter.post('/documents/:id/keep-separate', async (req, res) => {
  const user = userOf(req);
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  const updated = await withUser(user.id, async (db) => {
    const { rowCount } = await db.query(
      'update documents set likely_version_of = null, keep_separate = true where id = $1 and user_id = $2',
      [id.data, user.id],
    );
    return (rowCount ?? 0) > 0;
  });
  if (!updated) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Listing: one chat's files, one entry per document family (its current version, or the newest
// version if none is current yet), with the family's version history.
// ---------------------------------------------------------------------------
documentsRouter.get('/documents', async (req, res) => {
  const user = userOf(req);
  const conversationId = z.string().uuid().safeParse(req.query.conversationId);
  if (!conversationId.success) {
    res.status(400).json({ error: 'conversationId is required' });
    return;
  }
  const rows = await withUser(user.id, async (db) => {
    const { rows } = await db.query(
      `select ${DOCUMENT_COLUMNS} from documents where user_id = $1 and conversation_id = $2 order by created_at desc`,
      [user.id, conversationId.data],
    );
    return rows as Record<string, unknown>[];
  });
  const families = new Map<string, Record<string, unknown>[]>();
  for (const row of rows) {
    const key = String(row.family_id);
    families.set(key, [...(families.get(key) ?? []), row]);
  }
  const titleOf = (familyId: unknown) => {
    const versions = families.get(String(familyId));
    return (versions?.find((v) => v.is_current) ?? versions?.[0])?.title;
  };
  const documents = [...families.values()].map((versions) => {
    const sorted = versions.sort((a, b) => Number(b.version) - Number(a.version));
    const current = sorted.find((v) => v.is_current);
    const newest = sorted[0]!;
    const shown = current ?? newest;
    const likelyTitle = shown.likely_version_of && sorted.length === 1 ? titleOf(shown.likely_version_of) : undefined;
    return {
      ...toApi(shown),
      // "This looks like a newer version of <title>": only while that document still exists.
      likelyVersionOf: likelyTitle ? { familyId: shown.likely_version_of, title: likelyTitle } : null,
      // A newer upload that is still processing or failed, shown alongside the current one.
      pendingVersion: current && newest !== current ? toApi(newest) : null,
      versions: sorted.map((v) => ({
        id: v.id,
        version: v.version,
        isCurrent: v.is_current,
        status: v.display_status,
        fileName: v.file_name,
        createdAt: v.created_at,
      })),
    };
  });
  res.json({ documents });
});

documentsRouter.get('/documents/:id/file', async (req, res) => {
  const user = userOf(req);
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(404).end();
    return;
  }
  const doc = await withUser(user.id, async (db) => {
    const { rows } = await db.query<{ blob_pathname: string; mime_type: string; file_name: string }>(
      'select blob_pathname, mime_type, file_name from documents where id = $1 and user_id = $2',
      [id.data, user.id],
    );
    return rows[0];
  });
  if (!doc) {
    res.status(404).end();
    return;
  }
  const { stream } = await openFileStream(doc.blob_pathname);
  if (!stream) {
    res.status(404).end();
    return;
  }
  res.setHeader('Content-Type', doc.mime_type);
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(doc.file_name)}`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    res.write(value);
  }
  res.end();
});

// ---------------------------------------------------------------------------
// Delete a whole document: every version, its chunks/embeddings (cascade),
// chat answers that cited it (trigger), and the stored files.
// ---------------------------------------------------------------------------
documentsRouter.delete('/documents/families/:familyId', async (req, res) => {
  const user = userOf(req);
  const familyId = z.string().uuid().safeParse(req.params.familyId);
  if (!familyId.success) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  let deleted: number;
  try {
    // Rows are deleted inside the transaction, files are deleted, then we commit.
    // If file deletion throws, the transaction rolls back and the user can retry,
    // so we never report "deleted" while a copy of the file still exists.
    deleted = await withUser(user.id, async (db) => {
      const { rows } = await db.query<{ blob_pathname: string }>(
        'delete from documents where family_id = $1 and user_id = $2 returning blob_pathname',
        [familyId.data, user.id],
      );
      await deleteFiles(rows.map((r) => r.blob_pathname));
      return rows.length;
    });
  } catch (err) {
    console.error('delete failed', { error: err instanceof Error ? err.message : String(err) });
    res.status(502).json({ error: 'Deleting failed and nothing was removed. Please try again.' });
    return;
  }
  if (deleted === 0) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  res.json({ ok: true, deletedVersions: deleted });
});

async function getDocument(userId: string, id: string) {
  return withUser(userId, async (db) => {
    const { rows } = await db.query(`select ${DOCUMENT_COLUMNS} from documents where id = $1`, [id]);
    return rows[0] ? toApi(rows[0] as Record<string, unknown>) : null;
  });
}

function toApi(row: Record<string, unknown>) {
  return {
    id: row.id,
    familyId: row.family_id,
    version: row.version,
    isCurrent: row.is_current,
    title: row.title,
    fileName: row.file_name,
    mimeType: row.mime_type,
    sizeBytes: Number(row.size_bytes),
    status: row.display_status,
    error: row.error,
    /** Retry can only help with temporary failures (rate limits, timeouts), not an unreadable file. */
    retryable: row.display_status === 'failed' && !(row.error_permanent && row.status === 'failed'),
    /** Indexing paused part-way (free-tier limit or time budget): the app resumes it by itself. */
    autoResume: row.status === 'failed' && row.error_code === 'paused',
    /** Sections indexed so far, while a long document is being (or was partly) indexed. */
    progress:
      row.indexed_chunks != null && row.chunk_count != null && Number(row.chunk_count) > 0
        ? { done: Number(row.indexed_chunks), total: Number(row.chunk_count) }
        : null,
    pageCount: row.page_count,
    chunkCount: row.chunk_count,
    summary: row.summary,
    suggestedQuestions: row.suggested_questions,
    warnings: row.warnings,
    createdAt: row.created_at,
  };
}
