import { describe, expect, it } from 'vitest';
import { checkCitations, pageOfQuote, quoteAppearsIn, type SourceChunk } from '../src/citations.js';

const source = (label: string, content: string): SourceChunk => ({
  label,
  chunkId: `chunk-${label}`,
  documentId: `doc-${label}`,
  title: `Doc ${label}`,
  version: 1,
  pageStart: 3,
  pageEnd: 3,
  section: null,
  linePages: content.split('\n').map(() => 3),
  content,
});

describe('quoteAppearsIn', () => {
  const content = 'The notice period is “ninety (90) days” for either party.\nQ3 | 4.2 | 5.1';

  it('accepts exact quotes regardless of case, whitespace and curly quotes', () => {
    expect(quoteAppearsIn('the notice period is "ninety (90)   days"', content)).toBe(true);
  });

  it('treats table pipes as whitespace', () => {
    expect(quoteAppearsIn('Q3 4.2 5.1', content)).toBe(true);
  });

  it('rejects paraphrases and invented numbers', () => {
    expect(quoteAppearsIn('notice period is 60 days', content)).toBe(false);
    expect(quoteAppearsIn('either party may give ninety days notice', content)).toBe(false);
  });

  it('supports ellipses but requires order', () => {
    expect(quoteAppearsIn('The notice period … either party', content)).toBe(true);
    expect(quoteAppearsIn('either party … The notice period', content)).toBe(false);
  });

  it('matches words hyphenated across a line break, as in real resumes and reports', () => {
    const resume = 'by building a Tizen .NET user app, payment-\ndriven enforcement services';
    expect(quoteAppearsIn('a Tizen .NET user app, payment-driven enforcement services', resume)).toBe(true);
  });

  it('ignores decorative bullets and arrows but nothing that carries meaning', () => {
    const resume = 'BuzzOnEarth ↗ | June 2023 – July 2023\n• Built a React.js platform for 5,000+ students';
    expect(quoteAppearsIn('BuzzOnEarth | June 2023 - July 2023', resume)).toBe(true);
    expect(quoteAppearsIn('Built a React.js platform for 5,000+ students', resume)).toBe(true);
    // Still strict where it matters:
    expect(quoteAppearsIn('Built a React.js platform for 6,000+ students', resume)).toBe(false);
    expect(quoteAppearsIn('BuzzOnEarth | June 2022 - July 2023', resume)).toBe(false);
    expect(quoteAppearsIn('payment driven enforcement', 'payment-\ndriven enforcement')).toBe(false);
  });

  it('rejects trivially short quotes', () => {
    expect(quoteAppearsIn('the', content)).toBe(false);
  });
});

describe('pageOfQuote', () => {
  it('returns the page the quote is on, not the first page of the chunk', () => {
    const src = {
      ...source('S1', 'Intro on page one.\nRevenue table | 41.2\nRisks: the Rotterdam lease expires on\n31 March 2027.'),
      pageStart: 1,
      linePages: [1, 2, 3, 3],
    };
    expect(pageOfQuote('Rotterdam lease expires on 31 March 2027', src)).toBe(3);
    expect(pageOfQuote('Revenue table 41.2', src)).toBe(2);
    expect(pageOfQuote('Intro on page one', src)).toBe(1);
  });
});

describe('checkCitations', () => {
  const sources = [
    source('S1', 'Payment is due within 30 days of invoice.'),
    source('S2', 'Late payments accrue interest at 2% per month.'),
    source('S3', 'Unrelated text.'),
  ];

  it('keeps verified citations and renumbers in order of appearance', () => {
    const result = checkCitations(
      'Interest is 2% per month [S2]. Payment is due in 30 days [S1].',
      [
        { source: 'S1', quote: 'Payment is due within 30 days' },
        { source: 'S2', quote: 'interest at 2% per month' },
      ],
      sources,
    );
    expect(result.answer).toBe('Interest is 2% per month [1]. Payment is due in 30 days [2].');
    expect(result.citations.map((c) => c.chunkId)).toEqual(['chunk-S2', 'chunk-S1']);
    expect(result.droppedCitations).toBe(0);
  });

  it('drops a citation whose quote is not in the source, and its marker', () => {
    const result = checkCitations(
      'Payment is due in 45 days [S1].',
      [{ source: 'S1', quote: 'Payment is due within 45 days' }],
      sources,
    );
    expect(result.citations).toHaveLength(0);
    expect(result.answer).toBe('Payment is due in 45 days.');
    expect(result.droppedCitations).toBe(1);
  });

  it('ignores citations to sources that were never provided', () => {
    const result = checkCitations('Something [S9].', [{ source: 'S9', quote: 'Unrelated text.' }], sources);
    expect(result.citations).toHaveLength(0);
  });

  it('accepts the label formats models actually produce', () => {
    for (const label of ['S2', '[S2]', 's2', '2', 'Source 2', 'source S2', ' [ S2 ] ']) {
      const result = checkCitations('Late fees apply [2].', [{ source: label, quote: 'Late payments accrue interest' }], sources);
      expect(result.citations.map((c) => c.chunkId), label).toEqual(['chunk-S2']);
    }
  });

  it('strips a label repeated inside the quote, and reports diagnostics without text', () => {
    const result = checkCitations('x [S1]', [{ source: 'S1', quote: '[S1] Payment is due within 30 days' }, { source: 'S9', quote: 'nope nope nope' }], sources);
    expect(result.citations).toHaveLength(1);
    expect(result.diagnostics).toEqual([
      { labelOk: true, quoteChars: 29, matchedChars: 29, verified: true },
      { labelOk: false, quoteChars: 14, matchedChars: 0, verified: false },
    ]);
    expect(JSON.stringify(result.diagnostics)).not.toMatch(/Payment|nope/);
  });

  it('understands the marker styles models emit: 【1】, 【S2】, [^1], (S2)', () => {
    const quotes = [
      { source: 'S1', quote: 'Payment is due within 30 days' },
      { source: 'S2', quote: 'Late payments accrue interest' },
    ];
    for (const [answer, expected] of [
      ['Due in 30 days 【1】. Interest applies 【S2】.', 'Due in 30 days [1]. Interest applies [2].'],
      ['Due in 30 days[^1]. Interest applies (S2).', 'Due in 30 days[1]. Interest applies [2].'],
      ['Due in 30 days 【1†L3-L4】.', 'Due in 30 days [1] [2]'],
      ['Due in 30 days [\u200bS1]. Interest applies [S2\u200b].', 'Due in 30 days [1]. Interest applies [2].'], // seen live
    ] as const) {
      const result = checkCitations(answer, quotes, sources);
      expect(result.citations.length, answer).toBeGreaterThan(0);
      expect(result.answer.startsWith(expected.replace(/ \[2\]$/, '').replace(/\.$/, '')), `${answer} -> ${result.answer}`).toBe(true);
    }
  });

  it('keeps verified evidence even when the answer has no markers at all (the live bug)', () => {
    const result = checkCitations(
      'Payment is due within 30 days and late payments accrue interest.',
      [
        { source: 'S1', quote: 'Payment is due within 30 days' },
        { source: 'S2', quote: 'Late payments accrue interest' },
      ],
      sources,
    );
    expect(result.citations.map((c) => c.chunkId)).toEqual(['chunk-S1', 'chunk-S2']);
    expect(result.answer).toBe('Payment is due within 30 days and late payments accrue interest. [1][2]');
  });

  it('still adds nothing for quotes that fail verification', () => {
    const result = checkCitations('Due in 45 days.', [{ source: 'S1', quote: 'Payment is due within 45 days' }], sources);
    expect(result.citations).toHaveLength(0);
    expect(result.answer).toBe('Due in 45 days.');
  });

  it('handles grouped markers like [S1, S2]', () => {
    const result = checkCitations(
      'Terms apply [S1, S2].',
      [
        { source: 'S1', quote: 'Payment is due within 30 days' },
        { source: 'S2', quote: 'Late payments accrue interest' },
      ],
      sources,
    );
    expect(result.answer).toBe('Terms apply [1][2].');
  });
});
