/**
 * One order's expected-vs-actual statement for the order drawer, built from the engines that already price it
 * (flipkartReco.js via feeAudit.reconcileRow, feeAudit.auditOrder, amazonReconciliation.js). Nothing is priced here.
 *
 * Every amount is signed as it moves the settlement: money to the seller is positive, deductions are negative.
 * A line without a verified rule is accepted as charged and flagged `unverified`, never shown as expected 0.
 */
import { ALWAYS_SHOWN, PARTICULARS, RECO_STATUS_LABELS, RECO_TOLERANCE, paise } from './flipkartReco.js';

const num = value => (Number.isFinite(Number(value)) ? Number(value) : 0);
const SALE_KEYS = new Set(['gross_sales', 'sales_returns', 'net_sales']);

const STATUS_LABELS = {
  ...RECO_STATUS_LABELS,
  overcharged: 'Overcharged',
  undercharged: 'Undercharged',
  unverified: 'Not verified',
};

const line = (key, label, expected, actual, unverified = false) => ({
  key,
  label,
  expected: paise(expected),
  actual: paise(actual),
  difference: paise(num(actual) - num(expected)),
  unverified,
});

/** Totals of the lines above: deductions and credits are the fee, tax and claim lines by the sign they carry. */
function summarize(lines, { adjustments = 0, pending = false } = {}) {
  const at = (key, column) => lines.find(item => item.key === key)?.[column] ?? 0;
  const moves = lines.filter(item => !SALE_KEYS.has(item.key) && item.key !== 'net_settlement');
  const total = (column, sign) => paise(moves.reduce((sum, item) => sum + (Math.sign(item[column]) === sign ? item[column] : 0), 0));
  const pair = key => ({ expected: at(key, 'expected'), actual: at(key, 'actual') });
  const net = pair('net_settlement');
  const variance = paise(net.actual - net.expected);
  return {
    grossSales: pair('gross_sales'),
    salesReturns: pair('sales_returns'),
    netSales: pair('net_sales'),
    adjustments: paise(adjustments),
    deductions: { expected: total('expected', -1), actual: total('actual', -1) },
    credits: { expected: total('expected', 1), actual: total('actual', 1) },
    net,
    // A pending order is not short paid: nothing has been settled, so the whole expected net is still to come.
    variance: pending ? 0 : variance,
    outstanding: Math.max(0, pending ? net.expected : paise(-variance)),
    excess: pending ? 0 : Math.max(0, variance),
  };
}

const statement = (lines, { status, orderStatus = null, reason = '', ...options }) => ({
  status,
  statusLabel: STATUS_LABELS[status] || status,
  orderStatus,
  reason,
  unverified: lines.filter(item => item.unverified).map(item => item.label),
  lines,
  summary: summarize(lines, { ...options, pending: status === 'pending' }),
});

/** Flipkart / Shopsy: the reconciliation lines themselves, so the drawer and Payment Check cannot differ. */
export function flipkartStatement(reco, ledger) {
  const open = new Set(reco.unverifiedKeys);
  const lines = PARTICULARS.flatMap(([key, label]) => {
    const { expected, actual } = reco.lines[key];
    if (!ALWAYS_SHOWN.has(key) && !expected && !actual) return [];
    // GST on an unpriced fee is unpriced too; a fee no column explains never has a rule.
    const unverified = open.has(key) || (key === 'gst' && open.size > 0) || (key === 'other_fee' && actual !== 0);
    return [line(key, label, expected, actual, unverified)];
  });
  // Bank Settlement Value is the report's own total: show what its columns do not explain.
  const explained = lines.reduce((sum, item) => sum + (SALE_KEYS.has(item.key) && item.key !== 'net_sales' || item.key === 'net_settlement' ? 0 : item.actual), 0);
  const rest = paise(reco.lines.net_settlement.actual - explained);
  if (reco.status !== 'pending' && Math.abs(rest) > 0.01) lines.splice(-1, 0, line('unexplained', 'Not itemised in the report', 0, rest));
  return statement(lines, {
    status: reco.status,
    orderStatus: reco.orderStatus,
    reason: reco.reason,
    adjustments: num(ledger?.sale_adj) + num(ledger?.return_adj),
  });
}

// Settlement columns of unified_settlements outside Flipkart (positive = charged) and the rate-audit line that prices them.
const CHARGES = [
  ['commission', 'Commission fee', 'commission', 'commission'],
  ['fixed_fee', 'Fixed fee', 'fixedFee', 'fixed_fee'],
  ['collection_fee', 'Collection fee', 'collectionFee', 'collection_fee'],
  ['shipping_fee', 'Forward shipping fee', 'shippingFee', 'shipping_fee'],
  ['reverse_shipping', 'Reverse shipping fee', 'reverseShipping', 'reverse_shipping'],
  ['pick_pack_fee', 'Pick & pack fee', 'pickPackFee', 'pick_pack'],
  ['franchise_fee', 'Franchise fee', 'franchiseFee', 'franchise_fee'],
  ['no_cost_emi_fee', 'No-cost EMI fee', 'noCostEmiFee'],
  ['customer_addon_recovery', 'Customer add-on recovery', 'customerAddonRecovery'],
  ['shopsy_marketing_fee', 'Marketing fee', 'shopsyMarketingFee'],
  ['cancellation_fee', 'Cancellation fee', 'cancellationFee'],
  ['other_fee', 'Other marketplace fees', 'mpOtherFee'],
  ['gst', 'GST on marketplace fees', 'gstOnMpFees'],
  ['tcs', 'TCS', 'tcs'],
  ['tds', 'TDS', 'tds'],
];

/**
 * Myntra, Meesho and the other marketplaces: actuals from the settlement rows, expected from the rate audit where it
 * compares that fee. `rows` are the drawer's settlement rows, `audit` the auditOrder result (may be null).
 */
export function ledgerStatement({ marketplace, rows, audit, invoiceAmount }) {
  const sum = key => rows.reduce((total, row) => total + num(row[key]), 0);
  const settled = rows.length > 0;
  const sold = sum('saleAmount');
  const returns = sum('refund'); // signed: a refund is negative, its reversal positive
  const gross = settled && sold > 0 ? sold : num(invoiceAmount);
  // Flipkart rows (an order with settlements but no orders row) store deductions negative; the others store charges positive.
  const direction = /^(flipkart|shopsy)$/.test(marketplace) ? 1 : -1;
  const compared = new Map((audit?.lines || []).map(item => [item.key, item]));
  // Myntra keeps the refunded principal outside the settled amount (NET_CASH_SQL); the others have netted it already.
  const net = sum('bankSettlement')
    + (marketplace === 'myntra' ? rows.reduce((total, row) => total + Math.min(0, num(row.refund)), 0) : 0);
  const lines = [
    line('gross_sales', 'Gross sales', gross, sold),
    line('sales_returns', 'Sales returns', returns, returns),
    line('net_sales', 'Net sales', gross + returns, sold + returns),
  ];
  let explained = sold + returns;
  for (const [key, label, column, auditKey] of CHARGES) {
    const actual = direction * sum(column);
    const rule = compared.get(auditKey);
    // A fee charged and then reversed stays listed at zero.
    if (!rule && !rows.some(row => num(row[column]))) continue;
    explained += actual;
    lines.push(line(key, label, rule ? -rule.expected : actual, actual, !rule));
  }
  const claims = sum('spfReceivedAmount');
  if (claims) lines.push(line('claims', 'Claims & reimbursements', claims, claims, true));
  explained += claims;
  const rest = paise(net - explained);
  if (settled && rest) lines.push(line('unexplained', 'Not itemised in the report', rest, rest, true));

  // Expected net: what was received, corrected by every verified difference. A pending order has nothing to correct.
  const verified = lines.filter(item => !item.unverified && !SALE_KEYS.has(item.key));
  const expectedNet = settled ? net - verified.reduce((total, item) => total + item.difference, 0) : gross;
  lines.push(line('net_settlement', 'Net settlement', expectedNet, settled ? net : 0));

  const difference = net - expectedNet;
  let status = 'pending';
  if (settled) {
    if (difference < -RECO_TOLERANCE) status = 'overcharged';
    else if (difference > RECO_TOLERANCE) status = 'undercharged';
    else status = audit?.status === 'ok' ? 'matched' : 'unverified';
  }
  let reason = '';
  if (!settled) reason = 'No settlement imported for this order yet. Expected net is the invoice amount: fees are not known until settled.';
  else if (lines.some(item => item.unverified)) reason = 'Lines without a verified rule are accepted as charged.';
  return statement(lines, { status, reason });
}

/** Amazon: rows priced by the Amazon reconciliation engine (buildAmazonFeeComparison), one per SKU of the order. */
export function amazonStatement(rows) {
  if (!rows.length) return null;
  const sum = key => rows.reduce((total, row) => total + num(row[key]), 0);
  const sold = sum('sale_amount');
  const returns = sum('refund_amount');
  const lines = [
    line('gross_sales', 'Gross sales', sold, sold),
    line('sales_returns', 'Sales returns', returns, returns),
    line('net_sales', 'Net sales', sold + returns, sold + returns),
  ];
  let explained = sold + returns;
  let expectedNet = sold + returns;
  const add = (key, label, expected, actual, unverified) => {
    if (!expected && !actual) return;
    lines.push(line(key, label, expected, actual, unverified));
    explained += actual;
    expectedNet += expected;
  };
  const shipping = ['shipping_amount', 'shipping_tax_amount', 'shipping_discount_amount', 'shipping_tax_discount_amount']
    .reduce((total, key) => total + sum(key), 0);
  add('shipping_collected', 'Shipping collected', shipping, shipping, true);
  const statuses = new Set();
  const codes = Object.keys(rows[0].fees || {});
  for (const code of codes) {
    const fees = rows.map(row => row.fees[code]);
    const actual = -fees.reduce((total, fee) => total + num(fee.actualTotal), 0);
    const priced = fees.every(fee => fee.expectedTotal != null || !fee.actualTotal);
    const expected = priced ? -fees.reduce((total, fee) => total + num(fee.expectedTotal), 0) : actual;
    if (actual) for (const fee of fees) statuses.add(fee.status);
    add(code, fees[0].label, expected, actual, !priced);
  }
  add('tcs', 'TCS', sum('tcs_amount'), sum('tcs_amount'), true);
  add('tds', 'TDS', sum('tds_amount'), sum('tds_amount'), true);
  const net = sum('net_settlement');
  const rest = paise(net - explained);
  add('unexplained', 'Other charges and credits', rest, rest, true);
  lines.push(line('net_settlement', 'Net settlement', expectedNet, net));

  let status = 'matched';
  if (statuses.has('overcharged')) status = 'overcharged';
  else if (statuses.has('undercharged')) status = 'undercharged';
  else if (['not_configured', 'return_review', 'shared_shipment'].some(value => statuses.has(value))) status = 'unverified';
  return statement(lines, {
    status,
    reason: lines.some(item => item.unverified) ? 'Lines without a verified rule are accepted as charged.' : '',
  });
}
