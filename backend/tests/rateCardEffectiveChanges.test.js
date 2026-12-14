import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { canonicalPriceCeiling, flagEffectiveChanges, OPEN_ENDED_CEILING } from '../services/rateCardEffectiveChanges.js';
import { detectExtractionAnomalies } from '../services/rateCardDailyValidation.js';
import { normalizeObservationRow, RATE_TABLES } from '../services/rateCardObservationPlan.js';

const removed = (table, oldRow) => ({ table, changeType: 'REMOVED', oldRow, newRow: null });
const added = (table, newRow) => ({ table, changeType: 'ADDED', oldRow: null, newRow });

describe('effective rate changes: judged by the fee charged, not by row identity', () => {
  it('flags a commission that falls from 10% to 0% when the bands are replaced (Sangria kurta, 9 Dec)', () => {
    const bands = [
      ['0.00', '500.00', '0.000000'], ['501.00', '800.00', '0.020000'], ['801.00', '1000.00', '0.040000'],
      ['1001.00', '10000.00', '0.100000'], ['10001.00', '999999.00', '0.000000']
    ];
    const diffs = [
      ...bands.map(([price_min, price_max, rate]) => removed('rc_commission', { category: 'kurta', brand_name: 'Sangria', price_min, price_max, rate })),
      added('rc_commission', { category: 'kurta', brand_name: 'Sangria', price_min: 0, price_max: 10000000, rate: 0 })
    ];
    const summary = flagEffectiveChanges(diffs);
    expect(summary).toHaveLength(1);
    expect(diffs.every(d => d.anomaly === true)).toBe(true);
    expect(summary[0].reason).toMatch(/commission for Sangria changed by 10\.00 pp/);
  });

  it('does not flag a band that only moved its ceiling from 999999 to 10000000 at the same rate', () => {
    const diffs = [
      removed('rc_commission', { category: 'kurta', brand_name: 'Youthnic', price_min: '0.00', price_max: '999999.00', rate: '0.000000' }),
      added('rc_commission', { category: 'kurta', brand_name: 'Youthnic', price_min: 0, price_max: 10000000, rate: 0 })
    ];
    expect(flagEffectiveChanges(diffs)).toEqual([]);
    expect(diffs.some(d => d.anomaly)).toBe(false);
  });

  it('flags a reverse-shipping slab that is split into price bands with a ₹42 zonal rise', () => {
    const base = { category: 'apparel_set', weight_slab: '0.5kg-1kg' };
    const diffs = [
      removed('rc_reverse_shipping', { ...base, price_min: '0.00', price_max: '999999.00', local_fee: '152.00', zonal_fee: '177.00', national_fee: '227.00' }),
      added('rc_reverse_shipping', { ...base, price_min: 0, price_max: 500, local_fee: 174, zonal_fee: 213, national_fee: 259 }),
      added('rc_reverse_shipping', { ...base, price_min: 501, price_max: 1000, local_fee: 202, zonal_fee: 241, national_fee: 287 }),
      added('rc_reverse_shipping', { ...base, price_min: 1001, price_max: 10000000, local_fee: 213, zonal_fee: 252, national_fee: 298 })
    ];
    const summary = flagEffectiveChanges(diffs);
    expect(summary).toHaveLength(1);
    expect(diffs.every(d => d.anomaly === true)).toBe(true);
    expect(summary[0].reason).toMatch(/reverse shipping 0\.5kg-1kg changed by ₹\d+ on zonal fee/);
  });

  it('stays quiet for a reverse-shipping split whose fees move by less than ₹25', () => {
    const base = { category: 'kurta', weight_slab: '1kg-1.5kg' };
    const diffs = [
      removed('rc_reverse_shipping', { ...base, price_min: '0.00', price_max: '999999.00', local_fee: '230.00', zonal_fee: '269.00', national_fee: '326.00' }),
      added('rc_reverse_shipping', { ...base, price_min: 0, price_max: 500, local_fee: 231, zonal_fee: 270, national_fee: 327 }),
      added('rc_reverse_shipping', { ...base, price_min: 501, price_max: 10000000, local_fee: 232, zonal_fee: 271, national_fee: 328 })
    ];
    expect(flagEffectiveChanges(diffs)).toEqual([]);
  });

  it('keeps the drift-checked desktop copy identical to the backend module', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const backend = fs.readFileSync(path.resolve(here, '../services/rateCardEffectiveChanges.js'), 'utf8');
    const desktop = fs.readFileSync(path.resolve(here, '../../desktop/rateCardEffectiveChanges.js'), 'utf8');
    expect(desktop).toBe(backend);
  });

  it('treats ₹999999 and ₹10000000 as one open-ended ceiling, for stored and incoming rows alike', () => {
    expect(OPEN_ENDED_CEILING).toBe(10000000);
    expect(canonicalPriceCeiling('999999.00')).toBe(10000000);
    expect(canonicalPriceCeiling(500)).toBe(500);
    expect(canonicalPriceCeiling(4999999)).toBe(4999999);
    expect(canonicalPriceCeiling(10000000)).toBe(10000000);
    const descriptor = RATE_TABLES.find(d => d.table === 'rc_reverse_shipping');
    const stored = normalizeObservationRow(descriptor, { marketplace: 'flipkart', seller_account: 'default', category: 'apparel_set', weight_slab: '0.5kg-1kg', weight_min: '0.5', weight_max: '1', price_min: '0.00', price_max: '999999.00', local_fee: '152.00', zonal_fee: '177.00', national_fee: '227.00' }, {});
    const incoming = normalizeObservationRow(descriptor, { marketplace: 'flipkart', seller_account: 'default', category: 'apparel_set', weight_slab: '0.5kg-1kg', weight_min: 0.5, weight_max: 1, price_min: 0, price_max: 10000000, local_fee: 152, zonal_fee: 177, national_fee: 227 }, { marketplace: 'flipkart' });
    expect(stored.price_max).toBe(10000000);
    expect(incoming.price_max).toBe(10000000);
  });

  it('groups a legacy category spelling with its canonical form, so a band replaced across the two is judged', () => {
    const diffs = () => [
      removed('rc_commission', { category: 'saree', brand_name: 'Sangria', price_min: '0.00', price_max: '10000000.00', rate: '0.100000' }),
      added('rc_commission', { category: 'sari', brand_name: 'Sangria', price_min: 0, price_max: 10000000, rate: 0 })
    ];
    const canonicalCategory = value => (value === 'saree' ? 'sari' : value);
    const canonical = diffs();
    const summary = flagEffectiveChanges(canonical, { canonicalCategory });
    expect(summary).toHaveLength(1);
    expect(canonical.every(d => d.anomaly === true)).toBe(true);
    expect(summary[0].reason).toMatch(/sari commission for Sangria changed by 10\.00 pp/);
    expect(flagEffectiveChanges(diffs())).toEqual([]);
  });

  it('flags a collection fee that changes from 3% to a ₹0.03 flat fee, which a number-only check misses', () => {
    const base = { category: 'kurta', fulfilment_type: 'FBF', price_min: '0.00', price_max: '999999.00' };
    const diffs = [
      removed('rc_collection_fee', { ...base, prepaid: '0.030000', prepaid_type: 'pct', postpaid: '0.030000', postpaid_type: 'pct' }),
      added('rc_collection_fee', { ...base, price_min: 0, price_max: 10000000, prepaid: 0.03, prepaid_type: 'flat', postpaid: 0.03, postpaid_type: 'flat' })
    ];
    const summary = flagEffectiveChanges(diffs);
    expect(summary).toHaveLength(1);
    expect(summary[0].reason).toMatch(/collection fee prepaid changed from 3\.00% to ₹0\.03 \(₹30\.00 → ₹0\.03 on a ₹1,000 order\)/);
  });

  it('reports a grouped commission change once, even when one of its bands also breaches the per-band threshold', () => {
    const diffs = [
      { table: 'rc_commission', changeType: 'MODIFIED', type: 'commission', oldRate: 0.1, newRate: 0,
        oldRow: { category: 'kurta', brand_name: 'Sangria', price_min: '1001.00', price_max: '10000.00', rate: '0.100000' },
        newRow: { category: 'kurta', brand_name: 'Sangria', price_min: 1001, price_max: 10000, rate: 0 } },
      { ...added('rc_commission', { category: 'kurta', brand_name: 'Sangria', price_min: 0, price_max: 10000000, rate: 0 }), type: 'commission', oldRate: null, newRate: 0 }
    ];
    flagEffectiveChanges(diffs);
    const { anomalies } = detectExtractionAnomalies(null, diffs, { marketplace: 'flipkart', currentDate: '2026-12-10', effectiveDate: '2026-12-10' });
    expect(anomalies).toHaveLength(1);
    expect(anomalies[0].type).toBe('commission_anomaly');
  });
});
