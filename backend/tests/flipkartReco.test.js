import { describe, expect, it } from 'vitest';
import { aggregateReconciliation, auditOrder, buildFeeAuditQuery, cardKey } from '../services/feeAudit.js';
import { reverseGstRate } from '../services/flipkartReco.js';

const dates = { startDate: '2026-11-01', endDate: null };
const rc = {
  commission: [{ category: 'ethnic_set', brandName: '', priceMin: 801, priceMax: 1000, rate: 0.04, ...dates }],
  fixedFee: [{ category: 'ethnic_set', fulfilmentType: 'ALL', priceMin: 0, priceMax: 1500, rate: 0, ...dates }],
  collectionFee: [], pickAndPack: [], franchiseFee: [],
  reverseShipping: [{ category: 'ethnic_set', priceMin: 501, priceMax: 1000, weightSlab: '0kg-0.5kg', local: 166, zonal: 188, national: 233, ...dates }],
};
const cards = new Map([[cardKey('flipkart', 'default'), rc]]);

// A returned order shaped like the signed ledger query: commission charged 39.44 and
// reversed 98.60, reverse shipping 244 with 5% GST, sale and refund of 986.
const returned = {
  order_id: 'OD1', order_item_id: '1', order_date: '2026-11-05', month: '2026-11', marketplace: 'flipkart',
  seller_account: 'default', rate_category: 'ethnic_set', fulfilment_type: 'NON_FBF', order_type: 'Postpaid',
  qty: 1, final_invoice_amount: 986, has_settlement: true, settled_row_count: 2, settled_sale_amount: 986,
  net_bank: -186.39, refund_amount: 955,
  ledger: {
    sale_amount: 955, sale_adj: 31, refund: -955, return_adj: -31, commission: 59.16, reverse_shipping: -244,
    marketplace_fee: -184.84, gst_on_mp_fees: -1.55, bank: -186.39, return_type: 'Customer Return',
    reverse_date: '2026-12-02', dead_weight: 0.4, volumetric_weight: 0.29, shipping_zone: 'National',
  },
};
const pending = { ...returned, order_item_id: '2', ledger: null, has_settlement: false, net_bank: null, refund_amount: null };
const line = (result, key) => result.particulars.find(row => row.key === key);

describe('Flipkart settlement reconciliation', () => {
  it('nets reversals, prices reverse shipping with its GST and explains each difference', () => {
    const result = aggregateReconciliation([returned], cards, { status: 'all' });
    expect(line(result, 'commission')).toMatchObject({ expected: 0, actual: 59.16 });
    expect(line(result, 'reverse_shipping')).toMatchObject({ expected: -233, actual: -244, difference: -11 });
    expect(line(result, 'gst')).toMatchObject({ expected: -11.65, actual: -1.55 });
    expect(line(result, 'net_settlement')).toMatchObject({ expected: -244.65, actual: -186.39, difference: 58.26 });
    const [order] = result.orders.rows;
    expect(order).toMatchObject({ orderStatus: 'Customer return', status: 'excess_paid' });
    expect(order.reason).toContain('Reverse shipping fee: ₹11.00');
  });

  it('flags the same order in the fee audit, with the credit kept as a credit', () => {
    const audit = auditOrder(rc, returned);
    expect(audit.lines.find(item => item.key === 'commission')).toMatchObject({ expected: 0, actual: -59.16 });
    expect(audit.lines.find(item => item.key === 'reverse_shipping')).toMatchObject({ expected: 233, actual: 244, diff: 11 });
  });

  it('prices a settled order by the order date on the settlement, not the orders row', () => {
    const october = { category: 'ethnic_set', priceMin: 501, priceMax: 1000, weightSlab: '0kg-0.5kg', local: 147, zonal: 167, national: 207, startDate: '2026-09-11', endDate: '2026-10-31' };
    const history = { ...rc, fixedFee: [{ ...rc.fixedFee[0], startDate: '2026-09-11' }], reverseShipping: [...rc.reverseShipping, october] };
    const late = { ...returned, ledger: { ...returned.ledger, order_date: '2026-10-30' } };
    const audit = auditOrder(history, late);
    expect(audit.lines.find(item => item.key === 'reverse_shipping')).toMatchObject({ expected: 207 });
    expect(audit.orderDate).toBe('2026-11-05');
  });

  it('charges no reverse shipping on RTO and reads a charged reverse fee as a customer return', () => {
    const rto = { ...returned, ledger: { sale_amount: 955, refund: -955, return_type: 'Logistics Return' } };
    const [rtoRow] = aggregateReconciliation([rto], cards, { status: 'all' }).orders.rows;
    expect(rtoRow).toMatchObject({ orderStatus: 'RTO', status: 'matched' });
    expect(rtoRow.lines.reverse_shipping.expected).toBe(0);
    const unlabelled = { ...returned, ledger: { ...returned.ledger, return_type: undefined } };
    expect(aggregateReconciliation([unlabelled], cards, { status: 'all' }).orders.rows[0].orderStatus).toBe('Customer return');
  });

  it('keeps the summary equal to the listed orders, pending ones only when asked for', () => {
    const settled = aggregateReconciliation([returned, pending], cards, {});
    expect(settled.counts).toEqual({ excess_paid: 1, pending: 1 });
    expect(settled.orders.total).toBe(1);
    expect(line(settled, 'gross_sales').actual).toBe(986);
    const all = aggregateReconciliation([returned, pending], cards, { status: 'all' });
    expect(all.orders.total).toBe(2);
    expect(line(all, 'gross_sales')).toMatchObject({ expected: 1972, actual: 986 });
  });

  it('dates the reverse shipping GST rate by payment', () => {
    expect([reverseGstRate('2026-11-02'), reverseGstRate('2026-11-04'), reverseGstRate(undefined)]).toEqual([0.18, 0.05, 0.05]);
  });

  it('looks up one order by id across dates, parameterised', () => {
    const { text, values } = buildFeeAuditQuery({ marketplace: 'flipkart', orderSearch: 'OD1', startDate: '2026-01-01' });
    expect(values).toEqual(['OD1', 'flipkart']);
    expect(text).toContain("order_id = 'OD' || $1");
    expect(text).not.toContain("'OD1'");
  });
});
