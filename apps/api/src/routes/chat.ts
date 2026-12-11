import { Router } from 'express';
import { z } from 'zod';
import { requireUser, userOf } from '../auth.js';
import { checkCitations, type SourceChunk } from '../citations.js';
import { withUser } from '../db.js';
import { answerQuestion, embed, repairAnswer, standaloneQuery } from '../llm.js';
import { retrieve } from '../retrieve.js';
import { deleteFiles } from '../storage.js';

export const chatRouter = Router();
chatRouter.use(requireUser);

const askSchema = z.object({
  question: z.string().trim().min(1).max(2000),
  conversationId: z.string().uuid().optional(),
  /** Restrict the search to these documents (current versions). */
  documentIds: z.array(z.string().uuid()).max(100).optional(),
});

type Status = 'answered' | 'partial' | 'not_found' | 'unverified';

interface StoredCitation {
  kind: 'quote' | 'passage';
  n: number;
  documentId: string;
  title: string;
  version: number;
  page: number | null;
  section: string | null;
  text: string;
}

const NOT_FOUND_NO_DOCS =
  "This chat doesn't have any processed files yet. Upload a file to this chat and I'll answer from it.";
const UNVERIFIED =
  "I couldn't find an answer I can back up with an exact quote from your documents, so I won't guess. " +
  'These are the most relevant passages I found. Please check them directly:';

chatRouter.post('/chat', async (req, res) => {
  const user = userOf(req);
  const parsed = askSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid input' });
    return;
  }
  const { question, conversationId, documentIds } = parsed.data;

  // Load context (and check the conversation belongs to the caller).
  const context = await withUser(user.id, async (db) => {
    if (conversationId) {
      const { rowCount } = await db.query('select 1 from conversations where id = $1 and user_id = $2', [
        conversationId,
        user.id,
      ]);
      if (!rowCount) return null;
    }
    const history = conversationId
      ? (
          await db.query<{ role: 'user' | 'assistant'; content: string }>(
            `select role, content from (
               select role, content, created_at from messages
                where conversation_id = $1 and user_id = $2 and status <> 'redacted'
                order by created_at desc limit 6) m
             order by created_at`,
            [conversationId, user.id],
          )
        ).rows
      : [];
    // Answers come only from this chat's files; a chat that doesn't exist yet has none.
    const { rows } = conversationId
      ? await db.query<{ n: number }>(
          `select count(*)::int as n from documents
            where user_id = $1 and conversation_id = $2 and is_current and status = 'ready'`,
          [user.id, conversationId],
        )
      : { rows: [{ n: 0 }] };
    return { history, readyDocuments: rows[0]?.n ?? 0 };
  });
  if (!context) {
    res.status(404).json({ error: 'Conversation not found' });
    return;
  }

  let status: Status;
  let content: string;
  let citations: StoredCitation[] = [];

  if (context.readyDocuments === 0) {
    status = 'not_found';
    content = NOT_FOUND_NO_DOCS;
  } else {
    const searchQuery = await standaloneQuery(question, context.history);
    const [queryEmbedding] = await embed([searchQuery], 'query');
    const { sources } = await withUser(user.id, (db) =>
      retrieve(db, user.id, searchQuery, queryEmbedding!, { documentIds, conversationId, limit: 10 }),
    );

    if (sources.length === 0) {
      status = 'not_found';
      content = "I couldn't find anything in your documents related to this question.";
    } else {
      let model = await answerQuestion(question, sources, context.history);
      let checked = checkCitations(model.answer, model.citations, sources);
      if (checked.droppedCitations > 0) {
        // Counts only (no document text, question or answer): why quotes were rejected.
        console.log('citation check', { status: model.status, sources: sources.length, citations: checked.diagnostics });
      }
      if (model.status !== 'not_found' && checked.citations.length === 0) {
        // Every quote failed verification: give the model one chance to quote exactly.
        // The repaired answer goes through the same verification below.
        model = await repairAnswer(question, sources, context.history, model);
        checked = checkCitations(model.answer, model.citations, sources);
        console.log('citation check after repair', { status: model.status, citations: checked.diagnostics });
      }

      if (model.status === 'not_found') {
        status = 'not_found';
        content = stripMarkers(model.answer) || "Your documents don't appear to contain the answer to this question.";
      } else if (checked.citations.length === 0) {
        // The model claimed an answer but nothing it cited survived verification.
        status = 'unverified';
        content = UNVERIFIED;
        citations = passages(sources.slice(0, 3));
      } else {
        status = model.status;
        content = checked.answer;
        citations = checked.citations.map((c) => ({
          kind: 'quote',
          n: c.n,
          documentId: c.documentId,
          title: c.title,
          version: c.version,
          page: c.page,
          section: c.section,
          text: c.quote,
        }));
      }
    }
  }

  const saved = await withUser(user.id, async (db) => {
    let convId = conversationId;
    if (!convId) {
      const { rows } = await db.query<{ id: string }>(
        'insert into conversations (user_id, title) values ($1, $2) returning id',
        [user.id, question.slice(0, 80)],
      );
      convId = rows[0]!.id;
    } else {
      // A chat created by uploading a file is called "New chat" until its first question.
      await db.query(
        `update conversations
            set updated_at = now(),
                title = case when title = 'New chat'
                              and not exists (select 1 from messages where conversation_id = $1)
                             then $2 else title end
          where id = $1`,
        [convId, question.slice(0, 80)],
      );
    }
    await db.query(
      `insert into messages (conversation_id, user_id, role, content, status) values ($1, $2, 'user', $3, 'answered')`,
      [convId, user.id, question],
    );
    const cited = [...new Set(citations.map((c) => c.documentId))];
    const { rows } = await db.query<{ id: string; created_at: string }>(
      `insert into messages (conversation_id, user_id, role, content, status, citations, cited_document_ids)
       values ($1, $2, 'assistant', $3, $4, $5, $6) returning id, created_at`,
      [convId, user.id, content, status, JSON.stringify(citations), cited],
    );
    return { conversationId: convId, message: rows[0]! };
  });

  res.json({
    conversationId: saved.conversationId,
    message: {
      id: saved.message.id,
      role: 'assistant',
      content,
      status,
      citations,
      createdAt: saved.message.created_at,
    },
  });
});

function passages(sources: SourceChunk[]): StoredCitation[] {
  return sources.map((s, i) => ({
    kind: 'passage',
    n: i + 1,
    documentId: s.documentId,
    title: s.title,
    version: s.version,
    page: s.pageStart,
    section: s.section,
    text: s.content.length > 600 ? `${s.content.slice(0, 600)}…` : s.content,
  }));
}

function stripMarkers(text: string) {
  return text.replace(/\s*\[\s*S\d+(?:\s*,\s*S\d+)*\s*\]/gi, '').trim();
}

// ---------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------

const titleSchema = z.object({ title: z.string().trim().min(1).max(80) });

chatRouter.post('/conversations', async (req, res) => {
  const user = userOf(req);
  const body = z.object({ title: z.string().trim().min(1).max(80).optional() }).safeParse(req.body ?? {});
  if (!body.success) {
    res.status(400).json({ error: 'Invalid title' });
    return;
  }
  const conversation = await withUser(user.id, async (db) => {
    const { rows } = await db.query(
      `insert into conversations (user_id, title) values ($1, $2)
       returning id, title, updated_at as "updatedAt"`,
      [user.id, body.data.title ?? 'New chat'],
    );
    return rows[0];
  });
  res.status(201).json({ conversation });
});

chatRouter.patch('/conversations/:id', async (req, res) => {
  const user = userOf(req);
  const id = z.string().uuid().safeParse(req.params.id);
  const body = titleSchema.safeParse(req.body);
  if (!id.success || !body.success) {
    res.status(400).json({ error: 'Give the chat a name of 1 to 80 characters.' });
    return;
  }
  const conversation = await withUser(user.id, async (db) => {
    const { rows } = await db.query(
      `update conversations set title = $3 where id = $1 and user_id = $2
       returning id, title, updated_at as "updatedAt"`,
      [id.data, user.id, body.data.title],
    );
    return rows[0];
  });
  if (!conversation) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  res.json({ conversation });
});

chatRouter.get('/conversations', async (req, res) => {
  const user = userOf(req);
  const conversations = await withUser(user.id, async (db) => {
    const { rows } = await db.query(
      `select c.id, c.title, c.updated_at as "updatedAt",
              (select count(*)::int from documents d
                where d.conversation_id = c.id and d.user_id = $1 and d.is_current) as "fileCount"
         from conversations c
        where c.user_id = $1 order by c.updated_at desc limit 100`,
      [user.id],
    );
    return rows;
  });
  res.json({ conversations });
});

chatRouter.get('/conversations/:id', async (req, res) => {
  const user = userOf(req);
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  const result = await withUser(user.id, async (db) => {
    const conv = await db.query('select id, title from conversations where id = $1 and user_id = $2', [
      id.data,
      user.id,
    ]);
    if (!conv.rows[0]) return null;
    const { rows } = await db.query(
      `select id, role, content, status, citations, created_at as "createdAt"
         from messages where conversation_id = $1 and user_id = $2 order by created_at`,
      [id.data, user.id],
    );
    return { conversation: conv.rows[0], messages: rows };
  });
  if (!result) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  res.json(result);
});

chatRouter.delete('/conversations/:id', async (req, res) => {
  const user = userOf(req);
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  // The chat's files go with it: rows, chunks (cascade) and stored files. Files are
  // deleted inside the transaction, so if storage fails nothing is deleted.
  let found: boolean;
  try {
    found = await withUser(user.id, async (db) => {
      const { rowCount } = await db.query('select 1 from conversations where id = $1 and user_id = $2 for update', [
        id.data,
        user.id,
      ]);
      if (!rowCount) return false;
      const { rows } = await db.query<{ blob_pathname: string }>(
        'delete from documents where conversation_id = $1 and user_id = $2 returning blob_pathname',
        [id.data, user.id],
      );
      await deleteFiles(rows.map((r) => r.blob_pathname));
      await db.query('delete from conversations where id = $1 and user_id = $2', [id.data, user.id]);
      return true;
    });
  } catch (err) {
    console.error('chat delete failed', { error: err instanceof Error ? err.message : String(err) });
    res.status(502).json({ error: 'Deleting failed and nothing was removed. Please try again.' });
    return;
  }
  if (!found) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  res.json({ ok: true });
});
