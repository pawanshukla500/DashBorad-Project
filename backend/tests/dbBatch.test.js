import { describe, expect, it, vi } from 'vitest';
import {
  forEachDbBatch,
  QUERY_PARAMETER_BUDGET,
  safeBatchSize,
  UPLOAD_BATCH_PAUSE_MS,
  UPLOAD_BATCH_SIZE,
} from '../utils/dbBatch.js';

describe('database upload batching', () => {
  it('targets 10,000 rows for narrow writes', () => {
    expect(UPLOAD_BATCH_SIZE).toBe(10000);
    expect(UPLOAD_BATCH_PAUSE_MS).toBe(1000);
    expect(safeBatchSize(1)).toBe(10000);
    expect(safeBatchSize(4)).toBe(10000);
  });

  it('automatically reduces wide writes below the parameter budget', () => {
    expect(safeBatchSize(20)).toBe(3000);
    expect(safeBatchSize(41)).toBe(Math.floor(QUERY_PARAMETER_BUDGET / 41));
  });

  it('processes every row once in ordered chunks', async () => {
    const rows = Array.from({ length: 10001 }, (_, index) => index);
    const sizes = [];
    const handler = vi.fn(async batch => sizes.push(batch.length));

    await forEachDbBatch(rows, 1, handler, { pauseMs: 0 });

    expect(sizes).toEqual([10000, 1]);
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it('pauses before the next batch when asked', async () => {
    const rows = [1, 2, 3];
    const started = Date.now();
    await forEachDbBatch(rows, 1, async () => {}, { preferredSize: 1, pauseMs: 20 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(35);
  });

  it('does not pause when the caller opted out of yielding between batches', async () => {
    const started = Date.now();
    await forEachDbBatch([1, 2, 3], 1, async () => {}, { preferredSize: 1, pauseMs: 50, yieldBetween: false });
    expect(Date.now() - started).toBeLessThan(40);
  });
});
