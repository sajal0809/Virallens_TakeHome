import type { SourceChunk } from './citations.js';
import { toVector, type Db } from './db.js';

interface Row {
  id: string;
  document_id: string;
  title: string;
  version: number;
  page_start: number | null;
  page_end: number | null;
  section: string | null;
  line_pages: (number | null)[];
  content: string;
  similarity: number;
  score: number;
  uploaded_at: Date | string | null;
}

export interface RetrievalResult {
  sources: SourceChunk[];
  /** Best cosine similarity among the results (0 when nothing matched). */
  topSimilarity: number;
}

/**
 * Hybrid retrieval over the caller's CURRENT, READY document versions (in one chat, when given):
 * exact cosine search + Postgres full-text search, fused with Reciprocal Rank
 * Fusion. Keyword search rescues exact terms embeddings blur (invoice numbers,
 * clause IDs, product codes, names in tables).
 *
 * The explicit user_id predicate is the first privacy layer; RLS (set by
 * withUser) is the second.
 */
export async function retrieve(
  db: Db,
  userId: string,
  queryText: string,
  queryEmbedding: number[],
  opts: { limit?: number; documentIds?: string[]; conversationId?: string } = {},
): Promise<RetrievalResult> {
  const limit = opts.limit ?? 10;
  const { rows } = await db.query<Row>(
    `
    with scope as (
      select c.id, c.embedding, c.fts
        from chunks c
        join documents d on d.id = c.document_id
       where c.user_id = $1
         and d.user_id = $1
         and d.is_current
         and d.status = 'ready'
         and ($4::uuid[] is null or d.id = any ($4::uuid[]))
         and ($6::uuid is null or d.conversation_id = $6::uuid)
    ),
    vec as (
      select id, row_number() over (order by embedding <=> $2::vector) as rnk
        from scope
       order by embedding <=> $2::vector
       limit 40
    ),
    q as (
      -- OR the terms: natural-language questions rarely contain every word of the answer.
      select nullif(replace(plainto_tsquery('english', $3)::text, ' & ', ' | '), '') as qs
    ),
    kw as (
      select s.id,
             row_number() over (order by ts_rank_cd(s.fts, to_tsquery('english', q.qs)) desc) as rnk
        from scope s, q
       where q.qs is not null and s.fts @@ to_tsquery('english', q.qs)
       order by ts_rank_cd(s.fts, to_tsquery('english', q.qs)) desc
       limit 40
    ),
    fused as (
      select coalesce(vec.id, kw.id) as id,
             coalesce(1.0 / (60 + vec.rnk), 0) + coalesce(1.0 / (60 + kw.rnk), 0) as score
        from vec full outer join kw on kw.id = vec.id
    )
    select c.id, c.document_id, d.title, d.version, d.created_at as uploaded_at, c.page_start, c.page_end, c.section, c.line_pages, c.content,
           1 - (c.embedding <=> $2::vector) as similarity, f.score
      from fused f
      join chunks c on c.id = f.id
      join documents d on d.id = c.document_id
     order by f.score desc
     limit $5
    `,
    [
      userId,
      toVector(queryEmbedding),
      queryText,
      opts.documentIds?.length ? opts.documentIds : null,
      limit,
      opts.conversationId ?? null,
    ],
  );

  return {
    topSimilarity: rows.reduce((m, r) => Math.max(m, Number(r.similarity)), 0),
    sources: rows.map((r, i) => ({
      label: `S${i + 1}`,
      chunkId: r.id,
      documentId: r.document_id,
      title: r.title,
      version: r.version,
      pageStart: r.page_start,
      pageEnd: r.page_end,
      section: r.section,
      linePages: r.line_pages ?? [],
      content: r.content,
      uploadedAt: r.uploaded_at ? new Date(r.uploaded_at).toISOString().slice(0, 10) : undefined,
    })),
  };
}
