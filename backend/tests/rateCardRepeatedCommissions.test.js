import { describe, it, expect } from 'vitest';
import { validateRateObservations } from '../services/rateCardObservationPlan.js';

const card = (category, commissions, fixedFees = []) => ({
  marketplace: 'flipkart', seller_account: 'default', vertical: category, category, brand: 'Youthnic',
  effectiveDate: '2026-12-09', fulfilment_type: 'NON_FBF', commissions, fixedFees,
});
const defaultCommission = rate => ({ brand_name: '', price_min: 0, price_max: 10000000, rate });
const options = { marketplace: 'flipkart', sellerAccount: 'default' };

describe('rows the portal repeats within one scrape', () => {
  it('accepts the same default commission row on several cards', () => {
    const cards = [
      card('apparel_set', [defaultCommission(0)]),
      card('apparel_set', [defaultCommission(0)]),
      card('dress', [defaultCommission(0)]),
    ];
    expect(() => validateRateObservations(cards, options)).not.toThrow();
  });

  it('still refuses one commission identity given two different rates', () => {
    const cards = [card('apparel_set', [defaultCommission(0)]), card('apparel_set', [defaultCommission(0.05)])];
    expect(() => validateRateObservations(cards, options)).toThrow(/Duplicate or conflicting commissions identity/);
  });

  it('still refuses a fixed-fee row repeated within one card', () => {
    const fee = { fulfilment_type: 'NON_FBF', price_min: 0, price_max: 499, rate: 79 };
    expect(() => validateRateObservations([card('dress', [], [fee, fee])], options)).toThrow(/Duplicate or conflicting fixedFees identity/);
  });
});
