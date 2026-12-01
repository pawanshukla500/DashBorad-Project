import { afterEach, describe, expect, it } from 'vitest';
import { ensureMarketplaceAnalysisSchema, finishMarketplaceAnalysisSchema } from '../db/initDb.js';
import { featureUnavailable, setFeatureReadiness } from '../services/featureReadiness.js';
import { MP_ANALYSIS_FEATURE } from '../services/marketplaceAnalysisStore.js';

// A pool whose migration transaction fails `failures` times (e.g. a lock
// timeout on the shared server), then succeeds. Never touches a database.
function flakyPool(failures) {
  const applied = new Set();
  let attempts = 0;
  return {
    attempts: () => attempts,
    query: async (sql, params) => {
      if (/FROM schema_version/.test(sql)) return { rowCount: applied.has(params[0]) ? 1 : 0, rows: [] };
      return { rowCount: 0, rows: [] };
    },
    connect: async () => {
      attempts += 1;
      const failing = attempts <= failures;
      return {
        query: async (sql, params) => {
          if (failing && /CREATE TABLE IF NOT EXISTS mp_analysis_reports/.test(sql)) {
            throw new Error('canceling statement due to lock timeout');
          }
          if (/INSERT INTO schema_version/.test(sql)) applied.add(params[0]);
          return { rowCount: 0, rows: [] };
        },
        release: () => {},
      };
    },
  };
}

afterEach(() => setFeatureReadiness(MP_ANALYSIS_FEATURE, true));

describe('Marketplace Analysis schema readiness', () => {
  it('marks the feature unavailable when the migration fails, and ready once a retry applies it', async () => {
    const pool = flakyPool(1);
    expect(await ensureMarketplaceAnalysisSchema(pool)).toBe(false);
    expect(featureUnavailable(MP_ANALYSIS_FEATURE)).toMatch(/being set up/);

    expect(await finishMarketplaceAnalysisSchema(pool, { retryMs: 1, maxRetries: 3 })).toBe(true);
    expect(featureUnavailable(MP_ANALYSIS_FEATURE)).toBeNull();
    expect(pool.attempts()).toBe(2);
  });

  it('stops retrying after maxRetries and stays unavailable', async () => {
    const pool = flakyPool(10);
    await ensureMarketplaceAnalysisSchema(pool);
    expect(await finishMarketplaceAnalysisSchema(pool, { retryMs: 1, maxRetries: 2 })).toBe(false);
    expect(pool.attempts()).toBe(3);
    expect(featureUnavailable(MP_ANALYSIS_FEATURE)).not.toBeNull();
  });

  it('does nothing extra when the schema is already ready', async () => {
    const pool = flakyPool(0);
    expect(await ensureMarketplaceAnalysisSchema(pool)).toBe(true);
    expect(await finishMarketplaceAnalysisSchema(pool, { retryMs: 1 })).toBe(true);
    expect(pool.attempts()).toBe(1);
  });
});
