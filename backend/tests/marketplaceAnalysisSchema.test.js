import { afterEach, describe, expect, it } from 'vitest';
import {
  ensureMarketplaceAnalysisSchema,
  ensureMarketplaceAnalysisSearchIndex,
  finishMarketplaceAnalysisSchema,
  scheduleBackgroundIndexBuilds,
} from '../db/initDb.js';
import { featureUnavailable, setFeatureReadiness } from '../services/featureReadiness.js';
import {
  MP_ANALYSIS_FEATURE,
  MP_ANALYSIS_TRGM_VERSION,
  canSearchRows,
  listReports,
  reportsForOverview,
  saveReport,
} from '../services/marketplaceAnalysisStore.js';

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

  it('keeps retrying past the fast phase at the slow interval until the migration applies', async () => {
    const pool = flakyPool(5);
    await ensureMarketplaceAnalysisSchema(pool);
    expect(await finishMarketplaceAnalysisSchema(pool, { retryMs: 1, fastRetries: 2, slowRetryMs: 1 })).toBe(true);
    expect(pool.attempts()).toBe(6);
    expect(featureUnavailable(MP_ANALYSIS_FEATURE)).toBeNull();
  });

  it('stops retrying after an explicit maxRetries and stays unavailable', async () => {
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

// A database where every other schema step is already recorded, the
// Marketplace Analysis tables exist, and the row-search index is in `index`
// state ('missing' | 'invalid' | 'valid'). Records the SQL it receives.
function indexPool({ trgm = true, index = 'missing', recorded = [] } = {}) {
  const applied = new Set(recorded);
  const statements = [];
  let state = index;
  const run = async (sql, params = []) => {
    statements.push(sql);
    if (/pg_try_advisory_lock/.test(sql)) return { rowCount: 1, rows: [{ locked: true }] };
    if (/FROM schema_version/.test(sql)) {
      // Only the Marketplace Analysis trigram step decides on its own record.
      const done = params[0] === MP_ANALYSIS_TRGM_VERSION ? applied.has(params[0]) : true;
      return { rowCount: done ? 1 : 0, rows: [] };
    }
    if (/INSERT INTO schema_version/.test(sql)) { applied.add(params[0]); return { rowCount: 1, rows: [] }; }
    if (/FROM pg_extension WHERE extname = 'pg_trgm'/.test(sql)) return { rowCount: trgm ? 1 : 0, rows: [] };
    if (/to_regclass\('mp_analysis_report_rows'\)/.test(sql)) return { rowCount: 1, rows: [{ present: true }] };
    if (/JOIN pg_index/.test(sql) && params[0] === 'ix_mp_analysis_rows_search_trgm') {
      return state === 'missing' ? { rowCount: 0, rows: [] } : { rowCount: 1, rows: [{ valid: state === 'valid' }] };
    }
    if (/DROP INDEX CONCURRENTLY IF EXISTS ix_mp_analysis_rows_search_trgm/.test(sql)) state = 'missing';
    if (/CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_mp_analysis_rows_search_trgm/.test(sql)) state = 'valid';
    return { rowCount: 0, rows: [] };
  };
  return {
    statements,
    applied,
    query: run,
    connect: async () => ({ query: run, release: () => {} }),
  };
}

describe('Marketplace Analysis row-search trigram index', () => {
  it('is built by the background index build when pg_trgm arrived after the table migration', async () => {
    // 2026.12.mp-analysis-1 is recorded (it ran before pg_trgm existed) and
    // the index is missing; the background build has just created pg_trgm.
    const pool = indexPool({ index: 'missing' });
    await scheduleBackgroundIndexBuilds(pool);
    expect(pool.statements.some(sql => /CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_mp_analysis_rows_search_trgm\s+ON mp_analysis_report_rows USING gin \(search_text gin_trgm_ops\)/.test(sql))).toBe(true);
    expect(pool.applied.has(MP_ANALYSIS_TRGM_VERSION)).toBe(true);
  });

  it('stays pending (no version recorded) while pg_trgm is unavailable', async () => {
    const pool = indexPool({ trgm: false });
    expect(await ensureMarketplaceAnalysisSearchIndex(pool)).toBe(false);
    expect(pool.statements.some(sql => /CREATE INDEX/.test(sql))).toBe(false);
    expect(pool.applied.has(MP_ANALYSIS_TRGM_VERSION)).toBe(false);
  });

  it('drops and rebuilds an INVALID index left by an interrupted build', async () => {
    const pool = indexPool({ index: 'invalid' });
    expect(await ensureMarketplaceAnalysisSearchIndex(pool)).toBe(true);
    const drop = pool.statements.findIndex(sql => /DROP INDEX CONCURRENTLY/.test(sql));
    const create = pool.statements.findIndex(sql => /CREATE INDEX CONCURRENTLY/.test(sql));
    expect(drop).toBeGreaterThan(-1);
    expect(create).toBeGreaterThan(drop);
  });

  it('records an index the table migration already created without rebuilding it', async () => {
    const pool = indexPool({ index: 'valid' });
    expect(await ensureMarketplaceAnalysisSearchIndex(pool)).toBe(true);
    expect(pool.statements.some(sql => /CREATE INDEX|DROP INDEX/.test(sql))).toBe(false);
    expect(pool.applied.has(MP_ANALYSIS_TRGM_VERSION)).toBe(true);

    // Once recorded, later starts only re-check it (catalog reads, no DDL).
    pool.statements.length = 0;
    expect(await ensureMarketplaceAnalysisSearchIndex(pool)).toBe(true);
    expect(pool.statements.some(sql => /CREATE INDEX|DROP INDEX|INSERT INTO schema_version/.test(sql))).toBe(false);
  });

  it('rebuilds the index on a later start when it was dropped after being recorded', async () => {
    const pool = indexPool({ index: 'missing', recorded: [MP_ANALYSIS_TRGM_VERSION] });
    expect(await ensureMarketplaceAnalysisSearchIndex(pool)).toBe(true);
    expect(pool.statements.some(sql => /CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_mp_analysis_rows_search_trgm/.test(sql))).toBe(true);
  });
});

function sqlPool(handler = () => ({ rowCount: 0, rows: [] })) {
  const calls = [];
  return {
    calls,
    query: async (sql, params) => { calls.push({ sql, params }); return handler(sql, params); },
  };
}

describe('Marketplace Analysis store (stub pool)', () => {
  it('answers a concurrent re-import of the same file as a duplicate, not a unique-violation error', async () => {
    // Another import of this file commits while ours waits on the unique
    // index: a plain INSERT then fails with 23505; ON CONFLICT DO NOTHING
    // returns no row and the committed report's id is looked up.
    let otherCommitted = false;
    const statements = [];
    const client = {
      release: () => {},
      query: async (sql) => {
        statements.push(sql);
        if (/^\s*SELECT id FROM mp_analysis_reports/.test(sql)) {
          return otherCommitted ? { rowCount: 1, rows: [{ id: '42' }] } : { rowCount: 0, rows: [] };
        }
        if (/INSERT INTO mp_analysis_reports\b/.test(sql)) {
          otherCommitted = true;
          if (/ON CONFLICT/.test(sql)) return { rowCount: 0, rows: [] };
          throw Object.assign(new Error('duplicate key value violates unique constraint "uq_mp_analysis_file"'), { code: '23505' });
        }
        return { rowCount: 0, rows: [] };
      },
    };
    const saved = await saveReport({ connect: async () => client }, {
      marketplace: 'flipkart', sellerAccount: 'default', reportType: 'sales', title: 'March', sourceFilename: 'm.csv',
      fileSha256: 'a'.repeat(64), headers: ['SKU'], mapping: {}, summary: {}, insights: [], actionPlan: {},
      rows: [{ rowNo: 1, data: { SKU: 'A' }, searchText: 'a' }],
    });
    expect(saved).toEqual({ id: 42, duplicateOf: 42 });
    expect(statements).toContain('ROLLBACK');
    expect(statements.some(sql => /INSERT INTO mp_analysis_report_rows/.test(sql))).toBe(false);
  });

  it.each([
    ['xl', false], ['42', false], ['a-1', false], ['  ', false],
    ['kurta', true], ['OI-6999', true], ['xl-kurta', true],
  ])('searches stored rows for %j: %s', async (q, rowSearch) => {
    expect(canSearchRows(q)).toBe(rowSearch);
    const pool = sqlPool(sql => (/COUNT\(\*\)/.test(sql) ? { rows: [{ total: 0 }] } : { rows: [] }));
    const result = await listReports(pool, { q });
    expect(result.rowSearch).toBe(rowSearch);
    // Both the page and the count query: a short term never touches the
    // stored rows, so it cannot fall back to scanning all of them.
    expect(pool.calls).toHaveLength(2);
    for (const { sql, params } of pool.calls) {
      expect(sql.includes('mp_analysis_report_rows')).toBe(rowSearch);
      expect(sql).toMatch(/LOWER\(r\.title\) LIKE \$1/);
      expect(params[0]).toBe(`%${q.toLowerCase()}%`);
    }
  });

  it('reads the latest report of each marketplace, account and type with no row cap', async () => {
    const pool = sqlPool(() => ({ rows: [{ id: '3', marketplace: 'ajio', seller_account: 'ej', report_type: 'sales' }] }));
    const rows = await reportsForOverview(pool, { marketplace: 'ajio' });
    expect(rows).toEqual([{ id: 3, marketplace: 'ajio', seller_account: 'ej', report_type: 'sales' }]);
    const [{ sql, params }] = pool.calls;
    expect(sql).toMatch(/SELECT DISTINCT ON \(marketplace, seller_account, report_type\)\s+id, marketplace, seller_account, report_type,/);
    expect(sql).toMatch(/ORDER BY marketplace, seller_account, report_type, uploaded_at DESC, id DESC\s*$/);
    expect(sql).not.toMatch(/LIMIT/);
    expect(params).toEqual(['ajio']);
  });
});
