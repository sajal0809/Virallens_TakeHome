/**
 * Spotting a re-upload of a document the user already has, so the new file can
 * replace the old one instead of both being searched (an old version must never
 * answer questions). Pure functions; the web app has a copy of `nameKey`.
 */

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

/** "travel policy v1" → "travel policy": a title that names one version reads wrong on the next. */
export function familyTitle(title: string): string {
  return title.replace(/(^|[\s_-]+)(v|ver|version|rev)\.?\s*\d+$/i, '').trim() || title;
}

/** Names match when their keys are equal and carry at least one real word. */
export function sameDocumentName(a: string, b: string): boolean {
  const ka = nameKey(a);
  return ka.length >= 3 && ka === nameKey(b);
}

/** Hashed word 5-grams of a text: what two versions of one document mostly share. */
export function shingles(text: string, size = 5): Set<number> {
  const words = text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const out = new Set<number>();
  for (let i = 0; i + size <= words.length; i++) {
    let h = 2166136261;
    for (const ch of words.slice(i, i + size).join(' ')) {
      h ^= ch.codePointAt(0)!;
      h = Math.imul(h, 16777619);
    }
    out.add(h >>> 0);
  }
  return out;
}

/** Share of the smaller text's 5-grams that also occur in the other (0–1). */
export function contentOverlap(a: Set<number>, b: Set<number>): number {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  if (small.size === 0) return 0;
  let shared = 0;
  for (const h of small) if (large.has(h)) shared++;
  return shared / small.size;
}

/**
 * Two versions of one document share most of their wording; two different
 * documents on the same topic share very little at the 5-word level.
 */
export const LIKELY_VERSION_OVERLAP = 0.5;
