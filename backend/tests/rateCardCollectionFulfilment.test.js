import { describe, expect, it } from 'vitest';
import { calculateFees } from '../services/rateCard.js';

// Owner decision 2026-12-12: exact fulfilment slab first, then ALL; other
// fulfilment slabs never apply (previously the first price-matching slab won).
function rcWith(rows) {
  return {
    commission: [], fixedFee: [], pickAndPack: [], reverseShipping: [], franchiseFee: [],
    collectionFee: rows.map(r => ({
      category: 'kurta', startDate: '2026-01-01', endDate: null, priceMin: 0, priceMax: 999999,
      prepaidType: 'pct', postpaidType: 'pct', postpaid: 0, ...r,
    })),
  };
}

const ALL_ROW = { fulfilmentType: 'ALL', prepaid: 0.003 };
const FBF_ROW = { fulfilmentType: 'FBF', prepaid: 0.01 };
const BASE = { category: 'kurta', price: 1000, paymentType: 'prepaid', orderDate: '2026-06-01' };

describe('collection fee fulfilment matching', () => {
  it('uses the exact fulfilment slab when one exists', () => {
    const rc = rcWith([ALL_ROW, FBF_ROW]);
    expect(calculateFees(rc, { ...BASE, fulfilmentType: 'FBF' }).collectionFee).toBe(10);
  });

  it('falls back to the ALL slab when there is no exact row', () => {
    const rc = rcWith([ALL_ROW, FBF_ROW]);
    expect(calculateFees(rc, { ...BASE, fulfilmentType: 'NON_FBF' }).collectionFee).toBe(3);
  });

  it('never uses another fulfilment slab', () => {
    const rc = rcWith([FBF_ROW]);
    expect(calculateFees(rc, { ...BASE, fulfilmentType: 'NON_FBF' }).collectionFee).toBeNull();
  });

  it('uses ALL for callers that pass no fulfilment', () => {
    const rc = rcWith([ALL_ROW, FBF_ROW]);
    expect(calculateFees(rc, BASE).collectionFee).toBe(3);
  });
});
