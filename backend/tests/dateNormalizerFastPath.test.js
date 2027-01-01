import { describe, expect, it } from 'vitest';
import { normalizeSqlDate } from '../utils/dateNormalizer.js';

// Stored ISO days skip the calendar parse (the fee audit reads them millions of times); everything else,
// and any call with a source format hint, must still go through the full parse.
describe('normalizeSqlDate ISO fast path', () => {
  it('returns a stored ISO day unchanged', () => {
    expect(normalizeSqlDate('2026-08-28')).toBe('2026-08-28');
    expect(normalizeSqlDate('2026-08-28', { format: 'ISO' })).toBe('2026-08-28');
  });

  it('still validates the days a month may not have', () => {
    expect(normalizeSqlDate('2026-02-31')).toBeNull();
    expect(normalizeSqlDate('2026-08-31')).toBe('2026-08-31');
    // Days 29 to 31 take the fast path only in the months that always have them.
    expect(['2026-04-30', '2026-04-31', '2026-02-29', '2028-02-29', '2026-02-30'].map(day => normalizeSqlDate(day)))
      .toEqual(['2026-04-30', null, null, '2028-02-29', null]);
  });

  it('does not take the fast path for a different source format', () => {
    expect(normalizeSqlDate('2026-08-28', { format: 'DMY' })).not.toBe('2026-08-28');
  });
});
