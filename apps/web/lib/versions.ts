import type { DocumentItem } from './api';

// Copy of nameKey/sameDocumentName in apps/api/src/versions.ts (unit-tested there); keep the two in step.
const VERSION_WORDS = new Set([
  'final', 'draft', 'latest', 'updated', 'update', 'new', 'newer', 'revised', 'rev', 'copy', 'version', 'ver', 'v',
  'edit', 'edited', 'amended', 'current', 'old',
]);

/**
 * File name or title reduced to what stays the same across versions:
 * "Travel-Policy_v2 (1).pdf" and "travel policy final.docx" → "travel policy".
 * Version numbers, dates, years and words like "final" or "copy" are dropped.
 */
export function nameKey(name: string): string {
  const words = name
    .toLowerCase()
    .replace(/\.(pdf|docx|txt|md|markdown)$/, '')
    .replace(/\(\d+\)/g, ' ') // "report (1)"
    .replace(/\d{4}[-_.]\d{1,2}[-_.]\d{1,2}|\d{1,2}[-_.]\d{1,2}[-_.]\d{2,4}/g, ' ') // dates
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .filter((w) => !VERSION_WORDS.has(w))
    .filter((w) => !/^(v|ver|rev|r)\d+$/.test(w)) // v2, rev3
    .filter((w) => !/^(fy)?\d+$/.test(w)); // years, fy2025, bare numbers
  return words.join(' ');
}

/** Names match when their keys are equal and carry at least one real word. */
export function sameDocumentName(a: string, b: string): boolean {
  const ka = nameKey(a);
  return ka.length >= 3 && ka === nameKey(b);
}

/** An existing document this file is probably a new version of, judged by name. */
export function findNameMatch(fileName: string, documents: DocumentItem[]): DocumentItem | null {
  return (
    documents.find(
      (d) => d.status === 'ready' && (sameDocumentName(fileName, d.title) || d.versions.some((v) => sameDocumentName(fileName, v.fileName))),
    ) ?? null
  );
}
