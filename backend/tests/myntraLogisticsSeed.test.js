import { describe, expect, it } from 'vitest';
import { seedMyntraLogisticsToDb } from '../services/rateCard.js';

// The seed writer is the only production write path into
// rc_myntra_logistics_fee: verified normalizer output goes in inside one
// transaction, or nothing is written. Portal values still require a
// signed-in capture; these fixtures only exercise the writer's contract.
const META = {
  sellerAccount: 'myntra_vb', verifiedSellerId: '10708',
  effectiveFrom: '2026-04-13', effectiveTo: null,
  sourceTitle: 'Logistics & Other Charges Rate Card', sourcePage: 1, sourceChecksum: 'seed-sample',
};
const INPUT = {
  ...META,
  reverse: [{ level: 'Level 1', L: 106, Z: 127, N: 'Not listed' }],
  pickPack: [{ level: 'Level 1', amount: 17 }],
};

function fakePool({ failInsert = false } = {}) {
  const calls = [];
  let connects = 0;
  const client = {
    async query(sql, params) {
      const text = String(sql).trim();
      calls.push({ sql: text.slice(0, 32), params });
      if (failInsert && /^INSERT/i.test(text)) {
        const error = new Error('Overlapping Myntra logistics period for myntra_vb/reverse/Level 1/L');
        error.code = '23505';
        throw error;
      }
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };
  return {
    calls,
    pool: { connect: async () => { connects += 1; return client; } },
    connects: () => connects,
    statements: () => calls.map(c => c.sql),
  };
}

describe('seedMyntraLogisticsToDb', () => {
  it('writes normalized rows in one transaction and reports skipped cells', async () => {
    const { pool, statements } = fakePool();
    const result = await seedMyntraLogisticsToDb(INPUT, pool);
    expect(result).toMatchObject({ sellerAccount: 'myntra_vb', inserted: 3, effectiveFrom: '2026-04-13' });
    expect(result.skipped).toEqual([expect.objectContaining({ feeFamily: 'reverse', zone: 'N', reason: 'not_listed' })]);
    const sqls = statements();
    expect(sqls[0]).toBe('BEGIN');
    expect(sqls.some(s => s.includes('pg_advisory_xact_lock'))).toBe(true);
    expect(sqls.filter(s => s.startsWith('INSERT')).length).toBeGreaterThan(0);
    expect(sqls.at(-1)).toBe('COMMIT');
    expect(sqls).not.toContain('ROLLBACK');
  });

  it('rejects a seller-ID mismatch before touching the pool', async () => {
    const { pool, connects } = fakePool();
    await expect(seedMyntraLogisticsToDb({ ...INPUT, verifiedSellerId: '45833' }, pool))
      .rejects.toMatchObject({ status: 400, message: expect.stringMatching(/Seller ID mismatch.*10708/) });
    expect(connects()).toBe(0);
  });

  it('requires verifiedSellerId instead of trusting the account name alone', async () => {
    const { pool, connects } = fakePool();
    const { verifiedSellerId, ...withoutId } = INPUT;
    await expect(seedMyntraLogisticsToDb(withoutId, pool))
      .rejects.toMatchObject({ status: 400, message: expect.stringMatching(/verifiedSellerId is required/) });
    expect(connects()).toBe(0);
  });

  it('refuses to write when every cell is unlisted', async () => {
    const { pool, connects } = fakePool();
    const empty = { ...META, reverse: [{ level: 'Level 1', L: 'Not listed', Z: 'Not listed', N: 'Not listed' }], pickPack: [{ level: 'Level 1', amount: 'Not listed' }] };
    await expect(seedMyntraLogisticsToDb(empty, pool)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/no priced rows/) });
    expect(connects()).toBe(0);
  });

  it('rolls back and answers 409 when the period overlaps existing rows', async () => {
    const { pool, statements } = fakePool({ failInsert: true });
    await expect(seedMyntraLogisticsToDb(INPUT, pool))
      .rejects.toMatchObject({ status: 409, message: expect.stringMatching(/Overlapping Myntra logistics period/) });
    const sqls = statements();
    expect(sqls).toContain('ROLLBACK');
    expect(sqls).not.toContain('COMMIT');
  });
});
