import { describe, expect, it } from 'vitest';
import { RATE_TABLES, rateRowIdentity } from '../services/rateCardObservationPlan.js';

const commission = RATE_TABLES.find(table => table.table === 'rc_commission');
const band = price_max => ({ category: 'kurta', brand_name: 'Youthnic', price_min: 0, price_max });

describe('open-ended ceiling is one band', () => {
  it('gives 999999 and 10000000 the same identity, so an unchanged rate is not rewritten', () => {
    expect(rateRowIdentity(commission, band(999999))).toBe(rateRowIdentity(commission, band(10000000)));
  });

  it('keeps a real ceiling distinct from the open-ended one', () => {
    expect(rateRowIdentity(commission, band(300))).not.toBe(rateRowIdentity(commission, band(10000000)));
  });
});
