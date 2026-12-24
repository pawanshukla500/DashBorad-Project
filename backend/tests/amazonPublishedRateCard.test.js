import { describe, expect, it } from 'vitest';
import { buildPublishedRules, suggestFeeCategory, AMAZON_FEE_CATEGORIES } from '../services/amazonPublishedRateCard.js';
import { buildAmazonFeeComparison, matchAmazonRateRule } from '../services/amazonReconciliation.js';

const rules = buildPublishedRules({ stepLevel: 'standard', categoryMap: { 'Women Kurtas': 'Apparel - Ethnic wear', Other: '' } })
  .map((rule, id) => ({ ...rule, id, seller_account: 'default', source: 'amazon_published' }));
const row = extra => ({ seller_account: 'default', program: 'FBA', category: 'Women Kurtas', order_date: '2026-10-01', quantity: 1, sale_amount: 450, ...extra });
const rate = (r, code) => matchAmazonRateRule(rules, r, code)?.rate;

describe('Amazon.in published rate card', () => {
  it('waives the referral fee up to ₹1,000 per item and charges it above', () => {
    expect(rate(row({ sale_amount: 1000 }), 'commission')).toBe(0);
    expect(rate(row({ sale_amount: 1001 }), 'commission')).toBe(0.165);
    expect(rate(row({ sale_amount: 1800, quantity: 2 }), 'commission')).toBe(0); // ₹900 each
  });

  it('flags a referral fee charged inside the waiver', () => {
    const fee = buildAmazonFeeComparison(row({ commission_base: -74.25, commission_tax: -13.37 }), rules).commission;
    expect(fee).toMatchObject({ expectedTotal: 0, status: 'overcharged' });
  });

  it('prices closing fees by group, programme and date', () => {
    expect(rate(row(), 'fixed_closing_fee')).toBe(15); // group D
    expect(rate(row({ order_date: '2026-09-06' }), 'fixed_closing_fee')).toBe(14);
    expect(rate(row({ sale_amount: 1200, order_date: '2026-09-06' }), 'fixed_closing_fee')).toBe(52);
    expect(rate(row({ program: 'FLEX' }), 'fixed_closing_fee')).toBe(13);
    expect(rate(row({ sale_amount: 290, shipping_amount: 40 }), 'fixed_closing_fee')).toBe(15); // band includes shipping
  });

  it('prices weight handling by slab, and by zone for FBA only', () => {
    expect(rate(row({ weight_slab: '0.40', shipping_zone: 'National' }), 'fba_weight_handling')).toBe(65);
    expect(rate(row({ weight_slab: '2.50', shipping_zone: 'Regional' }), 'fba_weight_handling')).toBe(102);
    expect(rate(row({ program: 'FLEX', weight_slab: '0.50' }), 'fba_weight_handling')).toBe(51);
    expect(rate(row({ weight_slab: '0.40', shipping_zone: 'Local' }), 'fba_weight_handling')).toBeUndefined(); // no published Local rate
    expect(rate(row({ shipping_zone: 'National' }), 'fba_weight_handling')).toBeUndefined(); // weight unknown
  });

  it('prices pick and pack only up to 1 kg', () => {
    expect(rate(row({ weight_slab: '1.00' }), 'fba_pick_pack')).toBe(17);
    expect(rate(row({ weight_slab: '1.50' }), 'fba_pick_pack')).toBeUndefined();
    expect(rate(row(), 'fba_pick_pack')).toBeUndefined(); // weight unknown
  });

  it('leaves an unmapped category and dates before the card unpriced', () => {
    expect(rate(row({ category: 'Other' }), 'commission')).toBeUndefined();
    expect(rate(row({ order_date: '2026-03-15' }), 'commission')).toBeUndefined();
  });

  it('lets a hand-entered rule beat the published one', () => {
    const own = { id: 999, seller_account: 'default', fee_code: 'fba_pick_pack', program: 'FBA', category: 'ALL', rate: 12, source: 'manual' };
    expect(matchAmazonRateRule([...rules, own], row({ weight_slab: '0.40' }), 'fba_pick_pack').rate).toBe(12);
  });

  it('records the STEP level in the notes, where the page reads it back', () => {
    expect(rules.find(rule => rule.fee_code === 'fba_weight_handling').notes).toMatch(/: standard STEP level$/);
  });

  it('rejects a bad STEP level, fee category or empty map', () => {
    expect(() => buildPublishedRules({ stepLevel: 'gold', categoryMap: { a: 'Shoes' } })).toThrow(/STEP level/);
    expect(() => buildPublishedRules({ stepLevel: 'basic', categoryMap: { a: 'Cars' } })).toThrow(/Unknown Amazon fee category/);
    expect(() => buildPublishedRules({ stepLevel: 'basic', categoryMap: {} })).toThrow(/at least one/);
  });

  it('suggests a fee category only when the name is clear', () => {
    expect(suggestFeeCategory('Sarees & Dress Materials')).toBe('Apparel - Sarees and Dress Materials');
    expect(suggestFeeCategory("Women's Kurtas & Kurtis")).toBe('Apparel - Ethnic wear');
    expect(suggestFeeCategory('T-Shirts')).toBeNull();
    for (const name of ['Kurta Sets', 'Dresses', 'Palazzos', 'Shirts']) expect(AMAZON_FEE_CATEGORIES[suggestFeeCategory(name)]).toBeDefined();
  });
});
