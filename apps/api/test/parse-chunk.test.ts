import { describe, expect, it } from 'vitest';
import { chunkDocument, splitLong } from '../src/chunk.js';
import {
  buildLines,
  htmlToBlocks,
  linesToBlocks,
  parsePlainText,
  stripRepeatedLines,
  type PositionedText,
} from '../src/parse.js';

const item = (str: string, x: number, y: number, size = 10): PositionedText => ({
  str,
  x,
  y,
  width: str.length * size * 0.5,
  size,
});

describe('buildLines (PDF layout reconstruction)', () => {
  it('orders lines top to bottom and joins words on the same baseline', () => {
    const lines = buildLines([item('world', 40, 700), item('Hello', 10, 700.5), item('Next line', 10, 680)]);
    expect(lines).toEqual(['Hello world', 'Next line']);
  });

  it('turns wide horizontal gaps into column separators (tables)', () => {
    const lines = buildLines([
      item('Quarter', 10, 500),
      item('Revenue', 150, 500),
      item('Margin', 300, 500),
      item('Q3', 10, 485),
      item('4.2M', 150, 485),
      item('18%', 300, 485),
    ]);
    expect(lines).toEqual(['Quarter | Revenue | Margin', 'Q3 | 4.2M | 18%']);
    expect(linesToBlocks(lines)).toEqual([{ kind: 'table', lines }]);
  });
});

describe('stripRepeatedLines', () => {
  it('removes running headers/footers that differ only by page number', () => {
    const pages = [1, 2, 3, 4].map((n) => [`ACME Confidential - Page ${n} of 4`, `Body text ${'x'.repeat(n)}`]);
    const cleaned = stripRepeatedLines(pages);
    expect(cleaned.every((p) => p.length === 1 && p[0]!.startsWith('Body'))).toBe(true);
  });
});

describe('parsePlainText', () => {
  it('parses markdown headings and tables, dropping the separator row', () => {
    const doc = parsePlainText('# Pricing\n\n| Plan | Price |\n|---|---|\n| Pro | $20 |\n\nNotes here.');
    expect(doc.pages[0]!.blocks).toEqual([
      { kind: 'heading', lines: ['Pricing'] },
      { kind: 'table', lines: ['Plan | Price', 'Pro | $20'] },
      { kind: 'text', lines: ['Notes here.'] },
    ]);
  });
});

describe('htmlToBlocks (DOCX)', () => {
  it('keeps table rows and headings', () => {
    const blocks = htmlToBlocks(
      '<h1>Leave policy</h1><p>Applies to all staff.</p><table><tr><td>Type</td><td>Days</td></tr><tr><td>Sick</td><td>10</td></tr></table>',
    );
    expect(blocks).toEqual([
      { kind: 'heading', lines: ['Leave policy'] },
      { kind: 'text', lines: ['Applies to all staff.'] },
      { kind: 'table', lines: ['Type | Days', 'Sick | 10'] },
    ]);
  });
});

describe('chunkDocument', () => {
  it('repeats the table header when a table spans chunks and never splits a row', () => {
    const rows = Array.from({ length: 60 }, (_, i) => `Item ${i} | ${i * 10} | note ${'z'.repeat(20)}`);
    const chunks = chunkDocument(
      { pages: [{ page: 7, blocks: [{ kind: 'table', lines: ['Item | Price | Note', ...rows] }] }], pageCount: 7, warnings: [] },
      { targetChars: 500 },
    );
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks.slice(1)) {
      expect(chunk.content.startsWith('Item | Price | Note')).toBe(true);
    }
    const allRows = chunks.flatMap((c) => c.content.split('\n')).filter((l) => /^Item \d/.test(l));
    expect(allRows).toEqual(rows);
    expect(chunks.every((c) => c.pageStart === 7)).toBe(true);
  });

  it('tracks page ranges and section headings', () => {
    const chunks = chunkDocument({
      pages: [
        { page: 1, blocks: [{ kind: 'heading', lines: ['Termination'] }, { kind: 'text', lines: ['Either party may terminate.'] }] },
        { page: 2, blocks: [{ kind: 'text', lines: ['Notice must be in writing.'] }] },
      ],
      pageCount: 2,
      warnings: [],
    });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({ pageStart: 1, pageEnd: 2, section: 'Termination', linePages: [1, 1, 2] });
  });

  it('splits very long lines on sentence boundaries', () => {
    const parts = splitLong('A sentence. '.repeat(100), 120);
    expect(parts.every((p) => p.length <= 120)).toBe(true);
    expect(parts.join(' ').replace(/\s+/g, ' ')).toContain('A sentence.');
  });
});
