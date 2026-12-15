import { describe, expect, it, vi } from 'vitest';

// loadFromDb reads rc_* through getPool(); one failing query used to fail
// the whole card silently (null), so the order drawer died with "The
// flipkart rate card could not be loaded" and no server-side reason. The
// loader must log the underlying error, and every column it selects must
// be ensured on already-current databases (the full startup pass that
// carries the ALTERs is skipped there).
const hoisted = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../db/index.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getPool: () => ({ query: hoisted.query }),
}));

const { ensureRateCardLoaderColumns } = await import('../db/initDb.js');
const { loadFromDb } = await import('../services/rateCard.js');

const ALL_RC_TABLES = ['rc_commission', 'rc_fixed_fee', 'rc_collection_fee', 'rc_pick_pack', 'rc_reverse_shipping', 'rc_franchise_fee'];

function recordingPool(versionExists, presentTables = ALL_RC_TABLES) {
  const statements = [];
  return {
    statements,
    async query(text, params) {
      statements.push({ text, params });
      if (/FROM schema_version/.test(text)) return { rowCount: versionExists ? 1 : 0, rows: [] };
      if (/FROM information_schema\.tables/.test(text)) {
        return { rowCount: presentTables.length, rows: presentTables.map(table_name => ({ table_name })) };
      }
      return { rowCount: 0, rows: [] };
    },
  };
}

describe('ensureRateCardLoaderColumns', () => {
  it('adds every column the loader selects, on every rc table', async () => {
    const pool = recordingPool(false);
    await ensureRateCardLoaderColumns(pool);
    const sql = pool.statements.map(s => s.text).join('\n');
    for (const table of ['rc_commission', 'rc_fixed_fee', 'rc_collection_fee', 'rc_pick_pack', 'rc_reverse_shipping', 'rc_franchise_fee']) {
      expect(sql).toContain(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS marketplace`);
      expect(sql).toContain(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS seller_account`);
    }
    expect(sql).toContain('ALTER TABLE rc_fixed_fee ADD COLUMN IF NOT EXISTS fulfilment_type');
    expect(sql).toContain('ALTER TABLE rc_collection_fee ADD COLUMN IF NOT EXISTS fulfilment_type');
    expect(sql).toContain('ALTER TABLE rc_collection_fee ADD COLUMN IF NOT EXISTS prepaid_type');
    expect(sql).toContain('ALTER TABLE rc_pick_pack ADD COLUMN IF NOT EXISTS fulfilment_type');
    expect(sql).toContain('ALTER TABLE rc_commission ADD COLUMN IF NOT EXISTS brand_name');
    expect(sql).toContain('ALTER TABLE rc_franchise_fee ADD COLUMN IF NOT EXISTS brand_name');
    expect(sql).toContain('table_schema = current_schema()');
    expect(sql).toContain('INSERT INTO schema_version');
  });

  it('skips ALTERs for a legitimately absent table instead of aborting (CodeAnt)', async () => {
    const pool = recordingPool(false, ALL_RC_TABLES.filter(t => t !== 'rc_franchise_fee'));
    await ensureRateCardLoaderColumns(pool);
    const sql = pool.statements.map(s => s.text).join('\n');
    expect(sql).not.toContain('ALTER TABLE rc_franchise_fee');
    expect(sql).toContain('ALTER TABLE rc_commission ADD COLUMN IF NOT EXISTS marketplace');
    expect(sql).toContain('INSERT INTO schema_version');
  });

  it('is a no-op once its version is recorded', async () => {
    const pool = recordingPool(true);
    await ensureRateCardLoaderColumns(pool);
    expect(pool.statements.map(s => s.text).filter(t => t.includes('ALTER TABLE'))).toEqual([]);
  });
});

describe('loadFromDb failure logging', () => {
  it('logs the underlying error instead of failing silently', async () => {
    hoisted.query.mockImplementation(async (sql) => {
      if (/rc_collection_fee/.test(sql)) {
        const e = new Error('column "fulfilment_type" does not exist');
        e.code = '42703';
        throw e;
      }
      return { rows: [] };
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const card = await loadFromDb('flipkart', 'default');
    expect(card).toBeNull();
    expect(errSpy.mock.calls.flat().join(' ')).toContain('flipkart');
    expect(errSpy.mock.calls.flat().join(' ')).toContain('fulfilment_type');
    errSpy.mockRestore();
  });
});
