import { describe, expect, it } from 'vitest';
import { contentOverlap, familyTitle, nameKey, sameDocumentName, shingles } from '../src/versions.js';

describe('nameKey', () => {
  it('drops version markers, dates, years, copies and extensions', () => {
    expect(nameKey('Travel-Policy_v2 (1).pdf')).toBe('travel policy');
    expect(nameKey('travel policy final.docx')).toBe('travel policy');
    expect(nameKey('Travel Policy 2026-03-01.pdf')).toBe('travel policy');
    expect(nameKey('northwind-annual-report-fy2025.pdf')).toBe('northwind annual report');
    expect(nameKey('MSA rev3 - updated copy.md')).toBe('msa');
  });

  it('matches versions of one document but not different documents', () => {
    expect(sameDocumentName('travel-policy-v1.pdf', 'travel-policy-v2.pdf')).toBe(true);
    expect(sameDocumentName('travel policy v1', 'Travel_Policy_FINAL.pdf')).toBe(true);
    expect(sameDocumentName('travel-policy.pdf', 'expense-policy.pdf')).toBe(false);
    expect(sameDocumentName('acme-freight-msa.docx', 'acme-freight-sow.docx')).toBe(false);
  });

  it('never matches on names that are only numbers or version words', () => {
    expect(sameDocumentName('2024.pdf', '2025.pdf')).toBe(false);
    expect(sameDocumentName('final.pdf', 'final v2.pdf')).toBe(false);
  });
});

describe('contentOverlap', () => {
  const v1 =
    'Employees must submit expense claims within 30 days of travel. Hotel per night EUR 150. Economy class is required for flights under six hours. Meals are reimbursed up to EUR 60 per day with receipts.';
  const v2 = v1.replace('EUR 150', 'EUR 180').replace('30 days', '45 days');
  const other =
    'Acme Freight GmbH will carry goods for Northwind Logistics. Invoices are payable within 45 days. Liability is limited to the value of the goods carried under this agreement.';

  it('sees two versions of one text as mostly the same', () => {
    expect(contentOverlap(shingles(v1), shingles(v2))).toBeGreaterThan(0.5);
  });

  it('sees different documents as different', () => {
    expect(contentOverlap(shingles(v1), shingles(other))).toBeLessThan(0.1);
  });

  it('is 0 for empty text', () => {
    expect(contentOverlap(shingles(''), shingles(v1))).toBe(0);
  });
});

describe('familyTitle', () => {
  it('drops a trailing version number only', () => {
    expect(familyTitle('travel policy v1')).toBe('travel policy');
    expect(familyTitle('MSA_rev2')).toBe('MSA');
    expect(familyTitle('northwind annual report fy2025')).toBe('northwind annual report fy2025');
    expect(familyTitle('v1')).toBe('v1');
  });
});
