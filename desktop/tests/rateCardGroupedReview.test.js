import test from 'node:test';
import assert from 'node:assert/strict';
import { groupedRateReviewChanges, pushGroupedRateChanges } from '../rateCardService.js';

test('the desktop review flags a Sangria kurta commission that fell to 0% across five replaced bands', () => {
  const active = [
    { price_min: '0.00', price_max: '500.00', rate: '0.000000' }, { price_min: '501.00', price_max: '800.00', rate: '0.020000' },
    { price_min: '801.00', price_max: '1000.00', rate: '0.040000' }, { price_min: '1001.00', price_max: '10000.00', rate: '0.100000' },
    { price_min: '10001.00', price_max: '999999.00', rate: '0.000000' }
  ];
  const changes = groupedRateReviewChanges({ table: 'rc_commission', marketplace: 'flipkart', category: 'kurta', brand: 'Sangria', activeRows: active, cardRows: [{ price_min: 0, price_max: 10000000, rate: 0 }] });
  assert.equal(changes.length, 1);
  assert.equal(changes[0].type, 'commission');
  assert.equal(changes[0].anomaly, true);
  assert.match(changes[0].reason, /commission for Sangria changed by 10\.00 pp/);
});

test('the desktop review judges reverse shipping by fees when the band count changes', () => {
  const active = [{ weight_slab: '0.5kg-1kg', price_min: '0.00', price_max: '999999.00', local_fee: '152.00', zonal_fee: '177.00', national_fee: '227.00' }];
  const card = [
    { weight_slab: '0.5kg-1kg', price_min: 0, price_max: 500, local_fee: 174, zonal_fee: 213, national_fee: 259 },
    { weight_slab: '0.5kg-1kg', price_min: 501, price_max: 1000, local_fee: 202, zonal_fee: 241, national_fee: 287 },
    { weight_slab: '0.5kg-1kg', price_min: 1001, price_max: 10000000, local_fee: 213, zonal_fee: 252, national_fee: 298 }
  ];
  const changes = groupedRateReviewChanges({ table: 'rc_reverse_shipping', marketplace: 'flipkart', category: 'apparel_set', activeRows: active, cardRows: card });
  assert.equal(changes.length, 1);
  assert.match(changes[0].reason, /reverse shipping 0\.5kg-1kg changed by ₹\d+ on zonal fee/);
});

test('the same ceiling written as 999999 or 10000000 at the same fee is not a change', () => {
  const changes = groupedRateReviewChanges({ table: 'rc_commission', marketplace: 'flipkart', category: 'kurta', brand: 'Youthnic',
    activeRows: [{ price_min: '0.00', price_max: '999999.00', rate: '0.000000' }], cardRows: [{ price_min: 0, price_max: 10000000, rate: 0 }] });
  assert.deepEqual(changes, []);
});

test('a weight slab shared by several brand cards is reported once', () => {
  const active = [{ weight_slab: '1kg-1.5kg', price_min: '0.00', price_max: '999999.00', local_fee: '230.00', zonal_fee: '269.00', national_fee: '326.00' }];
  const card = [{ weight_slab: '1kg-1.5kg', price_min: 0, price_max: 10000000, local_fee: 300, zonal_fee: 340, national_fee: 400 }];
  const group = groupedRateReviewChanges({ table: 'rc_reverse_shipping', marketplace: 'flipkart', category: 'kurta', activeRows: active, cardRows: card });
  const seen = new Set();
  const changes = [];
  pushGroupedRateChanges(changes, seen, group);
  pushGroupedRateChanges(changes, seen, group);
  assert.equal(changes.length, 1);
});

const sangriaActive = () => [
  { price_min: '0.00', price_max: '500.00', rate: '0.000000' }, { price_min: '501.00', price_max: '800.00', rate: '0.020000' },
  { price_min: '801.00', price_max: '1000.00', rate: '0.040000' }, { price_min: '1001.00', price_max: '10000.00', rate: '0.100000' },
  { price_min: '10001.00', price_max: '999999.00', rate: '0.000000' }
];
const sangriaGroup = () => groupedRateReviewChanges({ table: 'rc_commission', marketplace: 'flipkart', category: 'kurta', brand: 'Sangria',
  activeRows: sangriaActive(), cardRows: [{ price_min: 0, price_max: 10000000, rate: 0 }] });

test('an incremental reverse charge that rises alone is reported, not ignored', () => {
  const active = [{ weight_slab: '1kg-1.5kg', weight_min: 1, weight_max: 1.5, price_min: '0.00', price_max: '999999.00', local_fee: '230.00', zonal_fee: '269.00', national_fee: '326.00', local_additional_fee: '0', zonal_additional_fee: '0', national_additional_fee: '0' }];
  const card = [{ weight_slab: '1kg-1.5kg', weight_min: 1, weight_max: 1.5, price_min: 0, price_max: 10000000, local_fee: 230, zonal_fee: 269, national_fee: 326, local_additional_fee: 40, zonal_additional_fee: 40, national_additional_fee: 40 }];
  const changes = groupedRateReviewChanges({ table: 'rc_reverse_shipping', marketplace: 'flipkart', category: 'kurta', activeRows: active, cardRows: card });
  assert.equal(changes.length, 1);
  assert.match(changes[0].reason, /additional fee/);
});

test('a slab-count warning does not hide the grouped commission change', () => {
  const changes = [{ type: 'commission', category: 'kurta', brand: 'Sangria', anomaly: true, slabCount: true, reason: 'Commission slab count changed (DB: 5, New: 1) (⚠️ Anomaly: 4 slab jump)' }];
  pushGroupedRateChanges(changes, new Set(), sangriaGroup());
  assert.equal(changes.length, 2);
  assert.match(changes[1].reason, /commission for Sangria changed by 10\.00 pp/);
});

test('the desktop review flags a rebanded fixed fee by its effective fee', () => {
  const active = [
    { fulfilment_type: 'FBF', price_min: '0.00', price_max: '1500.00', rate: '5.00' },
    { fulfilment_type: 'FBF', price_min: '1501.00', price_max: '999999.00', rate: '15.00' },
  ];
  const changes = groupedRateReviewChanges({ table: 'rc_fixed_fee', marketplace: 'flipkart', category: 'kurta', brand: 'Sangria',
    activeRows: active, cardRows: [{ fulfilment_type: 'FBF', price_min: 0, price_max: 10000000, rate: 15 }] });
  assert.equal(changes.length, 1);
  assert.equal(changes[0].type, 'fixed_fee');
  assert.equal(changes[0].fulfilmentType, 'FBF');
  assert.match(changes[0].reason, /fixed closing fee/);
});

test('the desktop review judges a collection basis change in rupees', () => {
  const active = [{ fulfilment_type: 'All', price_min: '0.00', price_max: '999999.00', prepaid: '0.03', postpaid: '0.03', prepaid_type: 'pct', postpaid_type: 'pct' }];
  const changes = groupedRateReviewChanges({ table: 'rc_collection_fee', marketplace: 'flipkart', category: 'kurta', brand: 'Sangria',
    activeRows: active, cardRows: [{ fulfilment_type: 'All', price_min: 0, price_max: 10000000, prepaid: 0.05, postpaid: 5, prepaid_type: 'flat', postpaid_type: 'flat' }] });
  assert.equal(changes.length, 1);
  assert.equal(changes[0].type, 'collection_fee');
  assert.match(changes[0].reason, /collection fee/);
});

test('the desktop review flags a pick & pack fee rise in its weight band', () => {
  const active = [{ fulfilment_type: 'FBF', weight_min: '0.000', weight_max: '1.000', price_min: '0.00', price_max: '999999.00', rate: '14.00', local_fee: '14.00', zonal_fee: '14.00', national_fee: '14.00' }];
  const changes = groupedRateReviewChanges({ table: 'rc_pick_pack', marketplace: 'flipkart', category: 'kurta', brand: 'Sangria',
    activeRows: active, cardRows: [{ fulfilment_type: 'FBF', weight_min: 0, weight_max: 1, price_min: 0, price_max: 10000000, local_fee: 30, zonal_fee: 30, national_fee: 30 }] });
  assert.equal(changes.length, 1);
  assert.equal(changes[0].type, 'pick_pack');
  assert.match(changes[0].reason, /pick & pack/);
});

test('the desktop review flags a pick & pack additional-fee change at the same base fee', () => {
  const active = [{ fulfilment_type: 'FBF', weight_min: 0, weight_max: 1, price_min: 0, price_max: 999999, local_fee: 14, zonal_fee: 14, national_fee: 14, local_additional_fee: 0, zonal_additional_fee: 0, national_additional_fee: 0 }];
  const changes = groupedRateReviewChanges({ table: 'rc_pick_pack', marketplace: 'flipkart', category: 'kurta', brand: 'Sangria',
    activeRows: active, cardRows: [{ fulfilment_type: 'FBF', weight_min: 0, weight_max: 1, price_min: 0, price_max: 10000000, local_fee: 14, zonal_fee: 14, national_fee: 14, local_additional_fee: 18, zonal_additional_fee: 18, national_additional_fee: 18 }] });
  assert.equal(changes.length, 1);
  assert.match(changes[0].reason, /local_additional_fee changed by ₹18/);
});

test('a band-level anomaly that the grouped summary covers is replaced by it', () => {
  const group = sangriaGroup();
  const changes = [{ type: 'commission', category: 'kurta', brand: 'Sangria', anomaly: true, reason: 'Commission rate percentage modified', slab: '₹1001 - ₹10000' }];
  pushGroupedRateChanges(changes, new Set(), group);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].groupKey, group[0].groupKey);
});
