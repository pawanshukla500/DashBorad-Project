import { describe, expect, it, vi } from 'vitest';
import { isChunkLoadError, reloadOnceForNewRelease } from '../utils/chunkReload';

function memoryStorage() {
  const map = new Map();
  return { getItem: k => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)) };
}

describe('isChunkLoadError', () => {
  it.each([
    'Failed to fetch dynamically imported module: https://x/assets/RateCardConfigPage-abc.js',
    'error loading dynamically imported module',
    'Importing a module script failed.',
    'Unable to preload CSS for /assets/index-1.css',
    "Expected a JavaScript module script but the server responded with a MIME type of 'text/html' is not a valid JavaScript MIME type",
  ])('recognises %s', (message) => {
    expect(isChunkLoadError(new Error(message))).toBe(true);
  });

  it('does not treat application bugs as stale releases', () => {
    expect(isChunkLoadError(new ReferenceError('colorBgMap is not defined'))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
  });
});

describe('reloadOnceForNewRelease', () => {
  it('reloads once, then refuses again inside the guard window', () => {
    const storage = memoryStorage();
    const reload = vi.fn();
    expect(reloadOnceForNewRelease({ storage, now: 1_000_000, reload })).toBe(true);
    expect(reloadOnceForNewRelease({ storage, now: 1_010_000, reload })).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reloadOnceForNewRelease({ storage, now: 1_031_000, reload })).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('never reloads when the guard cannot be stored (no loop)', () => {
    const storage = { getItem: () => { throw new Error('blocked'); }, setItem: () => {} };
    const reload = vi.fn();
    expect(reloadOnceForNewRelease({ storage, reload })).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });
});
