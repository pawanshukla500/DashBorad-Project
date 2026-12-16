/**
 * Finances API v0 events of one settlement (financial event group) -> Flat File V2 rows.
 *
 * Only for settlements Amazon no longer lists as V2 reports (older than 90 days).
 * Newer settlements are ingested from the real V2 report, which is exact.
 *
 * Measured against real India V2 reports (see scripts/amazon-settlement-parity.js):
 *  - Principal, Tax, Shipping, TCS, TDS, gift wrap, advertising and refunds equal V2 to the paisa.
 *  - Finances reports each fee GST-inclusive; V2 splits it into a base line plus CGST+SGST or
 *    IGST lines at 18%. splitGstInclusive() recovers Amazon's exact paise split from the total.
 *  - Promotions are one combined amount in Finances; V2 splits rebate / shipping discount / tax
 *    discount. We emit one combined 'Promotion' line (same reporting bucket downstream).
 *  - Reimbursement and SAFE-T events carry no order id, V2 does. Those lines have no order id here.
 * Anything not mapped makes the lines miss the group's total; buildSettlementRows() then throws,
 * so a mapping gap can never be ingested silently.
 */
const GST = 1.18;
const r2 = n => Math.round((n + Number.EPSILON) * 100) / 100;
const money = m => (m && m.CurrencyAmount !== undefined ? Number(m.CurrencyAmount) : 0);

const CHARGES = {
  Principal: ['ItemPrice', 'Principal'], Tax: ['ItemPrice', 'Product Tax'], ShippingCharge: ['ItemPrice', 'Shipping'],
  ShippingTax: ['ItemPrice', 'Shipping tax'], GiftWrap: ['ItemPrice', 'Gift wrap'], GiftWrapTax: ['ItemPrice', 'Gift Wrap Tax'],
  'TCS-CGST': ['ItemTCS', 'TCS-CGST'], 'TCS-SGST': ['ItemTCS', 'TCS-SGST'], 'TCS-IGST': ['ItemTCS', 'TCS-IGST'],
};
const FEES = {
  Commission: 'Commission', RefundCommission: 'Refund commission', FixedClosingFee: 'Fixed closing fee', VariableClosingFee: 'Variable closing fee',
  FBAPerUnitFulfillmentFee: 'FBA Pick & Pack Fee', FBAWeightBasedFee: 'FBA Weight Handling Fee', TechnologyFee: 'Technology Fee',
  ShippingChargeback: 'Shipping Chargeback', GiftwrapChargeback: 'Gift Wrap Chargeback',
};
const ADJUSTMENTS = {
  REVERSAL_REIMBURSEMENT: ['other-transaction', 'FBA Inventory Reimbursement', 'REVERSAL_REIMBURSEMENT'],
  FREE_REPLACEMENT_REFUND_ITEMS: ['other-transaction', 'FBA Inventory Reimbursement', 'FREE_REPLACEMENT_REFUND_ITEMS'],
  LostOrDamagedReimbursement: ['Other', 'Other Transactions', 'Reimbursement for Lost packages'],
};

// Money in integer paise so the rounding Amazon applies can be reproduced exactly.
const paise = n => Math.round(Math.abs(n) * 100 + 1e-7) * Math.sign(n);
const pct = (basePaise, rate) => Math.sign(basePaise) * Math.round(Math.abs(basePaise) * rate + 1e-7);

/**
 * Split a GST-inclusive fee into base + tax the way Amazon computes it:
 * intra-state  total = base + 2 x round(base x 9%)   (CGST + SGST)
 * inter-state  total = base + round(base x 18%)       (IGST)
 * Searches the few paise around total / 1.18 for a base that reproduces the total. When both regimes
 * fit, `prior` decides the label (the amounts are identical); when none fits, the split is flagged.
 */
export function splitGstInclusive(total, prior) {
  const t = paise(total); const guess = Math.round(Math.abs(t) / GST) * Math.sign(t);
  const fits = [];
  for (let d = -3; d <= 3; d += 1) {
    const b = guess + d;
    const intra = b + 2 * pct(b, 0.09) === t; const inter = b + pct(b, 0.18) === t;
    if (intra || inter) fits.push({ b, intra, inter, dist: Math.abs(d) });
  }
  if (!fits.length) {
    const tax = t - guess; const cgst = Math.trunc(tax / 2);
    return { base: guess / 100, taxes: prior === 'IGST' ? [['IGST', tax / 100]] : [['CGST', cgst / 100], ['SGST', (tax - cgst) / 100]], approximate: true };
  }
  // Prefer a base that fits the fee type's usual regime; a nearer fit in the other regime can be spurious.
  const usual = fits.filter(f => (prior === 'IGST' ? f.inter : f.intra));
  const pool = usual.length ? usual : fits;
  pool.sort((x, y) => x.dist - y.dist);
  const best = pool[0];
  const regime = usual.length ? prior : best.intra ? 'CGST_SGST' : 'IGST';
  const tax = t - best.b;
  const taxes = regime === 'IGST' ? [['IGST', tax / 100]] : [['CGST', pct(best.b, 0.09) / 100], ['SGST', pct(best.b, 0.09) / 100]];
  return { base: best.b / 100, taxes, approximate: false };
}
// Usual regime per fee type, measured on this seller's V2 reports: fulfilment fees and chargebacks are CGST+SGST,
// commission / technology / refund-commission / closing fee are mostly IGST. It only breaks ties between fits.
const PRIOR = d => (/FBA |Chargeback/.test(d) ? 'CGST_SGST' : 'IGST');

/** V2 flat-file date formats: DD.MM.YYYY HH:mm:ss UTC (envelope) and DD.MM.YYYY (posted-date). */
const p2 = n => String(n).padStart(2, '0');
export const v2DateTime = iso => { const d = new Date(iso); return Number.isNaN(+d) ? '' : `${p2(d.getUTCDate())}.${p2(d.getUTCMonth() + 1)}.${d.getUTCFullYear()} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())} UTC`; };
const v2Date = iso => v2DateTime(iso).slice(0, 10);

export const V2_COLUMNS = Object.freeze([
  'settlement-id', 'settlement-start-date', 'settlement-end-date', 'deposit-date', 'total-amount', 'currency', 'transaction-type', 'order-id',
  'merchant-order-id', 'adjustment-id', 'shipment-id', 'marketplace-name', 'amount-type', 'amount-description', 'amount', 'fulfillment-id',
  'posted-date', 'posted-date-time', 'order-item-code', 'merchant-order-item-id', 'merchant-adjustment-item-id', 'sku', 'quantity-purchased', 'promotion-id',
]);

export class SettlementMappingError extends Error {
  constructor(message, details) { super(message); this.name = 'SettlementMappingError'; this.details = details; }
}

/** Merge the FinancialEvents objects of every page into one list per event type. */
export function mergeEventPages(pages) {
  const merged = {};
  for (const ev of pages) for (const [k, v] of Object.entries(ev || {})) if (Array.isArray(v) && v.length) (merged[k] ||= []).push(...v);
  return merged;
}

/**
 * @param {object} group   FinancialEventGroup (Start/End/FundTransferDate/OriginalTotal)
 * @param {object} events  merged FinancialEvents
 * @param {string} settlementId  the V2 settlement-id this group corresponds to
 * @returns {{ rows: object[], envelope: object, warnings: string[], total: number }}
 */
export function buildSettlementRows(group, events, settlementId, { tolerance = 0.05 } = {}) {
  const rows = []; const warnings = new Set();
  const currency = group.OriginalTotal?.CurrencyCode || 'INR';
  const push = (base, amountType, description, amount, extra = {}) => {
    const amt = r2(amount);
    if (!amt) return; // V2 carries no zero-amount lines
    rows.push({ 'settlement-id': settlementId, 'transaction-type': base.type, 'order-id': base.orderId || '', 'merchant-order-id': base.merchantOrderId || '', 'marketplace-name': base.marketplace || '',
      'amount-type': amountType, 'amount-description': description, amount: amt.toFixed(2), 'posted-date': v2Date(base.posted), 'posted-date-time': v2DateTime(base.posted), ...extra });
  };
  const fee = (base, description, combined, extra = {}, type = 'ItemFees', names = { tax: d => d, base: d => d }) => {
    const c = r2(combined); if (!c) return;
    const split = splitGstInclusive(c, PRIOR(description));
    if (split.approximate) warnings.add(`fee split is approximate (no exact 18% fit): ${description}`);
    push(base, type, names.base(description), split.base, extra);
    for (const [label, amount] of split.taxes) push(base, type, names.tax(description, label), amount, extra);
  };
  const suffix = { base: d => d, tax: (d, t) => `${d} ${t}` };

  for (const [listName, type] of [['ShipmentEventList', 'Order'], ['RefundEventList', 'Refund']]) {
    for (const e of events[listName] || []) {
      const base = { type, orderId: e.AmazonOrderId, merchantOrderId: e.SellerOrderId, marketplace: e.MarketplaceName, posted: e.PostedDate };
      for (const k of ['OrderChargeList', 'OrderChargeAdjustmentList', 'ShipmentFeeList', 'ShipmentFeeAdjustmentList', 'OrderFeeList', 'OrderFeeAdjustmentList', 'DirectPaymentList']) {
        if ((e[k] || []).length) warnings.add(`unmapped order-level list ${k}`);
      }
      for (const it of [...(e.ShipmentItemList || []), ...(e.ShipmentItemAdjustmentList || [])]) {
        const ids = { 'order-item-code': it.OrderItemId || '', 'merchant-adjustment-item-id': it.OrderAdjustmentItemId || '', sku: it.SellerSKU || '', 'quantity-purchased': type === 'Order' ? (it.QuantityShipped ?? '') : '' };
        for (const c of [...(it.ItemChargeList || []), ...(it.ItemChargeAdjustmentList || [])]) {
          const [t, d] = CHARGES[c.ChargeType] || (warnings.add(`unmapped charge ${c.ChargeType}`), ['ItemPrice', c.ChargeType]);
          push(base, t, d, money(c.ChargeAmount), ids);
        }
        for (const f of [...(it.ItemFeeList || []), ...(it.ItemFeeAdjustmentList || [])]) {
          const d = FEES[f.FeeType]; if (!d) warnings.add(`unmapped fee ${f.FeeType}`);
          fee(base, d || f.FeeType, money(f.FeeAmount), ids, 'ItemFees', suffix);
        }
        for (const w of it.ItemTaxWithheldList || []) for (const c of w.TaxesWithheld || []) {
          if (c.ChargeType === 'ItemTDS') push(base, 'ItemTDS', 'TDS (Section 194-O)', money(c.ChargeAmount), ids);
          else { warnings.add(`unmapped withheld tax ${c.ChargeType}`); push(base, 'ItemTDS', c.ChargeType, money(c.ChargeAmount), ids); }
        }
        for (const p of [...(it.PromotionList || []), ...(it.PromotionAdjustmentList || [])]) {
          push(base, 'Promotion', 'Promotion (combined)', money(p.PromotionAmount), { ...ids, 'promotion-id': p.PromotionId || '' });
        }
      }
    }
  }

  for (const e of events.ServiceFeeEventList || []) {
    const base = { orderId: e.AmazonOrderId, posted: group.FinancialEventGroupEnd };
    for (const f of e.FeeList || []) {
      if (e.FeeReason && FEES[f.FeeType]) fee({ ...base, type: 'Fulfillment Fee Refund' }, FEES[f.FeeType], money(f.FeeAmount), {}, 'Item Fee Adjustment', suffix);
      else if (e.FeeDescription && f.FeeType === 'FBARemovalFee') {
        fee({ ...base, type: 'FBAFees' }, e.FeeDescription, money(f.FeeAmount), {}, e.FeeDescription, { base: () => 'Base fee', tax: (d, t) => `Tax on fee - ${t}` });
      } else {
        // Unknown service fee: keep the money (the total gate needs it) as an unsplit pass-through line.
        warnings.add(`unmapped service fee ${e.FeeReason || e.FeeDescription || ''}:${f.FeeType}`);
        push({ ...base, type: 'ServiceFee' }, e.FeeDescription || e.FeeReason || 'ServiceFee', f.FeeType, money(f.FeeAmount));
      }
    }
  }
  for (const e of events.ProductAdsPaymentEventList || []) {
    push({ type: 'ServiceFee', posted: e.postedDate }, 'Cost of Advertising', 'TransactionTotalAmount', money(e.transactionValue));
  }
  for (const e of events.AdjustmentEventList || []) {
    const m = ADJUSTMENTS[e.AdjustmentType]; if (!m) warnings.add(`unmapped adjustment ${e.AdjustmentType}`);
    const [t, at, d] = m || ['other-transaction', 'FBA Inventory Reimbursement', e.AdjustmentType];
    push({ type: t, posted: e.PostedDate }, at, d, money(e.AdjustmentAmount), { sku: e.AdjustmentItemList?.[0]?.SellerSKU || '' });
  }
  for (const e of events.SAFETReimbursementEventList || []) {
    push({ type: 'SAFE-T Reimbursement', posted: e.PostedDate }, 'Other Transactions', 'SAFE-T Reimbursement', money(e.ReimbursedAmount), { sku: e.SAFETReimbursementItemList?.[0]?.SellerSKU || '' });
  }
  const handled = new Set(['ShipmentEventList', 'RefundEventList', 'ServiceFeeEventList', 'ProductAdsPaymentEventList', 'AdjustmentEventList', 'SAFETReimbursementEventList']);
  for (const k of Object.keys(events)) if (!handled.has(k) && events[k]?.length) warnings.add(`unmapped event list ${k} (${events[k].length})`);

  const total = r2(rows.reduce((s, r) => s + Number(r.amount), 0));
  const expected = money(group.OriginalTotal);
  if (Math.abs(total - expected) > tolerance) {
    throw new SettlementMappingError(`mapped lines total ${total} but the group total is ${expected}; refusing to ingest a partial settlement`, { total, expected, warnings: [...warnings] });
  }
  const envelope = { 'settlement-id': settlementId, 'settlement-start-date': v2DateTime(group.FinancialEventGroupStart), 'settlement-end-date': v2DateTime(group.FinancialEventGroupEnd),
    'deposit-date': v2DateTime(group.FundTransferDate), 'total-amount': expected.toFixed(2), currency };
  return { rows, envelope, warnings: [...warnings], total };
}

/** Flat File V2 text (envelope row first, as Amazon writes it) for the existing settlement importer. */
export function toV2Tsv({ rows, envelope }) {
  const line = o => V2_COLUMNS.map(c => String(o[c] ?? '').replace(/[\t\r\n]/g, ' ')).join('\t');
  return Buffer.from([V2_COLUMNS.join('\t'), line(envelope), ...rows.map(r => line({ ...r, currency: envelope.currency }))].join('\n') + '\n', 'utf8');
}
