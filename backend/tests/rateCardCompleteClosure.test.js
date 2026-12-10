import { describe, expect, it, vi } from 'vitest';
import { planRateCardChanges } from '../services/rateCardObservationPlan.js';

const card = {
  marketplace: 'flipkart', seller_account: 'default', source: 'seller_portal', category: 'kurta',
  commissions: [{ brand_name: 'Youthnic', price_min: 0, price_max: 10000000, rate: 0 }]
};
const active = (id, over = {}) => ({
  id, marketplace: 'flipkart', seller_account: 'default', category: 'kurta', brand_name: 'Youthnic',
  price_min: 0, price_max: 10000000, rate: 0, start_date: '2026-10-26', end_date: null, ...over
});
const rows = [
  active(1),
  active(2, { brand_name: 'Gone', rate: 0.05 }),
  active(3, { category: 'shopsy_kurta', brand_name: null, price_max: 999999 })
];
const client = { query: vi.fn(async (sql, params) => {
  const table = sql.match(/FROM (rc_\w+)/)[1];
  if (table !== 'rc_commission' || /start_date > \$3/.test(sql)) return { rows: [] };
  return { rows: rows.filter(row => row.marketplace === params[0]) };
}) };
const plan = (options = {}) => planRateCardChanges(client, [card], {
  marketplace: 'flipkart', sellerAccount: 'default', effectiveDate: '2026-12-09', ...options
});

describe('a complete run closes the active rows it no longer carries', () => {
  it('a partial run touches only the categories and brands it carries', async () => {
    const result = await plan();
    expect(result.diffs.filter(diff => diff.changeType === 'REMOVED')).toEqual([]);
  });

  it('a complete run closes every active row it does not carry, and changes nothing it carries', async () => {
    const result = await plan({ complete: true });
    const removed = result.diffs.filter(diff => diff.changeType === 'REMOVED').map(diff => diff.oldRow.id).sort();
    expect(removed).toEqual([2, 3]);
    expect(result.diffs.filter(diff => diff.changeType !== 'REMOVED')).toEqual([]);
  });
});
