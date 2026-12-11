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
  /** Page of each line of content; see Chunk.linePages. */
  linePages: (number | null)[];
  content: string;
  /** Upload date (YYYY-MM-DD), so the model can say which of two disagreeing documents is newer. */
  uploadedAt?: string;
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

export interface CitationDiagnostic {
  /** Did the citation name a source we actually sent? */
  labelOk: boolean;
  quoteChars: number;
  /** Length of the longest leading part of the quote found in the source (normalised). */
  matchedChars: number;
  verified: boolean;
}

export interface CheckedAnswer {
  answer: string;
  citations: VerifiedCitation[];
  droppedCitations: number;
  /** Counts only, never text: safe to log. */
  diagnostics: CitationDiagnostic[];
}

/** Accepts "S2", "[S2]", "s2", "2", "Source 2", "source S2" -> "S2". */
export function canonicalLabel(raw: string): string | null {
  const m = raw.trim().match(/^\[?\s*(?:source\s*)?s?\s*(\d+)\s*\]?$/i);
  return m ? `S${Number(m[1])}` : null;
}

/**
 * Bring the citation-marker styles models produce to "[S1]": 【S1】 / 【1】 (gpt-oss),
 * [^1] (footnote style), (S1), [source: S1].
 */
export function normalizeMarkers(text: string): string {
  return text
    // Invisible characters models sometimes put inside markers ("[\u200bS1]").
    .replace(/\[([\u200b-\u200d\ufeff\s]*)(S?\d+(?:\s*,\s*S?\d+)*)[\u200b-\u200d\ufeff\s]*\]/gi, '[$2]')
    .replace(/【\s*([^】]*?)\s*】/g, (_m, inner: string) => `[${inner.replace(/[†‡].*$/, '').trim()}]`)
    .replace(/\[\^\s*(S?\d+)\s*\]/gi, '[$1]')
    .replace(/\(\s*(S\d+(?:\s*,\s*S\d+)*)\s*\)/gi, '[$1]')
    .replace(/\[\s*sources?\s*:?\s*(S?\d+(?:\s*,\s*S?\d+)*)\s*\]/gi, '[$1]');
}

/** How many leading characters of the (normalised) quote occur in the source. */
function matchedPrefix(quote: string, content: string): number {
  const q = normalize(quote);
  const hay = normalize(content);
  let lo = 0;
  let hi = q.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (hay.includes(q.slice(0, mid))) lo = mid;
    else hi = mid - 1;
  }
  return lo;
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
    // Decorative symbols (bullets, arrows, icons) carry no meaning a quote must preserve.
    .replace(/[\p{So}\p{Sk}•·▪◦]/gu, ' ')
    .replace(/\s+/g, ' ')
    // A word hyphenated across a line break ("payment-⏎driven") matches "payment-driven".
    .replace(/(\p{L})- (?=\p{L})/gu, '$1-')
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
 * The page a verified quote actually sits on. A chunk can span pages, so we find
 * the first line where the quote starts rather than using the chunk's first page.
 */
export function pageOfQuote(quote: string, source: SourceChunk): number | null {
  const lines = source.content.split('\n').map(normalize);
  const firstPart = normalize(quote.split(/\.\.\.|…/)[0] ?? '').replace(/^["']|["']$/g, '');
  const probe = firstPart.slice(0, 60);
  const head = probe.slice(0, 20);
  if (!head) return source.pageStart;
  for (let i = 0; i < lines.length; i++) {
    // The quote starts on line i if that line contains its opening words and the
    // text from line i onward (quotes can wrap) contains the opening of the quote.
    if (lines[i]!.includes(head) && lines.slice(i, i + 4).join(' ').includes(probe)) {
      return source.linePages[i] ?? source.pageStart;
    }
  }
  return source.pageStart;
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

  const diagnostics: CitationDiagnostic[] = [];
  for (const c of modelCitations) {
    const label = canonicalLabel(c.source) ?? c.source.trim().toUpperCase();
    const source = byLabel.get(label);
    // Models sometimes repeat the label inside the quote ("[S2] Built ...").
    const quote = c.quote.trim().replace(/^\[\s*S?\d+\s*\]\s*/i, '');
    const ok = Boolean(source && quoteAppearsIn(quote, source.content));
    diagnostics.push({
      labelOk: Boolean(source),
      quoteChars: quote.length,
      matchedChars: source ? matchedPrefix(quote.split(/\.\.\.|…/)[0] ?? '', source.content) : 0,
      verified: ok,
    });
    if (source && ok) {
      if (!verified.has(label)) verified.set(label, { source, quote });
    } else {
      dropped++;
    }
  }

  const numbers = new Map<string, number>();
  const citations: VerifiedCitation[] = [];
  const addCitation = (label: string): number | undefined => {
    const hit = verified.get(label);
    if (!hit) return undefined;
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
        page: pageOfQuote(hit.quote, hit.source),
        section: hit.source.section,
        quote: hit.quote,
      });
    }
    return n;
  };
  const rewritten = normalizeMarkers(answer).replace(/\[\s*(S?\d+(?:\s*,\s*S?\d+)*)\s*\]/gi, (_m, group: string) => {
    const labels = group.split(',').map((l) => canonicalLabel(l) ?? l.trim().toUpperCase());
    const refs: number[] = [];
    for (const label of labels) {
      const n = addCitation(label);
      if (n !== undefined && !refs.includes(n)) refs.push(n);
    }
    return refs.map((n) => `[${n}]`).join('');
  });

  // Verified evidence the answer text didn't mark is still shown, never silently discarded.
  const unmarked: number[] = [];
  for (const label of verified.keys()) {
    if (!numbers.has(label)) unmarked.push(addCitation(label)!);
  }
  const withUnmarked = unmarked.length
    ? `${rewritten.trimEnd()} ${unmarked.map((n) => `[${n}]`).join('')}`
    : rewritten;

  return {
    answer: withUnmarked.replace(/[ \t]+([.,;:])/g, '$1').replace(/[ \t]{2,}/g, ' ').trim(),
    citations,
    droppedCitations: dropped,
    diagnostics,
  };
}
