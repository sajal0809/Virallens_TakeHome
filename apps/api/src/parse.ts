import mammoth from 'mammoth';
import { parse as parseHtml, type HTMLElement, NodeType } from 'node-html-parser';
import { extractText, getDocumentProxy } from 'unpdf';
import type { AllowedMimeType } from './config.js';

/** A run of content with one kind. Tables keep one row per line, cells joined by " | ". */
export interface Block {
  kind: 'heading' | 'text' | 'table';
  lines: string[];
}

export interface ParsedPage {
  /** 1-based page number, or null for formats without pages (DOCX/TXT/MD). */
  page: number | null;
  blocks: Block[];
}

export interface ParsedDocument {
  pages: ParsedPage[];
  pageCount: number | null;
  warnings: string[];
}

export class UnreadableDocumentError extends Error {}

/** A PDF made of page images (a scan or a photo) with no usable text layer. */
export class ScannedPdfError extends UnreadableDocumentError {
  constructor(public pageCount: number) {
    super('No selectable text found. This looks like a scanned PDF.');
  }
}

export const OCR_WARNING =
  'This PDF is a scan, so its text was read from the page images by AI (OCR). Check important figures against the original.';

/**
 * Text that OCR transcribed, with "=== PAGE n ===" markers, as a parsed document.
 * Page numbers come from the markers, so citations still point at the right page.
 */
export function parseOcrText(text: string, pageCount: number): ParsedDocument {
  const pages = new Map<number, string[]>();
  let current = 1;
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const marker = raw.match(/^\s*=+\s*PAGE\s+(\d+)\s*=+\s*$/i);
    if (marker) {
      current = Math.min(Math.max(1, Number(marker[1])), Math.max(1, pageCount));
      continue;
    }
    let line = raw.replace(/^#+\s+/, '').trim(); // models sometimes add Markdown headings
    if (!line || /^\[no text\]$/i.test(line) || /^```/.test(line)) continue;
    if (line.startsWith('|')) {
      // Markdown table row: drop the |---|---| rule, keep cells as "a | b | c".
      if (/^\|?[\s:|-]+\|?$/.test(line)) continue;
      line = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim()).join(' | ');
    }
    pages.set(current, [...(pages.get(current) ?? []), line]);
  }
  if (pages.size === 0) throw new UnreadableDocumentError('No text could be read from this scanned PDF.');
  return {
    pages: [...pages.entries()]
      .sort(([a], [b]) => a - b)
      .map(([page, lines]) => ({ page, blocks: linesToBlocks(lines) })),
    pageCount,
    warnings: [OCR_WARNING],
  };
}

export async function parseDocument(bytes: Uint8Array, mime: AllowedMimeType): Promise<ParsedDocument> {
  switch (mime) {
    case 'application/pdf':
      return parsePdf(bytes);
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
      return parseDocx(bytes);
    case 'text/plain':
    case 'text/markdown':
      return parsePlainText(new TextDecoder('utf-8').decode(bytes));
  }
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

export interface PositionedText {
  str: string;
  x: number;
  y: number;
  width: number;
  /** Approximate font size (glyph height). */
  size: number;
}

/**
 * Rebuild reading-order lines from positioned PDF text items.
 * Items on the same baseline become one line; a horizontal gap wider than ~0.8em is treated as a column break and rendered as " | ", which keeps
 * table rows intact for both retrieval and the model.
 */
export interface Line {
  text: string;
  /** Largest font size on the line; used to detect headings. */
  size: number;
  /** Baseline height from the bottom of the page (PDF units), when known. */
  y?: number;
}

export function buildLines(items: PositionedText[]): string[] {
  return buildLineObjects(items).map((l) => l.text);
}

export function buildLineObjects(items: PositionedText[]): Line[] {
  const usable = items.filter((i) => i.str.trim().length > 0);
  if (usable.length === 0) return [];

  // Group by baseline (PDF y grows upward, so sort descending for top-to-bottom).
  const sorted = [...usable].sort((a, b) => b.y - a.y || a.x - b.x);
  const rows: PositionedText[][] = [];
  for (const item of sorted) {
    const row = rows[rows.length - 1];
    const anchor = row?.[0];
    const tolerance = Math.max(2, (anchor?.size ?? item.size) * 0.45);
    if (row && anchor && Math.abs(anchor.y - item.y) <= tolerance) row.push(item);
    else rows.push([item]);
  }

  return rows
    .map((row) => {
      row.sort((a, b) => a.x - b.x);
      let line = '';
      let prevEnd: number | null = null;
      let maxSize = 0;
      for (const item of row) {
        const size = item.size || 10;
        if (prevEnd !== null) {
          const gap = item.x - prevEnd;
          // Word gaps are ~0.25em; table cell gaps are padding on both sides (>~0.8em).
          if (gap > size * 0.8) line += ' | ';
          else if (gap > size * 0.12 && !line.endsWith(' ') && !item.str.startsWith(' ')) line += ' ';
        }
        line += item.str;
        prevEnd = item.x + item.width;
        maxSize = Math.max(maxSize, item.size || 0);
      }
      return { text: line.replace(/\s+/g, ' ').trim(), size: maxSize, y: row[0]!.y };
    })
    .filter((line) => line.text.length > 0);
}

/** Group lines into blocks; consecutive lines with 2+ column breaks form a table. */
export function linesToBlocks(lines: string[], isHeading: (i: number) => boolean = () => false): Block[] {
  const blocks: Block[] = [];
  for (const [i, line] of lines.entries()) {
    if (isHeading(i)) {
      blocks.push({ kind: 'heading', lines: [line] });
      continue;
    }
    const kind: Block['kind'] = (line.match(/ \| /g)?.length ?? 0) >= 1 ? 'table' : 'text';
    const last = blocks[blocks.length - 1];
    if (last && last.kind === kind) last.lines.push(line);
    else blocks.push({ kind, lines: [line] });
  }
  // A lone "table" line is usually a label/value pair or a header with page number;
  // keep it, but as text, so it does not get table-header repetition in chunking.
  for (const block of blocks) if (block.kind === 'table' && block.lines.length < 2) block.kind = 'text';
  return mergeAdjacent(blocks);
}

function mergeAdjacent(blocks: Block[]): Block[] {
  const out: Block[] = [];
  for (const b of blocks) {
    const last = out[out.length - 1];
    if (last && last.kind === b.kind && b.kind !== 'heading') last.lines.push(...b.lines);
    else out.push({ ...b, lines: [...b.lines] });
  }
  return out;
}

/** Share of the page height, at the top and at the bottom, where running headers and footers sit. */
const EDGE = 0.075;

/**
 * Remove running headers/footers: lines that repeat (ignoring digits) on more
 * than half of the pages, e.g. "Acme Corp — Confidential — Page 3 of 40".
 *
 * Repetition alone isn't enough: long reports also repeat a table's header row
 * and section headings on every page, and those must stay (a table without its
 * header row is a list of unlabelled numbers). So a repeated line is kept when it
 * is a table header (a row followed by rows with the same number of cells), is
 * heading-sized, or, where positions are known, sits away from the page's top
 * and bottom edges.
 */
export function stripRepeatedLines<T extends string | Line>(pages: T[][], pageHeights?: number[]): T[][] {
  if (pages.length < 3) return pages;
  const text = (l: T) => (typeof l === 'string' ? l : l.text);
  const key = (l: T) => text(l).replace(/\d+/g, '#').toLowerCase();
  const cells = (t: string) => t.split(' | ').length;
  const counts = new Map<string, number>();
  for (const lines of pages) {
    for (const k of new Set(lines.map(key))) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const threshold = pages.length * 0.5;
  const sizes = pages.flat().flatMap((l) => (typeof l === 'string' ? [] : [l.size])).sort((a, b) => a - b);
  const body = sizes[Math.floor(sizes.length / 2)] ?? 0;

  return pages.map((lines, p) =>
    lines.filter((l, i) => {
      const t = text(l);
      if ((counts.get(key(l)) ?? 0) <= threshold || t.length > 120) return true;
      const next = lines[i + 1];
      if (t.includes(' | ') && next && cells(text(next)) === cells(t)) return true; // a table's header row
      if (typeof l !== 'string') {
        if (body > 0 && l.size >= body * 1.18) return true; // a heading, not a running header
        const height = pageHeights?.[p];
        if (height && l.y !== undefined && l.y > height * EDGE && l.y < height * (1 - EDGE)) return true;
      }
      return false;
    }),
  );
}

/** Headings: noticeably larger than the document's typical body size, short, not table rows. */
export function headingDetector(pages: Line[][]): (line: Line) => boolean {
  const sizes = pages.flat().map((l) => Math.round(l.size * 2) / 2).sort((a, b) => a - b);
  const body = sizes[Math.floor(sizes.length / 2)] ?? 0;
  return (line) =>
    body > 0 &&
    line.size >= body * 1.18 &&
    line.text.length <= 120 &&
    !line.text.includes(' | ') &&
    /[a-z]/i.test(line.text);
}

async function parsePdf(bytes: Uint8Array): Promise<ParsedDocument> {
  let pdf;
  try {
    pdf = await getDocumentProxy(new Uint8Array(bytes));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/password/i.test(message)) throw new UnreadableDocumentError('This PDF is password-protected.');
    throw new UnreadableDocumentError('This file could not be read as a PDF.');
  }

  const pageLines: Line[][] = [];
  const pageHeights: number[] = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const page = await pdf.getPage(n);
    pageHeights.push(page.getViewport({ scale: 1 }).height);
    const content = await page.getTextContent();
    const items: PositionedText[] = [];
    for (const raw of content.items) {
      // pdf.js returns TextItem | TextMarkedContent; only TextItem has `str`.
      if (!('str' in raw)) continue;
      const t = raw.transform as number[];
      items.push({
        str: raw.str,
        x: t[4] ?? 0,
        y: t[5] ?? 0,
        width: raw.width,
        size: Math.abs(t[3] ?? 0) || raw.height || 10,
      });
    }
    pageLines.push(buildLineObjects(items));
    page.cleanup();
  }

  const warnings: string[] = [];
  const emptyPages = pageLines.flatMap((lines, i) =>
    lines.map((l) => l.text).join('').length < 20 ? [i + 1] : [],
  );
  if (emptyPages.length === pageLines.length) {
    // Fall back to pdf.js plain extraction once before giving up.
    const { text } = await extractText(pdf, { mergePages: true });
    if (text.trim().length < 20 * pageLines.length) throw new ScannedPdfError(pdf.numPages);
  }
  if (emptyPages.length > 0 && emptyPages.length < pageLines.length) {
    warnings.push(
      `${emptyPages.length} page(s) have no selectable text (likely scanned images) and cannot be searched: ` +
        summarizePageList(emptyPages),
    );
  }

  const cleaned = stripRepeatedLines(pageLines, pageHeights);
  // A scan with a stamp or code on every page: once the repeated line is removed, nothing is left.
  if (cleaned.every((lines) => lines.map((l) => l.text).join('').length < 20)) throw new ScannedPdfError(pdf.numPages);
  const isHeading = headingDetector(cleaned);
  return {
    pages: cleaned.map((lines, i) => ({
      page: i + 1,
      blocks: linesToBlocks(
        lines.map((l) => l.text),
        (j) => isHeading(lines[j]!),
      ),
    })),
    pageCount: pdf.numPages,
    warnings,
  };
}

function summarizePageList(pages: number[]): string {
  const shown = pages.slice(0, 15).join(', ');
  return pages.length > 15 ? `${shown}, …` : shown;
}

// ---------------------------------------------------------------------------
// DOCX: convert to HTML with mammoth, then walk headings, paragraphs, lists, tables.
// ---------------------------------------------------------------------------

async function parseDocx(bytes: Uint8Array): Promise<ParsedDocument> {
  let html: string;
  try {
    ({ value: html } = await mammoth.convertToHtml({ buffer: Buffer.from(bytes) }));
  } catch {
    throw new UnreadableDocumentError('This file could not be read as a Word document.');
  }
  const blocks = htmlToBlocks(html);
  if (blocks.length === 0) throw new UnreadableDocumentError('This document contains no text.');
  return { pages: [{ page: null, blocks }], pageCount: null, warnings: [] };
}

export function htmlToBlocks(html: string): Block[] {
  const root = parseHtml(html);
  const blocks: Block[] = [];
  const push = (kind: Block['kind'], line: string) => {
    const text = line.replace(/\s+/g, ' ').trim();
    if (!text) return;
    const last = blocks[blocks.length - 1];
    if (last && last.kind === kind && kind !== 'heading') last.lines.push(text);
    else blocks.push({ kind, lines: [text] });
  };

  const walk = (el: HTMLElement) => {
    for (const node of el.childNodes) {
      if (node.nodeType !== NodeType.ELEMENT_NODE) {
        push('text', node.textContent);
        continue;
      }
      const child = node as HTMLElement;
      const tag = child.tagName?.toLowerCase();
      if (/^h[1-6]$/.test(tag)) push('heading', child.textContent);
      else if (tag === 'table') {
        const rows = child.querySelectorAll('tr').map((tr) =>
          tr
            .querySelectorAll('th,td')
            .map((cell) => cell.textContent.replace(/\s+/g, ' ').trim())
            .join(' | '),
        );
        const rowsWithText = rows.filter((r) => r.replace(/[|\s]/g, '').length > 0);
        if (rowsWithText.length > 0) blocks.push({ kind: 'table', lines: rowsWithText });
      } else if (tag === 'li') push('text', `- ${child.textContent}`);
      else if (tag === 'ul' || tag === 'ol') walk(child);
      else push('text', child.textContent);
    }
  };
  walk(root);
  return blocks;
}

// ---------------------------------------------------------------------------
// Plain text / Markdown
// ---------------------------------------------------------------------------

export function parsePlainText(text: string): ParsedDocument {
  const blocks: Block[] = [];
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    // Markdown tables: keep rows, drop the |---|---| separator.
    if (/^\s*\|.*\|\s*$/.test(line)) {
      if (/^\s*\|?[\s:-]+(\|[\s:-]+)+\|?\s*$/.test(line)) continue;
      const row = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim()).join(' | ');
      const last = blocks[blocks.length - 1];
      if (last?.kind === 'table') last.lines.push(row);
      else blocks.push({ kind: 'table', lines: [row] });
      continue;
    }
    if (/^#{1,6}\s/.test(line)) {
      blocks.push({ kind: 'heading', lines: [line.replace(/^#+\s*/, '')] });
      continue;
    }
    const last = blocks[blocks.length - 1];
    if (last?.kind === 'text') last.lines.push(line.trim());
    else blocks.push({ kind: 'text', lines: [line.trim()] });
  }
  if (blocks.length === 0) throw new UnreadableDocumentError('This document contains no text.');
  return { pages: [{ page: null, blocks }], pageCount: null, warnings: [] };
}
