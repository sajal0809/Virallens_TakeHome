import type { ParsedDocument } from './parse.js';

export interface Chunk {
  index: number;
  content: string;
  pageStart: number | null;
  pageEnd: number | null;
  /** Page of each line in `content` (split on \n), so citations can point at the exact page. */
  linePages: (number | null)[];
  /** Nearest preceding heading, if the format has them. */
  section: string | null;
}

export interface ChunkOptions {
  /** Soft target size in characters (~350 tokens at 1500). */
  targetChars: number;
  /** Hard ceiling; a single line longer than this is split on sentence/word boundaries. */
  maxChars: number;
  /** Characters of trailing prose carried into the next chunk for context. */
  overlapChars: number;
}

const DEFAULTS: ChunkOptions = { targetChars: 1500, maxChars: 2400, overlapChars: 250 };

/**
 * Structure-aware chunking:
 * - never splits inside a table row; when a table continues into a new chunk its
 *   header row is repeated, so "Q3 | 4.2" still means something on its own;
 * - starts a new chunk at headings and records the section title;
 * - tracks page ranges so every answer can point to a page;
 * - carries a short prose overlap (never table rows) between chunks.
 */
export function chunkDocument(doc: ParsedDocument, options: Partial<ChunkOptions> = {}): Chunk[] {
  const opts = { ...DEFAULTS, ...options };
  const chunks: Chunk[] = [];

  let lines: { text: string; page: number | null }[] = [];
  let size = 0;
  let pageStart: number | null = null;
  let pageEnd: number | null = null;
  let section: string | null = null;
  let chunkSection: string | null = null;

  const flush = (carryOverlap: boolean) => {
    const kept = lines.filter((l) => l.text.trim().length > 0);
    if (kept.length) {
      chunks.push({
        index: chunks.length,
        content: kept.map((l) => l.text).join('\n'),
        pageStart,
        pageEnd,
        linePages: kept.map((l) => l.page),
        section: chunkSection,
      });
    }
    const overlap = carryOverlap ? takeOverlap(lines, opts.overlapChars) : [];
    lines = overlap;
    size = overlap.reduce((n, l) => n + l.text.length + 1, 0);
    pageStart = overlap[0]?.page ?? null;
    chunkSection = section;
  };

  const add = (line: string, page: number | null) => {
    if (lines.length === 0) chunkSection = section;
    if (pageStart === null) pageStart = page;
    pageEnd = page ?? pageEnd;
    lines.push({ text: line, page });
    size += line.length + 1;
  };

  for (const page of doc.pages) {
    for (const block of page.blocks) {
      if (block.kind === 'heading') {
        if (size > opts.targetChars * 0.3) flush(false);
        section = block.lines.join(' ').slice(0, 200);
        chunkSection = lines.length === 0 ? section : chunkSection;
        add(block.lines.join(' '), page.page);
        continue;
      }

      if (block.kind === 'table') {
        const header = block.lines[0] ?? '';
        block.lines.forEach((row, i) => {
          if (size + row.length > opts.targetChars && lines.length > 0) {
            flush(false);
            // Repeat the header so continuation rows stay interpretable.
            if (i > 0 && header) add(`${header}  (table continued)`, page.page);
          }
          add(row.length > opts.maxChars ? row.slice(0, opts.maxChars) : row, page.page);
        });
        continue;
      }

      for (const line of block.lines) {
        for (const piece of splitLong(line, opts.maxChars)) {
          if (size + piece.length > opts.targetChars && lines.length > 0) flush(true);
          add(piece, page.page);
        }
      }
    }
  }
  flush(false);
  return chunks;
}

function takeOverlap<T extends { text: string }>(lines: T[], budget: number): T[] {
  const out: T[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || line.text.includes(' | ')) break; // never carry table rows
    if (used + line.text.length > budget) break;
    out.unshift(line);
    used += line.text.length;
  }
  return out;
}

/** Split an over-long line on sentence boundaries, then words. */
export function splitLong(line: string, max: number): string[] {
  if (line.length <= max) return [line];
  const sentences = line.match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g) ?? [line];
  const out: string[] = [];
  let current = '';
  for (const s of sentences) {
    if (s.length > max) {
      if (current) out.push(current.trim());
      current = '';
      for (let i = 0; i < s.length; i += max) out.push(s.slice(i, i + max).trim());
      continue;
    }
    if ((current + s).length > max) {
      out.push(current.trim());
      current = s;
    } else current += s;
  }
  if (current.trim()) out.push(current.trim());
  return out.filter(Boolean);
}

/** Text that gets embedded: chunk content plus document context it lacks on its own. */
export function embeddingText(title: string, chunk: Chunk): string {
  const where = [
    `Document: ${title}`,
    chunk.section ? `Section: ${chunk.section}` : null,
    chunk.pageStart ? `Page: ${chunk.pageStart}` : null,
  ].filter(Boolean);
  return `${where.join('\n')}\n\n${chunk.content}`;
}
