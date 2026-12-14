import { describe, expect, it } from 'vitest';
import { planRateCardChanges } from '../services/rateCardObservationPlan.js';

// A retroactive publish (effective 1 Nov, applied 10 Dec) must cap its inserted rows
// the day before a later period whose slab overlaps, even when that later slab is
// keyed differently. Before this, the 1 Nov 501-800 bands stayed open beside the
// 9 Dec 0-10000000 slabs in production.
const clientWith = futureRows => ({
  query: async sql => ({
    rows: sql.includes('start_date >') ? futureRows : [],
  }),
});
const observation = {
  marketplace: 'flipkart', category: 'kurta', brand: 'Sangria',
  commissions: [{ price_min: 501, price_max: 800, rate: 0.02 }],
};
const futureRow = over => ({
  category: 'kurta', brand_name: 'Sangria', price_min: 0, price_max: 10000000,
  rate: 0, start_date: '2026-12-09', end_date: null, marketplace: 'flipkart', ...over,
});

describe('retroactive publish period caps', () => {
  it('caps an added slab before an overlapping later slab with a different identity', async () => {
    const plan = await planRateCardChanges(clientWith([futureRow()]), [observation],
      { marketplace: 'flipkart', sellerAccount: 'default', effectiveDate: '2026-11-01' });
    expect(plan.diffs).toHaveLength(1);
    expect(plan.diffs[0].changeType).toBe('ADDED');
    expect(plan.diffs[0].nextPeriodStart).toBe('2026-12-09');
  });

  it('does not cap before a later slab of another brand or a disjoint price range', async () => {
    const plan = await planRateCardChanges(clientWith([
      futureRow({ brand_name: 'Youthnic' }),
      futureRow({ price_min: 5000, price_max: 9000, rate: 0.1 }),
    ]), [observation], { marketplace: 'flipkart', sellerAccount: 'default', effectiveDate: '2026-11-01' });
    expect(plan.diffs[0].nextPeriodStart).toBeNull();
  });
});
