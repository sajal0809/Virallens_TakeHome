// Deterministic stand-in for OpenAI, enabled only with FAKE_LLM=1 outside production.
// It is deliberately dumb: it answers with the single best-matching sentence, quoted,
// so the citation-verification and UI paths can be exercised without an API key.
import { createHash } from 'node:crypto';
import type { SourceChunk } from './citations.js';
import type { DocumentBrief, ModelAnswer } from './llm.js';

const STOP = new Set('the a an of to in on for and or is are was what which who how when does do i my our your with by at from it this that be as'.split(' '));

const words = (t: string) => (t.toLowerCase().match(/[a-z0-9.%]+/g) ?? []).filter((w) => !STOP.has(w));

export function embedding(text: string): number[] {
  const v = new Array<number>(1536).fill(0);
  for (const w of words(text)) v[createHash('sha1').update(w).digest().readUInt16BE(0) % 1536]! += 1;
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / norm);
}

export function answer(question: string, sources: SourceChunk[]): ModelAnswer {
  const q = new Set(words(question));
  let best: { label: string; line: string; score: number } | null = null;
  for (const s of sources) {
    for (const line of s.content.split('\n')) {
      const score = words(line).filter((w) => q.has(w)).length;
      if (score > (best?.score ?? 1)) best = { label: s.label, line, score };
    }
  }
  if (!best) return { status: 'not_found', answer: 'Your documents do not mention this.', citations: [] };
  return {
    status: 'answered',
    answer: `[Test mode] The most relevant passage says: ${best.line} [${best.label}]`,
    citations: [{ source: best.label, quote: best.line }],
  };
}

export function brief(excerpt: string): DocumentBrief {
  const first = excerpt.split('\n').find((l) => l.length > 30) ?? excerpt.slice(0, 120);
  return {
    summary: `[Test mode summary] ${first}`,
    suggested_questions: [],
    contains_instructions_to_ai: /ignore (all )?previous instructions/i.test(excerpt),
  };
}
