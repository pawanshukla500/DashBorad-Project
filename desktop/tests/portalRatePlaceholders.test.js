import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePortalRateSnapshot } from '../portalRates.js';
import { rateFixture } from './fixtures/portalRateFixture.js';

const options = { vertical: 'ethnic_set', marketplace: 'flipkart', fulfilment: 'NON_FBF', effectiveDate: '2026-12-09', portalVertical: 'ethnic_set', brand: 'SZN' };
const slab = (start, end, fixedRate) => ({ start, end, agreementParameters: { fixedRate } });

test('an empty ₹0 - ₹0 commission slab at 0% is dropped and the real slabs stay', () => {
  const snapshot = rateFixture('NON_FBF');
  snapshot.fees.platformFee.slabs.asp = [slab('₹0', '₹0', '0%'), slab('₹1', '₹9999', '18.96%'), slab('₹10000', '₹10000000', '0%')];
  const card = parsePortalRateSnapshot(snapshot, options);
  assert.deepEqual(card.commissions.map(row => [row.price_min, row.price_max]), [[1, 9999], [10000, 10000000]]);
  assert.ok(Math.abs(card.commissions[0].rate - 0.1896) < 1e-12);
});

test('a zero-width commission slab that carries a rate is kept, so the table check still sees it', () => {
  const snapshot = rateFixture('NON_FBF');
  snapshot.fees.platformFee.slabs.asp = [slab('₹0', '₹0', '5%')];
  const card = parsePortalRateSnapshot(snapshot, options);
  assert.deepEqual(card.commissions.map(row => [row.price_min, row.price_max, row.rate]), [[0, 0, 0.05]]);
});
