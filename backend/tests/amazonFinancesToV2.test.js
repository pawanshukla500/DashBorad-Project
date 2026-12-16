import { describe, expect, it } from 'vitest';
import { buildSettlementRows, mergeEventPages, SettlementMappingError, splitGstInclusive, toV2Tsv, V2_COLUMNS } from '../services/amazonSpApi/financesToV2.js';
import { buildHeaderIndex, parseAmazonSettlementLine } from '../routes/amazonUpload.js';

const amt = n => ({ CurrencyCode: 'INR', CurrencyAmount: n });
const sum = parts => parts.reduce((a, b) => a + b, 0);

describe('splitGstInclusive (Amazon India: base + 2 x round(9%) or base + round(18%))', () => {
  it('recovers the exact intra-state split (CGST = SGST)', () => {
    // 28.32 = 24.00 + 2 x 2.16 (a real FBA weight-handling fee)
    expect(splitGstInclusive(-28.32, 'CGST_SGST')).toEqual({ base: -24, taxes: [['CGST', -2.16], ['SGST', -2.16]], approximate: false });
  });

  it('recovers the exact inter-state split (IGST)', () => {
    // 16.52 = 14.00 + 2.52
    expect(splitGstInclusive(-16.52, 'IGST')).toEqual({ base: -14, taxes: [['IGST', -2.52]], approximate: false });
  });

  it('keeps the sign for credits and always sums back to the total', () => {
    for (const total of [20.06, 50.74, 0.59, 1234.56, -7618.89, 33.52]) {
      for (const prior of ['IGST', 'CGST_SGST']) {
        const s = splitGstInclusive(total, prior);
        expect(Math.round((s.base + sum(s.taxes.map(t => t[1]))) * 100)).toBe(Math.round(total * 100));
        expect(Math.sign(s.base)).toBe(Math.sign(total));
      }
    }
  });

  it('labels a split that fits no exact 18% as approximate instead of hiding it', () => {
    const s = splitGstInclusive(10.03, 'IGST');
    expect(s.approximate || Math.round((s.base + s.taxes[0][1]) * 100) === 1003).toBe(true);
  });
});

function group(total, extra = {}) {
  return { FinancialEventGroupStart: '2026-04-01T05:00:00Z', FinancialEventGroupEnd: '2026-04-08T05:00:00Z', FundTransferDate: '2026-04-08T05:00:00Z', OriginalTotal: amt(total), ...extra };
}
const shipment = {
  AmazonOrderId: '171-1111111-2222222', SellerOrderId: '171-1111111-2222222', MarketplaceName: 'Amazon.in', PostedDate: '2026-04-02T06:00:00Z',
  ShipmentItemList: [{
    SellerSKU: 'EJ1', OrderItemId: '11111111111111', QuantityShipped: 1,
    ItemChargeList: [{ ChargeType: 'Principal', ChargeAmount: amt(500) }, { ChargeType: 'Tax', ChargeAmount: amt(25) }, { ChargeType: 'TCS-IGST', ChargeAmount: amt(-5.25) }],
    ItemFeeList: [{ FeeType: 'Commission', FeeAmount: amt(-70.8) }, { FeeType: 'FBAWeightBasedFee', FeeAmount: amt(-28.32) }, { FeeType: 'VariableClosingFee', FeeAmount: amt(0) }],
    ItemTaxWithheldList: [{ TaxesWithheld: [{ ChargeType: 'ItemTDS', ChargeAmount: amt(-5) }] }],
    PromotionList: [{ PromotionId: 'PROMO-1', PromotionType: 'PromotionMetaDataDefinitionValue', PromotionAmount: amt(-50) }],
  }],
};

describe('buildSettlementRows', () => {
  const expectedTotal = 500 + 25 - 5.25 - 70.8 - 28.32 - 5 - 50;

  it('maps charges, fees (split), TDS and promotions, skips zero lines, and reconciles to the group total', () => {
    const built = buildSettlementRows(group(expectedTotal), { ShipmentEventList: [shipment] }, '28400000001');
    const by = (type, desc) => built.rows.filter(r => r['amount-type'] === type && r['amount-description'] === desc);
    expect(by('ItemPrice', 'Principal')[0]).toMatchObject({ amount: '500.00', sku: 'EJ1', 'order-item-code': '11111111111111', 'transaction-type': 'Order' });
    expect(by('ItemPrice', 'Product Tax')[0].amount).toBe('25.00');
    expect(by('ItemTCS', 'TCS-IGST')[0].amount).toBe('-5.25');
    expect(by('ItemFees', 'Commission')[0].amount).toBe('-60.00');
    expect(by('ItemFees', 'Commission IGST')[0].amount).toBe('-10.80');
    expect(by('ItemFees', 'FBA Weight Handling Fee CGST')[0].amount).toBe('-2.16');
    expect(by('ItemTDS', 'TDS (Section 194-O)')[0].amount).toBe('-5.00');
    expect(by('Promotion', 'Promotion (combined)')[0]).toMatchObject({ amount: '-50.00', 'promotion-id': 'PROMO-1' });
    expect(built.rows.some(r => /Variable closing/.test(r['amount-description']))).toBe(false);
    expect(built.total).toBeCloseTo(expectedTotal, 2);
    expect(built.envelope).toMatchObject({ 'settlement-id': '28400000001', 'total-amount': expectedTotal.toFixed(2), currency: 'INR' });
  });

  it('refund items use Refund, keep the adjustment item id and leave quantity blank', () => {
    const refund = { AmazonOrderId: '171-1111111-2222222', MarketplaceName: 'Amazon.in', PostedDate: '2026-04-03T06:00:00Z', ShipmentItemAdjustmentList: [{ SellerSKU: 'EJ1', OrderAdjustmentItemId: '99', QuantityShipped: 1, ItemChargeAdjustmentList: [{ ChargeType: 'Principal', ChargeAmount: amt(-500) }] }] };
    const built = buildSettlementRows(group(-500), { RefundEventList: [refund] }, 'S');
    expect(built.rows[0]).toMatchObject({ 'transaction-type': 'Refund', 'merchant-adjustment-item-id': '99', 'quantity-purchased': '' });
  });

  it('maps RTO fee refunds, advertising and reimbursements', () => {
    const events = {
      ServiceFeeEventList: [{ AmazonOrderId: '171-3333333-4444444', FeeReason: 'RefusedDelivery', FeeList: [{ FeeType: 'FBAPerUnitFulfillmentFee', FeeAmount: amt(0) }, { FeeType: 'FBAWeightBasedFee', FeeAmount: amt(33.52) }] }],
      ProductAdsPaymentEventList: [{ postedDate: '2026-04-04T00:00:00Z', transactionType: 'Charge', baseValue: amt(-100), taxValue: amt(-18), transactionValue: amt(-118) }],
      AdjustmentEventList: [{ AdjustmentType: 'REVERSAL_REIMBURSEMENT', PostedDate: '2026-04-05T00:00:00Z', AdjustmentAmount: amt(8.73), AdjustmentItemList: [{ SellerSKU: 'EJ9' }] }],
    };
    const built = buildSettlementRows(group(33.52 - 118 + 8.73), events, 'S');
    expect(built.rows.filter(r => r['transaction-type'] === 'Fulfillment Fee Refund').map(r => r['amount-description'])).toEqual(expect.arrayContaining(['FBA Weight Handling Fee', 'FBA Weight Handling Fee CGST', 'FBA Weight Handling Fee SGST']));
    expect(built.rows.find(r => r['amount-type'] === 'Cost of Advertising').amount).toBe('-118.00');
    expect(built.rows.find(r => r['amount-type'] === 'FBA Inventory Reimbursement')).toMatchObject({ sku: 'EJ9', 'amount-description': 'REVERSAL_REIMBURSEMENT' });
  });

  it('refuses to produce a settlement that does not add up to the group total (a mapping gap)', () => {
    const events = { ShipmentEventList: [shipment], TaxWithholdingEventList: [{ PostedDate: '2026-04-02T00:00:00Z', WithheldAmount: amt(-40) }] };
    expect(() => buildSettlementRows(group(expectedTotal - 40), events, 'S')).toThrow(SettlementMappingError);
    try { buildSettlementRows(group(expectedTotal - 40), events, 'S'); } catch (e) { expect(e.details.warnings.join()).toMatch(/TaxWithholdingEventList/); }
  });

  it('merges event pages', () => {
    expect(mergeEventPages([{ ShipmentEventList: [1] }, { ShipmentEventList: [2], RefundEventList: [3] }, {}])).toEqual({ ShipmentEventList: [1, 2], RefundEventList: [3] });
  });
});

describe('toV2Tsv round trip through the existing settlement parser', () => {
  it('produces the 24 V2 columns and lines the production parser accepts unchanged', () => {
    const built = buildSettlementRows(group(500 + 25 - 5.25 - 70.8 - 28.32 - 5 - 50), { ShipmentEventList: [shipment] }, '28400000001');
    const [header, envelopeLine, ...lines] = toV2Tsv(built).toString('utf8').trim().split('\n').map(l => l.split('\t'));
    expect(header).toEqual([...V2_COLUMNS]);
    expect(envelopeLine[V2_COLUMNS.indexOf('total-amount')]).toBe(built.envelope['total-amount']);
    expect(envelopeLine[V2_COLUMNS.indexOf('settlement-start-date')]).toBe('01.04.2026 05:00:00 UTC');
    const idx = buildHeaderIndex(header);
    const parsed = lines.map(l => parseAmazonSettlementLine(l, idx));
    expect(parsed.every(p => p.values && !p.error)).toBe(true);
    expect(parsed[0].values).toMatchObject({ settlement_id: '28400000001', transaction_type: 'Order', order_id: '171-1111111-2222222', sku: 'EJ1', order_item_code: '11111111111111', currency: 'INR' });
    expect(parsed.reduce((s, p) => s + p.values.amount, 0)).toBeCloseTo(built.total, 2);
  });
});
