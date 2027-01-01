import { describe, expect, it } from 'vitest';
import {
  AMAZON_FEE_CODE_CASE_SQL,
  buildAmazonFeeComparison,
  calculateAmazonExpectedFee,
  matchAmazonRateRule,
  summarizeAmazonFees,
} from '../services/amazonReconciliation.js';

describe('Amazon payment reconciliation parameters', () => {
  const fbaPickPackRule = {
    id: 9,
    seller_account: 'default',
    fee_code: 'fba_pick_pack',
    program: 'FBA',
    category: 'ALL',
    price_min: 0,
    price_max: 999999,
    calculation_basis: 'per_unit',
    rate: 17,
    tax_rate: 0.18,
  };

  it('keeps FBA pick-and-pack, weight handling, technology, and GST distinct', () => {
    expect(AMAZON_FEE_CODE_CASE_SQL).toContain("'fba_pick_pack_tax'");
    expect(AMAZON_FEE_CODE_CASE_SQL).toContain("'fba_weight_handling_tax'");
    expect(AMAZON_FEE_CODE_CASE_SQL).toContain("'technology_fee_tax'");
    expect(AMAZON_FEE_CODE_CASE_SQL).toContain("'shipping_tax_discount'");
  });

  it('matches a verified FBA per-unit rule and compares GST-inclusive fee totals', () => {
    const row = {
      seller_account: 'default', program: 'FBA', sale_amount: 494, quantity: 1,
      fba_pick_pack_base: -17, fba_pick_pack_tax: -3.06, fba_pick_pack_credit: 0,
    };
    expect(matchAmazonRateRule([fbaPickPackRule], row, 'fba_pick_pack')?.id).toBe(9);
    expect(calculateAmazonExpectedFee(fbaPickPackRule, row)).toEqual({
      ruleId: 9, basis: 'per_unit', expectedBase: 17, expectedTax: 3.06, expectedTotal: 20.06,
    });
    const fee = buildAmazonFeeComparison(row, [fbaPickPackRule]).fba_pick_pack;
    expect(fee).toMatchObject({ actualTotal: 20.06, expectedTotal: 20.06, variance: 0, status: 'matched' });
  });

  it('does not compare a refund/fee-credit lifecycle against a full-sale rule', () => {
    const row = {
      seller_account: 'default', program: 'FBA', sale_amount: 494, quantity: 1,
      has_refund: true,
      fba_pick_pack_base: -17, fba_pick_pack_tax: -3.06, fba_pick_pack_credit: 20.06,
    };
    const fee = buildAmazonFeeComparison(row, [fbaPickPackRule]).fba_pick_pack;
    expect(fee).toMatchObject({ actualTotal: 0, expectedTotal: null, status: 'return_review' });
  });
});

describe('Amazon comparison over the full history', () => {
  it('lets other requests run while it prices thousands of orders', async () => {
    const { compareAmazonRows } = await import('../routes/amazonUpload.js');
    const orders = Array.from({ length: 1600 }, (_, i) => ({ order_id: `O${i}`, sku: 'S', program: 'FBA', sale_amount: 494, quantity: 1, seller_account: 'default' }));
    let turns = 0;
    const pool = { query: async sql => {
      if (!String(sql).includes('FROM amazon_fee_waivers')) return { rows: String(sql).includes('FROM ledger') ? orders : [] };
      setImmediate(function turn() { if (++turns < 50) setImmediate(turn); }); // the last read before the loop
      return { rows: [] };
    } };
    const { rows } = await compareAmazonRows(pool);
    expect(rows.map(row => row.order_id)).toEqual(orders.map(row => row.order_id));
    expect(turns).toBeGreaterThanOrEqual(3);
  });
});

describe('Amazon fee coverage', () => {
  const rule = (fee_code, rate, extra = {}) => ({ seller_account: 'default', fee_code, program: 'ALL', category: 'ALL', price_min: 0, price_max: 999999, calculation_basis: 'per_unit', rate, tax_rate: 0, ...extra });
  const line = (extra = {}) => ({ program: 'FBA', category: 'Kurta', quantity: 1, sale_amount: 500, order_date: '2026-10-01', order_lines: 1, ...extra });
  const report = (rows, rules) => summarizeAmazonFees(rows.map(row => ({ ...row, fees: buildAmazonFeeComparison(row, rules) })));
  const fee = (result, code) => result.feeBreakdown.find(row => row.code === code);

  it('never checks more lines than are eligible, and gives a reason for every line that is not checked', () => {
    const result = report([
      line(), line(), line(), // a rate expects commission, Amazon charged none
      line({ commission_base: -60 }),
      line({ commission_base: -50, has_refund: true, refund_amount: -500 }),
      line({ fba_weight_handling_base: -40, order_lines: 2 }),
      line({ technology_fee_base: -10 }),
    ], [rule('commission', 50)]);

    expect(fee(result, 'commission')).toMatchObject({
      eligibleLines: 7, configuredLines: 6, returnReviewLines: 1, unconfiguredLines: 0, actualTotal: 110, comparedTotal: 60, expectedTotal: 300, variance: -240,
    });
    expect(fee(result, 'fba_weight_handling')).toMatchObject({ eligibleLines: 1, configuredLines: 0, sharedShipmentLines: 1 });
    expect(fee(result, 'technology_fee')).toMatchObject({ eligibleLines: 1, configuredLines: 0, unconfiguredLines: 1 });
    for (const row of result.feeBreakdown) {
      expect(row.configuredLines + row.returnReviewLines + row.sharedShipmentLines + row.unconfiguredLines).toBe(row.eligibleLines);
      expect(row.comparedTotal - row.expectedTotal).toBeCloseTo(row.variance, 2);
    }
    // A charge on a return is under review; it does not need a rate.
    expect(result.summary).toMatchObject({ unconfiguredCharges: 1, returnReviewCharges: 1, sharedShipmentCharges: 1, configuredComparisons: 6, potentialOvercharge: 10, comparedFees: 60 });
  });
});
