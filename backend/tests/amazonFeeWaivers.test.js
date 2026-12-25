import { describe, expect, it } from 'vitest';
import { bestWaiver, parseWaiverEmails } from '../services/amazonFeeWaivers.js';
import { AMAZON_FEE_CATEGORIES, buildPublishedRules, feeCategoryMap } from '../services/amazonPublishedRateCard.js';
import { buildAmazonFeeComparison } from '../services/amazonReconciliation.js';

// Invented terms and brand: real waiver e-mails are business data and stay out of the repository.
const row = (category, fee, rate, period) => [category, fee, rate, 'DEMOBRAND', period, '70%'].join('\n');
const MAIL = [
  'Product Category\nFee component\nPromotional rate\nBrands\nPromotion period\nEligibility',
  row('Apparel - Ethnic Wear (Item Price: 0 to 1000)', 'Weight Handling Fee', '50% of std WHF', "1st May'2026 till 31st May'2026"),
  row('Apparel - Ethnic Wear (Item Price: >1000)', 'Referral Fee', '6.0%', '1st May 2026 till 15th May 2026'),
  row('Apparel - Sarees and Dress Materials - Item Price: (1000.01 to 20000)', 'Weight Handling Fee', '25% of std WHF', '6th Sept 2026 till 9th Sept 2026'),
  row('*Apparel - Ethnic Wear (Item Price <=300)*', 'Weight Handling Fee', '10% of std WHF', '1st May 2026 till 2nd May 2026'),
  row('Apparel - Ethnic Wear (Item Price: >1000)', 'Weight Handling Fee', '50% of std WHF', '1st Jun 2026 till 5th May 2026'),
  row('Spaceships (Item Price: >1000)', 'Referral Fee', '6.0%', '1st May 2026 till 15th May 2026'),
].join('\n\n');

describe('Amazon waiver e-mails', () => {
  const { waivers, rejected } = parseWaiverEmails(`${MAIL}\n\n${MAIL}`);

  it('reads fee, category, price band, rate and dates, once per distinct row', () => {
    expect(waivers).toHaveLength(4);
    expect(waivers[0]).toEqual({ fee_code: 'fba_weight_handling', fee_category: 'Apparel - Ethnic wear', brand_name: 'DEMOBRAND', price_min: 0, price_max: 1000, rate: 0.5, start_date: '2026-05-01', end_date: '2026-05-31' });
    expect(waivers[1]).toMatchObject({ fee_code: 'commission', price_min: 1000.01, rate: 0.06, end_date: '2026-05-15' });
    expect(waivers[2]).toMatchObject({ fee_category: 'Apparel - Sarees and Dress Materials', price_min: 1000.01, price_max: 20000, start_date: '2026-09-06' });
    expect(waivers[3]).toMatchObject({ price_min: 0, price_max: 300 });
  });

  it('reports a row it cannot trust instead of guessing', () => {
    expect(rejected.map(item => item.reason)).toEqual([expect.stringMatching(/ends before it starts/), 'Unknown product category']);
  });

  it('takes the highest waiver on overlapping dates and none outside them', () => {
    const at = (unitPrice, orderDate) => bestWaiver(waivers, { feeCode: 'fba_weight_handling', feeCategory: 'Apparel - Ethnic wear', unitPrice, orderDate })?.rate;
    expect(at(250, '2026-05-02')).toBe(0.1);
    expect(at(250, '2026-05-03')).toBe(0.5);
    expect(at(250, '2026-06-01')).toBeUndefined();
    expect(at(1200, '2026-05-02')).toBeUndefined();
  });
});

describe('Amazon fee comparison with waivers, IXD and refund fees', () => {
  const { waivers } = parseWaiverEmails(MAIL);
  const rules = buildPublishedRules({ stepLevel: 'standard', fbaNetwork: 'ixd', categoryMap: { Kurtas: 'Apparel - Ethnic wear' } })
    .map((rule, id) => ({ ...rule, id, seller_account: 'default', source: 'amazon_published' }));
  const line = extra => ({ seller_account: 'default', program: 'FBA', category: 'Kurtas', fee_category: 'Apparel - Ethnic wear', order_date: '2026-05-20', quantity: 1, order_lines: 1, sale_amount: 500, weight_slab: '0.40', shipping_zone: 'National', ...extra });
  const fees = extra => buildAmazonFeeComparison(line(extra), rules, waivers);

  it('charges the waived share of the standard weight handling fee', () => {
    expect(fees({ fba_weight_handling_base: -21.5, fba_weight_handling_tax: -3.87 }).fba_weight_handling)
      .toMatchObject({ expectedBase: 21.5, expectedTotal: 25.37, status: 'matched', waiver: { rate: 0.5, end_date: '2026-05-31' } });
    expect(fees({ order_date: '2026-06-02' }).fba_weight_handling).toMatchObject({ expectedBase: 43, waiver: null });
  });

  it('uses the waived referral rate above ₹1,000', () => {
    expect(fees({ sale_amount: 2000, order_date: '2026-05-10' }).commission).toMatchObject({ expectedBase: 120, expectedTotal: 141.6 });
    expect(fees({ sale_amount: 2000, order_date: '2026-05-20' }).commission).toMatchObject({ expectedBase: 330, waiver: null });
  });

  it('judges the shipping fee Amazon keeps on a returned order, waiver by order date', () => {
    const returned = { has_refund: true, fba_weight_handling_base: -21.5, fba_weight_handling_tax: -3.87 };
    expect(fees(returned).fba_weight_handling).toMatchObject({ expectedBase: 21.5, status: 'matched' });
    expect(fees({ ...returned, order_date: '2026-06-02' }).fba_weight_handling).toMatchObject({ expectedBase: 43, waiver: null, status: 'undercharged' });
    // a fee credit means Amazon gave some back: still needs a person
    expect(fees({ ...returned, has_fee_refund: true }).fba_weight_handling.status).toBe('return_review');
    expect(fees(returned).commission.status).toBe('return_review');
  });

  it('raises a weight handling dispute only for a charge above the card and waiver rate', () => {
    // weight 0.40 kg, IXD standard: ₹43 (₹61 for 0.5-1 kg); the May waiver pays half
    const dispute = (base, extra) => fees({ fba_weight_handling_base: -base, fba_weight_handling_tax: -base * 0.18, ...extra }).fba_weight_handling.dispute;
    const heavier = 'Billed at a heavier weight slab';
    expect(dispute(30.5)).toEqual({ reason: heavier, claim: 10.62 });
    expect(dispute(61)).toEqual({ reason: heavier, claim: 46.61 }); // heavier slab and the May waiver not given
    expect(dispute(61, { order_date: '2026-06-02' })).toEqual({ reason: heavier, claim: 21.24 });
    expect(dispute(30.5, { order_date: '2026-06-02' })).toBeUndefined(); // no waiver e-mail: below the ₹43 card rate
    expect(dispute(43)).toMatchObject({ reason: 'Charged above the card rate' });
    expect(dispute(21.5)).toBeUndefined();
    expect(dispute(30.5, { order_lines: 2 })).toBeUndefined();
  });

  it('gives an exchange order no waiver and still prices its shipment', () => {
    expect(fees({ is_exchange: true, sale_amount: 0 }).fba_weight_handling).toMatchObject({ expectedBase: 43, waiver: null });
  });

  it('prices weight by the whole line and leaves a split shipment unjudged', () => {
    expect(fees({ quantity: 2, sale_amount: 1000, order_date: '2026-06-02' }).fba_weight_handling.expectedBase).toBe(61);
    expect(fees({ order_lines: 2, fba_weight_handling_base: -21.5 }).fba_weight_handling).toMatchObject({ status: 'shared_shipment', expectedTotal: null });
  });

  it('checks the refund fee against the order price, per returned unit', () => {
    const refunded = fees({ has_refund: true, sale_amount: 0, quantity: 2, order_unit_price: 450, refund_amount: -450, refund_fee_base: -42, refund_fee_tax: -7.56 });
    expect(refunded.refund_fee).toMatchObject({ expectedBase: 42, expectedTotal: 49.56, status: 'matched' });
    expect(fees().refund_fee.status).toBe('not_applicable');
  });

  it('bands a partial refund on the shipping of the returned units only', () => {
    const refunded = fees({ has_refund: true, quantity: 3, sale_amount: 840, shipping_amount: 90, refund_amount: -280, refund_fee_base: -27, refund_fee_tax: -4.86 });
    expect(refunded.refund_fee).toMatchObject({ expectedBase: 42, status: 'undercharged' }); // 280 + 30 shipping is in the ₹301–500 band, not 280 + 90
  });

  it('reads back every fee category, including names with commas', () => {
    const map = Object.fromEntries(Object.keys(AMAZON_FEE_CATEGORIES).map(name => [name, name]));
    expect(feeCategoryMap(buildPublishedRules({ stepLevel: 'basic', categoryMap: map }).map(rule => ({ ...rule, source: 'amazon_published' })))).toEqual(map);
  });

  it('reads the fee category back from the loaded rules', () => {
    expect(feeCategoryMap(rules)).toEqual({ Kurtas: 'Apparel - Ethnic wear' });
  });
});
