import { describe, expect, it } from 'vitest';
import { seedMyntraLogisticsFromText } from '../services/rateCard.js';

// Seed-from-text is the Rate Cards UI path: pasted portal-card text is
// parsed section-wise, partial extractions are refused, and a dry run
// previews normalized rows without ever connecting to the database.
const META = {
  sellerAccount: 'myntra_vb', verifiedSellerId: '10708',
  effectiveFrom: '2026-04-13', effectiveTo: null,
  sourceTitle: 'Logistics & Other Charges Rate Card', sourcePage: null, sourceChecksum: 'ui-sample',
};
const CLEAN_TEXT = [
  'Reverse Logistics',
  'Level 1 106 127 182 10',
  'Level 91 Not listed 168 233',
  'Pick & Pack',
  'Level 1 17',
].join('\n');

function fakePool() {
  const calls = [];
  let connects = 0;
  const client = {
    async query(sql, params) {
      calls.push({ sql: String(sql).trim(), params });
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

describe('seedMyntraLogisticsFromText', () => {
  it('dry-run previews rows and skips without connecting', async () => {
    const { pool, connects } = fakePool();
    const result = await seedMyntraLogisticsFromText(CLEAN_TEXT, { ...META, dryRun: true }, pool);
    expect(result).toMatchObject({ dryRun: true, sellerAccount: 'myntra_vb', rows: 6 });
    expect(result.skipped).toEqual([expect.objectContaining({ feeFamily: 'reverse', levelLabel: 'Level 91', zone: 'L', reason: 'not_listed' })]);
    expect(result.sample).toHaveLength(5);
    expect(connects()).toBe(0);
  });

  it('refuses a partial extraction before any database access', async () => {
    const { pool, connects } = fakePool();
    const broken = ['Reverse Logistics', 'Level 1 106 127 182', 'Level broken row'].join('\n');
    await expect(seedMyntraLogisticsFromText(broken, META, pool))
      .rejects.toMatchObject({ status: 400, message: expect.stringMatching(/could not be parsed/) });
    expect(connects()).toBe(0);
  });

  it('refuses text with no logistics tables', async () => {
    const { pool, connects } = fakePool();
    await expect(seedMyntraLogisticsFromText('Some unrelated heading\n42', META, pool))
      .rejects.toMatchObject({ status: 400, message: expect.stringMatching(/No logistics tables/) });
    expect(connects()).toBe(0);
  });

  it('seeds live through the verified writer transaction', async () => {
    const { pool, statements } = fakePool();
    const result = await seedMyntraLogisticsFromText(CLEAN_TEXT, META, pool);
    expect(result).toMatchObject({ sellerAccount: 'myntra_vb', inserted: 6 });
    expect(statements()[0]).toBe('BEGIN');
    expect(statements().at(-1)).toBe('COMMIT');
  });
});
