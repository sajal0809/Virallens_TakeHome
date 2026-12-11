import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { chunkDocument } from '../src/chunk.js';
import { OCR_WARNING, parseDocument, parseOcrText, ScannedPdfError } from '../src/parse.js';

describe('scanned PDFs', () => {
  it('detects a scan even when every page carries a small printed code', async () => {
    // Page images plus a tiny code on every page (like a lab report's barcode text). The code is
    // stripped as a running footer, which used to leave nothing and fail with "No text could be extracted".
    const bytes = new Uint8Array(await readFile(new URL('./fixtures/scanned-with-stamp.pdf', import.meta.url)));
    const err = await parseDocument(bytes, 'application/pdf').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ScannedPdfError);
    expect((err as ScannedPdfError).pageCount).toBe(3);
  });

  it('turns OCR output into pages, keeping page numbers and table rows', () => {
    const ocr = [
      '=== PAGE 1 ===',
      '# City Diagnostics',
      'Patient: A. Test   Sample date: 18/09/2026',
      '| Test | Result | Unit | Reference range |',
      '|---|---|---|---|',
      '| Haemoglobin | 13.2 | g/dL | 13.0 - 17.0 |',
      '=== PAGE 2 ===',
      '[no text]',
      '=== PAGE 3 ===',
      'Urine pH 6.0',
    ].join('\n');
    const parsed = parseOcrText(ocr, 3);
    expect(parsed.pageCount).toBe(3);
    expect(parsed.warnings).toEqual([OCR_WARNING]);
    expect(parsed.pages.map((p) => p.page)).toEqual([1, 3]);
    const chunks = chunkDocument(parsed);
    const text = chunks.map((c) => c.content).join('\n');
    expect(text).toContain('Haemoglobin | 13.2 | g/dL | 13.0 - 17.0');
    expect(text).not.toContain('---');
    expect(text).not.toContain('# City');
    // Citations take the page of the quoted line, so a quote from page 3 says page 3.
    const urine = chunks.find((c) => c.content.includes('Urine pH'))!;
    const line = urine.content.split('\n').findIndex((l) => l.includes('Urine pH'));
    expect(urine.linePages[line]).toBe(3);
  });

  it('clamps page markers to the real page count and rejects empty output', () => {
    expect(parseOcrText('=== PAGE 9 ===\nhello there', 2).pages[0]!.page).toBe(2);
    expect(() => parseOcrText('=== PAGE 1 ===\n[no text]', 1)).toThrow();
  });
});
