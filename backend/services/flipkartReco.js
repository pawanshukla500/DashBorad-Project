/**
 * Flipkart expected-vs-actual settlement for one order line (docs/FEE_AUDIT.md §3a).
 * Part of the fee audit engine: feeAudit.js is the only caller.
 *
 * Every amount is signed as it moves the settlement (sales +, deductions −), so
 * each column adds up to Net settlement and difference = actual − expected.
 * Actuals are the signed sum of ALL the order's settlement rows: a reversal is a
 * credit, never a second charge.
 */

export const RECO_TOLERANCE = 2;

/** Fee columns of fk_settlement_orders, with the particulars label. */
export const RECO_FEES = [
  ['commission', 'Commission fee'],
  ['fixed_fee', 'Fixed fee'],
  ['collection_fee', 'Collection fee'],
  ['shipping_fee', 'Forward shipping fee'],
  ['reverse_shipping', 'Reverse shipping fee'],
  ['pick_pack_fee', 'Pick & pack fee'],
  ['franchise_fee', 'Franchise fee'],
  ['no_cost_emi_fee', 'No-cost EMI fee'],
  ['installation_fee', 'Installation fee'],
  ['tech_visit_fee', 'Tech visit fee'],
  ['uninstallation_fee', 'Uninstallation & packaging fee'],
  ['customer_addon_recovery', 'Customer add-on recovery'],
  ['shopsy_marketing_fee', 'Shopsy marketing fee'],
  ['cancellation_fee', 'Cancellation fee'],
  ['other_fee', 'Other marketplace fees'],
];

// Rows always shown; any other fee row appears only when it carries an amount.
export const ALWAYS_SHOWN = new Set(['gross_sales', 'sales_returns', 'net_sales', 'commission', 'fixed_fee', 'collection_fee',
  'shipping_fee', 'reverse_shipping', 'other_fee', 'gst', 'tcs_tds', 'claims', 'net_settlement']);

export const PARTICULARS = [
  ['gross_sales', 'Gross sales'],
  ['sales_returns', 'Sales returns'],
  ['net_sales', 'Net sales'],
  ...RECO_FEES,
  ['gst', 'GST on marketplace fees'],
  ['tcs_tds', 'TCS & TDS'],
  ['claims', 'Claims & adjustments'],
  ['net_settlement', 'Net settlement'],
];

export const RECO_STATUS_LABELS = {
  matched: 'Matched',
  short_paid: 'Short paid',
  excess_paid: 'Excess received',
  line_mismatch: 'Line mismatch',
  partial: 'Partially settled',
  pending: 'Pending settlement',
  no_rate_card: 'Rate card missing',
};
export const RECO_FILTERS = ['settled', 'all', 'mismatch', ...Object.keys(RECO_STATUS_LABELS)];
const MISMATCH = new Set(['short_paid', 'excess_paid', 'line_mismatch', 'partial']);
export const matchesRecoFilter = (status, filter) => {
  if (filter === 'all') return true;
  if (filter === 'settled') return status !== 'pending';
  if (filter === 'mismatch') return MISMATCH.has(status);
  return status === filter;
};

// GST Flipkart levies on reverse shipping, by NEFT payment date: every
// reverse-only row paid from 2026-11-04 carries 5%, every one before
// 2026-11-02 carries 18% (checked across ~19K rows).
const REVERSE_GST_5_FROM = '2026-11-03';
export const reverseGstRate = paymentDate => (paymentDate && String(paymentDate).slice(0, 10) < REVERSE_GST_5_FROM ? 0.18 : 0.05);

const num = value => (Number.isFinite(Number(value)) ? Number(value) : 0);
export const paise = value => Math.round((num(value) + Math.sign(num(value)) * Number.EPSILON) * 100) / 100 || 0;
const rupees = value => `₹${Math.abs(value).toFixed(2)}`;

const RETURN_KINDS = { customer_return: 'customer_return', courier_return: 'rto' };
const LEDGER_KINDS = { 'customer return': 'customer_return', 'logistics return': 'rto' };

/** What happened to the order, from the money first and the returns report second. */
export function classifyReturn(ledger, returnInfo, { gross, quantity }) {
  const refunded = -(num(ledger?.refund) + num(ledger?.return_adj));
  const recorded = RETURN_KINDS[String(returnInfo?.return_type || '').toLowerCase()] || null;
  const completed = String(returnInfo?.return_status || '').toLowerCase() === 'completed';
  let kind = null;
  const reverseCharged = num(ledger?.reverse_shipping) < -0.01;
  if (refunded > 0.01) kind = LEDGER_KINDS[String(ledger?.return_type || '').toLowerCase()] || recorded || (reverseCharged ? 'customer_return' : 'cancelled');
  else if (recorded && completed) kind = recorded;
  else if (reverseCharged) kind = 'customer_return';
  let fraction = 0;
  if (kind) {
    fraction = refunded > 0.01
      ? (gross > 0 ? Math.min(1, refunded / gross) : 1)
      : Math.min(1, (num(returnInfo?.quantity) || quantity) / quantity);
    if (fraction > 0.98) fraction = 1;
  }
  return { kind, fraction, refunded: Math.max(0, refunded), awaitingRefund: Boolean(kind) && refunded <= 0.01 };
}

const ORDER_STATUS = { customer_return: 'Customer return', rto: 'RTO', cancelled: 'Cancelled' };

/**
 * `order`: toAuditOrder row plus `ledger` (signed sums, null when nothing is
 * settled) and `returnInfo`. `expectedFees(isReturn)` prices the line from the
 * rate card, or returns null when no card covers it.
 */
export function reconcileFlipkartOrder({ ledger, returnInfo, invoiceAmount, quantity, fulfilmentType, expectedFees }) {
  const L = ledger || null;
  const sold = L ? num(L.sale_amount) + num(L.sale_adj) : 0;
  const refundedValue = -(num(L?.refund) + num(L?.return_adj));
  // Flipkart credits the sale price plus offer adjustments, not the customer's invoice, so
  // the settled sale is the sale value once one exists. Offer adjustments alone are not a sale.
  const hasSaleRow = num(L?.sale_amount) > 0;
  const gross = hasSaleRow ? sold : refundedValue > 0.01 ? refundedValue : num(invoiceAmount);
  const ret = classifyReturn(L, returnInfo, { gross, quantity });
  const keep = 1 - ret.fraction;
  const fees = expectedFees(ret.kind === 'customer_return');

  const lines = {};
  const put = (key, expected, actual) => { lines[key] = { expected: paise(expected), actual: paise(actual) }; };
  put('gross_sales', gross, sold);
  put('sales_returns', -gross * ret.fraction, -refundedValue);
  put('net_sales', lines.gross_sales.expected + lines.sales_returns.expected, lines.gross_sales.actual + lines.sales_returns.actual);

  const unverified = [];
  const unverifiedKeys = []; // fee lines no rate-card rule priced, whether or not anything was charged yet
  // Rate-card fee → expected deduction for the retained share; unpriced lines are accepted as charged.
  const priced = (key, label, value, share) => {
    const actual = num(L?.[key]);
    if (share <= 0) return put(key, 0, actual);
    if (value == null) {
      unverifiedKeys.push(key);
      if (Math.abs(actual) > 0.01) unverified.push(label);
      return put(key, actual, actual);
    }
    return put(key, -value * share, actual);
  };
  // Data rule (Nov 2026 settlements): commission is reversed on every return; fixed, collection,
  // pick & pack and franchise fees stay charged on a customer return and are reversed on RTO
  // and cancellation.
  const logisticsShare = ret.kind === 'customer_return' ? 1 : keep;
  priced('commission', 'commission', fees?.commission, keep);
  priced('fixed_fee', 'fixed fee', fees?.fixedFee, logisticsShare);
  priced('collection_fee', 'collection fee', fees?.collectionFee, logisticsShare);
  const warehoused = /^(FBF|FLIPKART)$/i.test(String(fulfilmentType || ''));
  priced('pick_pack_fee', 'pick & pack fee', fees ? fees.pickPack ?? (warehoused ? null : 0) : null, logisticsShare);
  priced('franchise_fee', 'franchise fee', fees ? fees.franchiseFee ?? 0 : null, logisticsShare);
  // Reverse shipping applies to customer returns only: Flipkart bills none on RTO or cancellation.
  priced('reverse_shipping', 'reverse shipping', fees?.reverseShipping, ret.kind === 'customer_return' ? ret.fraction : 0);
  for (const key of ['shipping_fee', 'no_cost_emi_fee', 'installation_fee', 'tech_visit_fee', 'uninstallation_fee',
    'shopsy_marketing_fee', 'cancellation_fee']) put(key, 0, L?.[key]);
  // Recovered from the add-on money the customer paid (credited under claims & adjustments).
  put('customer_addon_recovery', L?.customer_addon_recovery, L?.customer_addon_recovery);
  const known = RECO_FEES.reduce((sum, [key]) => sum + (key === 'other_fee' ? 0 : num(L?.[key])), 0);
  // Anything in Marketplace Fee that no column explains (a new Flipkart fee) stays visible.
  put('other_fee', 0, L ? num(L.marketplace_fee) - known : 0);

  const reverseRate = reverseGstRate(L?.reverse_date);
  const gstOn = column => {
    const taxable = ['commission', 'fixed_fee', 'collection_fee', 'pick_pack_fee', 'franchise_fee', 'customer_addon_recovery']
      .reduce((sum, key) => sum + lines[key][column], 0);
    return taxable * 0.18 + lines.reverse_shipping[column] * reverseRate;
  };
  put('gst', gstOn('expected'), L?.gst_on_mp_fees);
  // TCS 0.5% and TDS 0.1% of the taxable value of what was kept.
  // shortcut: item GST taken as apparel's 5% (18% above ₹2,625 a unit) because the report
  // leaves item_gst_rate at 0; map per HSN when other categories are sold.
  const taxableKept = (gross * keep) / (gross / quantity > 2625 ? 1.18 : 1.05);
  const tcs = paise(-taxableKept * 0.005);
  const tds = paise(-taxableKept * 0.001);
  put('tcs_tds', tcs + tds, num(L?.tcs) + num(L?.tds));
  put('claims', L?.claims, L?.claims);

  const summed = ['net_sales', ...RECO_FEES.map(([key]) => key), 'gst', 'tcs_tds', 'claims'];
  const expectedNet = paise(summed.reduce((total, key) => total + lines[key].expected, 0));
  const actualNet = paise(num(L?.bank));
  put('net_settlement', expectedNet, actualNet);
  const difference = paise(actualNet - expectedNet);

  const notes = [];
  if (L && !hasSaleRow && (refundedValue > 0.01 || sold !== 0)) notes.push('Sale row not found in the imported settlements');
  if (L && ret.awaitingRefund) notes.push('Return recorded but the refund is not settled yet');
  const partial = notes.length > 0;
  const off = L ? Object.entries(lines)
    .filter(([key, line]) => key !== 'net_settlement' && key !== 'net_sales' && Math.abs(line.actual - line.expected) > RECO_TOLERANCE)
    : [];
  for (const [key, line] of off) {
    const label = PARTICULARS.find(([id]) => id === key)[1];
    const diff = paise(line.actual - line.expected);
    notes.push(`${label}: ${rupees(diff)} ${diff < 0 ? 'short / excess deduction' : 'extra received'} (expected ${line.expected.toFixed(2)}, actual ${line.actual.toFixed(2)})`);
  }
  if (unverified.length) notes.push(`No rate card rule for ${unverified.join(', ')}: accepted as charged`);

  let status;
  if (!L) status = 'pending';
  else if (partial) status = 'partial';
  else if (!fees || unverified.length) status = 'no_rate_card';
  else if (difference < -RECO_TOLERANCE) status = 'short_paid';
  else if (difference > RECO_TOLERANCE) status = 'excess_paid';
  else status = off.length ? 'line_mismatch' : 'matched';
  if (!L) notes.push('No settlement imported for this order yet');
  else if (!fees) notes.push('No rate card for this category: fees accepted as charged');

  return {
    status,
    orderStatus: ORDER_STATUS[ret.kind]
      ? (ret.fraction < 1 ? `Partial ${ORDER_STATUS[ret.kind].toLowerCase()}` : ORDER_STATUS[ret.kind])
      : L ? 'Delivered' : 'Pending settlement',
    returnKind: ret.kind,
    lines,
    unverified,
    unverifiedKeys,
    reverseRate,
    tax: { tcs, tds },
    expectedNet,
    actualNet,
    difference,
    reason: notes.join('; '),
  };
}

/** Running particulars table: add each order result; optional fee rows drop out when empty. */
export function particularsTotals() {
  const totals = new Map(PARTICULARS.map(([key]) => [key, { expected: 0, actual: 0 }]));
  return {
    totals,
    merge(other) {
      for (const [key, total] of totals) {
        total.expected += other.totals.get(key).expected;
        total.actual += other.totals.get(key).actual;
      }
    },
    add(result) {
      for (const [key, total] of totals) {
        // In paise, so the summary equals the sum of the order rows exactly.
        total.expected += Math.round(result.lines[key].expected * 100);
        total.actual += Math.round(result.lines[key].actual * 100);
      }
    },
    rows: () => PARTICULARS.map(([key, label]) => {
      const { expected, actual } = totals.get(key);
      return { key, label, expected: expected / 100 || 0, actual: actual / 100 || 0, difference: (actual - expected) / 100 || 0 };
    }).filter(row => ALWAYS_SHOWN.has(row.key) || row.expected !== 0 || row.actual !== 0),
  };
}
