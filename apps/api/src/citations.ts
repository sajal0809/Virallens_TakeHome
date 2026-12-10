export interface SourceChunk {
  /** Label shown to the model, e.g. "S3". */
  label: string;
  chunkId: string;
  documentId: string;
  title: string;
  version: number;
  pageStart: number | null;
  pageEnd: number | null;
  section: string | null;
  content: string;
}

export interface ModelCitation {
  source: string;
  quote: string;
}

export interface VerifiedCitation {
  /** 1-based number used in the answer text, e.g. [1]. */
  n: number;
  chunkId: string;
  documentId: string;
  title: string;
  version: number;
  page: number | null;
  section: string | null;
  quote: string;
}

export interface CheckedAnswer {
  answer: string;
  citations: VerifiedCitation[];
  droppedCitations: number;
}

/** Normalise for comparison: case, whitespace, quotes/dashes, table pipes, soft hyphens. */
export function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/­/g, '')
    .replace(/[‘’‚′]/g, "'")
    .replace(/[“”„″]/g, '"')
    .replace(/[‐-―−]/g, '-')
    .replace(/\s*\|\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * True if `quote` appears verbatim (after normalisation) in `content`.
 * An ellipsis splits the quote into parts that must all appear, in order.
 */
export function quoteAppearsIn(quote: string, content: string): boolean {
  const haystack = normalize(content);
  const parts = quote
    .split(/\.\.\.|…/)
    .map(normalize)
    .map((p) => p.replace(/^["']|["']$/g, '').trim())
    .filter((p) => p.length > 0);
  if (parts.length === 0) return false;
  if (parts.reduce((n, p) => n + p.length, 0) < 6) return false;
  let from = 0;
  for (const part of parts) {
    const at = haystack.indexOf(part, from);
    if (at === -1) return false;
    from = at + part.length;
  }
  return true;
}

/**
 * Keep only citations whose quote is really in the cited chunk, renumber them in
 * order of first appearance, and rewrite [S#] markers in the answer to [n].
 * Markers pointing at unverified or unknown sources are removed.
 */
export function checkCitations(
  answer: string,
  modelCitations: ModelCitation[],
  sources: SourceChunk[],
): CheckedAnswer {
  const byLabel = new Map(sources.map((s) => [s.label.toUpperCase(), s]));
  const verified = new Map<string, { source: SourceChunk; quote: string }>();
  let dropped = 0;

  for (const c of modelCitations) {
    const label = c.source.trim().replace(/^\[|\]$/g, '').toUpperCase();
    const source = byLabel.get(label);
    if (source && quoteAppearsIn(c.quote, source.content)) {
      if (!verified.has(label)) verified.set(label, { source, quote: c.quote.trim() });
    } else {
      dropped++;
    }
  }

  const numbers = new Map<string, number>();
  const citations: VerifiedCitation[] = [];
  const rewritten = answer.replace(/\[\s*(S\d+(?:\s*,\s*S\d+)*)\s*\]/gi, (_m, group: string) => {
    const labels = group.split(',').map((l) => l.trim().toUpperCase());
    const refs: number[] = [];
    for (const label of labels) {
      const hit = verified.get(label);
      if (!hit) continue;
      let n = numbers.get(label);
      if (n === undefined) {
        n = numbers.size + 1;
        numbers.set(label, n);
        citations.push({
          n,
          chunkId: hit.source.chunkId,
          documentId: hit.source.documentId,
          title: hit.source.title,
          version: hit.source.version,
          page: hit.source.pageStart,
          section: hit.source.section,
          quote: hit.quote,
        });
      }
      if (!refs.includes(n)) refs.push(n);
    }
    return refs.map((n) => `[${n}]`).join('');
  });

  return {
    answer: rewritten.replace(/[ \t]+([.,;:])/g, '$1').replace(/[ \t]{2,}/g, ' ').trim(),
    citations,
    droppedCitations: dropped,
  };
}
