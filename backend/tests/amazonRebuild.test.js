import { describe, it, expect, vi } from 'vitest';
import { rebuildAmazonFrom, assertFreshBackup, RebuildRefused, DELETE_SQL, SCOPE_SQL, REPAIR_SQL, BACKUP_MAX_AGE_MS } from '../services/amazonSpApi/rebuild.js';

function fakePool({ lockOk = true, failOn } = {}) {
  const log = [];
  const client = {
    query: vi.fn(async (sql, params) => {
      log.push(String(sql).trim().split(/\s+/).slice(0, 4).join(' '));
      if (/pg_try_advisory_lock/.test(sql)) return { rows: [{ ok: lockOk }] };
      if (failOn && sql.includes(failOn)) throw new Error('boom');
      if (/COUNT\(\*\)/.test(sql)) return { rows: [{ n: 3 }] };
      return { rows: [], rowCount: 2 };
    }),
    release: vi.fn(),
  };
  return { pool: { connect: async () => client }, client, log };
}

describe('Amazon scoped rebuild', () => {
  it('only ever touches amazon rows from the cut-off', () => {
    for (const sql of SCOPE_SQL) expect(sql).toMatch(/marketplace = 'amazon'/);
    for (const [table, sql] of DELETE_SQL) {
      expect(sql, table).not.toMatch(/\bTRUNCATE\b/i);
      expect(sql, table).toMatch(/_amz_del_(orders|returns)/); // never an unscoped delete
    }
    expect(DELETE_SQL.map(([t]) => t)).not.toContain('amazon_settlements');
    expect(DELETE_SQL.map(([t]) => t)).not.toContain('amazon_settlement_lines');
    expect(REPAIR_SQL).toMatch(/order_date < \$1::date/);
  });

  it('dry run counts and rolls back without deleting', async () => {
    const { pool, log } = fakePool();
    const r = await rebuildAmazonFrom(pool, { since: '2026-04-01' });
    expect(r.wouldDelete.orders).toBe(3);
    expect(log).toContain('ROLLBACK');
    expect(log.some(l => l.startsWith('DELETE'))).toBe(false);
    expect(log).not.toContain('COMMIT');
  });

  it('refuses to apply without a fresh backup, before touching the database', async () => {
    const { pool, client } = fakePool();
    await expect(rebuildAmazonFrom(pool, { since: '2026-04-01', apply: true })).rejects.toThrow(RebuildRefused);
    expect(client.query).not.toHaveBeenCalled();
  });

  it('applies in one transaction, refreshes totals once, and unlocks', async () => {
    const { pool, client, log } = fakePool();
    const refresh = vi.fn(); const invalidate = vi.fn();
    const r = await rebuildAmazonFrom(pool, { since: '2026-04-01', apply: true, backupFile: 'x', backupCheck: () => ({ bytes: 1 }), refresh, invalidate });
    expect(r.deleted.orders).toBe(2);
    expect(log.filter(l => l === 'BEGIN')).toHaveLength(1);
    expect(log).toContain('COMMIT');
    expect(log.indexOf('COMMIT')).toBeGreaterThan(log.findIndex(l => l.startsWith('DELETE')));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(log.some(l => l.includes('pg_advisory_unlock'))).toBe(true);
    expect(client.release).toHaveBeenCalled();
  });

  it('rolls everything back when any delete fails', async () => {
    const { pool, log } = fakePool({ failOn: 'DELETE FROM orders' });
    const refresh = vi.fn();
    await expect(rebuildAmazonFrom(pool, { since: '2026-04-01', apply: true, backupCheck: () => ({}), refresh })).rejects.toThrow('boom');
    expect(log).toContain('ROLLBACK');
    expect(log).not.toContain('COMMIT');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('will not run while a sync holds the lock, and rejects a bad date', async () => {
    await expect(rebuildAmazonFrom(fakePool({ lockOk: false }).pool, { since: '2026-04-01' })).rejects.toThrow(/sync is running/);
    await expect(rebuildAmazonFrom(fakePool().pool, { since: 'April' })).rejects.toThrow(/YYYY-MM-DD/);
  });

  it('backup check: missing, empty and stale files are refused', () => {
    const now = 1_000_000_000_000;
    const st = (o) => () => ({ isFile: () => true, size: 10, mtimeMs: now, ...o });
    expect(assertFreshBackup('b', { now, stat: st({}) }).bytes).toBe(10);
    expect(() => assertFreshBackup('b', { now, stat: st({ size: 0 }) })).toThrow(/empty/);
    expect(() => assertFreshBackup('b', { now, stat: st({ mtimeMs: now - BACKUP_MAX_AGE_MS - 1 }) })).toThrow(/older/);
    expect(() => assertFreshBackup('b', { now, stat: () => { throw new Error('ENOENT'); } })).toThrow(/not found/);
    expect(() => assertFreshBackup('', { now })).toThrow(/required/);
  });
});
