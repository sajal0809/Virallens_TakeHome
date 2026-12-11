import { describe, expect, it } from 'vitest';
import { embeddingBatches } from '../src/ingest.js';
import { EMBED_BATCH, EMBED_BATCH_CHARS } from '../src/llm.js';

describe('embeddingBatches', () => {
  it('keeps each request under the per-request character budget', () => {
    // 450 sections of ~1,200 characters: the 300-page data book that never got past its first batch.
    const items = Array.from({ length: 450 }, () => 1_200);
    const batches = embeddingBatches(items, (n) => n);
    expect(batches.flat()).toHaveLength(450);
    for (const b of batches) {
      expect(b.length).toBeLessThanOrEqual(EMBED_BATCH);
      expect(b.reduce((s, n) => s + n, 0)).toBeLessThanOrEqual(EMBED_BATCH_CHARS);
    }
  });

  it('still sends an oversized item on its own', () => {
    expect(embeddingBatches([10, 100_000, 10], (n) => n)).toEqual([[10], [100_000], [10]]);
  });
});
