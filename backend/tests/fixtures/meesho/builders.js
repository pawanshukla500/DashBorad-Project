// Synthetic Meesho workbook builders for the parser tests. Everything here is made up (ids like
// 316000000000000001_1); the real exports are never committed. The header texts and the Excel-letter ->
// field map below are deliberately a SEPARATE copy from the parser's, so a drift in either fails the tests.
import { createRequire } from 'node:module';

const XLSX = createRequire(import.meta.url)('xlsx');

/** Excel serial for a calendar date, computed independently of the code under test. */
export const serial = (y, m, d, h = 0, mi = 0, s = 0) => Math.round(Date.UTC(y, m - 1, d) / 86400000) + 25569 + (h * 3600 + mi * 60 + s) / 86400;

/** Synthetic suborder: n -> '3160000000000000NN_1'. */
export const sub = (n, suffix = 1) => `31600000000000${String(n).padStart(4, '0')}_${suffix}`;

// ---------------- Order ----------------
export const ORDER_HEADERS = [
  'Reason for Credit Entry', 'Sub Order No', 'Catalog ID', 'Order Date', 'Order source', 'Customer State', 'Product Name', 'SKU', 'Size',
  'Quantity', 'Supplier Listed Price (Incl. GST + Commission)', 'Supplier Discounted Price (Incl GST and Commision)', 'Packet Id',
];

export function orderRow(o = {}) {
  const v = {
    status: 'DELIVERED', suborder: sub(1), catalog: 270120248, date: serial(2026, 8, 5), source: null, state: 'Delhi', product: 'Test Kurti',
    sku: 'SKU-1', size: 'M', qty: 1, listed: 420, discounted: 408, packet: null, ...o,
  };
  return [v.status, v.suborder, v.catalog, v.date, v.source, v.state, v.product, v.sku, v.size, v.qty, v.listed, v.discounted, v.packet];
}
export const orderRows = (...rows) => [ORDER_HEADERS, ...rows];

// ---------------- Return ----------------
export const RETURN_HEADERS = [
  'S No', 'Product Name', 'SKU', 'Variation', 'Meesho PID', 'Category', 'Qty', 'Order Number', 'Suborder Number', 'Dispatch Date',
  'Return Created Date', 'Type of Return', 'Sub Type', 'Expected Delivery Date', 'Courier Partner', 'AWB Number', 'Status', 'Attempt',
  'Tracking Link', 'Return Price Type', 'Return Reason', 'Detailed Return Reason',
];

export function returnRow(o = {}) {
  const v = {
    sno: 1, product: 'Test Kurti', sku: 'SKU-1', variation: 'M', pid: null, category: 'Kurtis', qty: 1, orderNumber: 316000000000000000,
    suborder: sub(1), dispatch: null, created: serial(2026, 8, 20), type: 'Customer Return', subtype: 'FIRST_RET', expected: serial(2026, 8, 23),
    courier: 'Delhivery', awb: 'AWB123456789', status: 'Delivered', attempt: 1, link: 'https://track.example.test/p/123456789',
    priceType: 'Meesho Price', reason: 'Did not like', detail: 'Size too small', ...o,
  };
  return [
    v.sno, v.product, v.sku, v.variation, v.pid, v.category, v.qty, v.orderNumber, v.suborder, v.dispatch, v.created, v.type, v.subtype,
    v.expected, v.courier, v.awb, v.status, v.attempt, v.link, v.priceType, v.reason, v.detail,
  ];
}
export const returnRows = (...rows) => [RETURN_HEADERS, ...rows];

// ---------------- Payment ----------------
export const PAYMENT_GROUP_ROW = (() => {
  const row = Array(43).fill(null);
  [['Order Related Details', 0], ['Payment Details', 11], ['Revenue Details', 14], ['Deductions', 21], ['Other Charges', 30], ['TCS & TDS', 34],
    ['Recovery, Claims and Compensation Details', 37]].forEach(([t, i]) => { row[i] = t; });
  return row;
})();

export const PAYMENT_HEADERS = [
  'Sub Order No', 'Order Date', 'Dispatch Date', 'Product Name', 'Supplier SKU', 'Catalog ID', 'Order source', 'Live Order Status', 'Product GST %',
  'Listing Price (Incl. taxes)', 'Quantity', 'Transaction ID', 'Payment Date', 'Final Settlement Amount', 'Price Type',
  'Total Sale Amount (Incl. Shipping & GST)', 'Total Sale Return Amount (Incl. Shipping & GST)', 'Fixed Fee (Incl. GST)',
  'Warehousing fee (inc Gst)', 'Return premium (incl GST)', 'Return premium (incl GST) of Return', 'Meesho Commission Percentage',
  'Meesho Commission (Incl. GST)', 'Meesho gold platform fee (Incl. GST)', 'Meesho mall platform fee (Incl. GST)', 'Fixed Fee (Incl. GST)',
  'Warehousing fee (Incl. GST)', 'Return Shipping Charge (Incl. GST)', 'GST Compensation (PRP Shipping)', 'Shipping Charge (Incl. GST)',
  'Other Support Service Charges (Excl. GST)', 'Waivers (Excl. GST)', 'Net Other Support Service Charges (Excl. GST)',
  'GST on Net Other Support Service Charges', 'TCS', 'TDS Rate %', 'TDS', 'Compensation', 'Claims', 'Recovery', 'Compensation Reason',
  'Claims Reason', 'Recovery Reason',
];

/** The row-3 legend as exported: Meesho's own labels, an empty first cell. */
export const PAYMENT_LEGEND = (() => {
  const row = Array(43).fill(null);
  Object.assign(row, {
    6: 'Track which orders came from ads', 8: 'A', 13: '(B + C + G + H + I + L + Q + R + S + T + U + V + W + Y + AA + AD + AF + AX)', 14: '',
    15: 'B', 16: 'C', 17: 'AD', 18: 'AF', 19: 'U', 20: 'V', 21: 'F', 22: 'G = - (B + C) * F', 23: 'AX', 24: 'AA', 25: 'AC', 26: 'AG', 27: 'H',
    28: 'W', 29: 'I', 30: 'J', 31: 'K', 32: 'L = J + K', 33: 'P = L * 18 / 100', 34: 'Q = - 1% of (B + C + U + V) / (1 + A)', 35: 'X',
    36: 'T = - X% of (B + C + U + V) / (1 + A)', 37: 'R', 38: 'Y', 39: 'S',
  });
  return row;
})();

// Excel letter -> field name, written out from docs/MEESHO_RECONCILIATION.md section 3.
const LETTER_FIELDS = {
  A: 'suborder_no', B: 'order_datetime', C: 'dispatch_date', D: 'product_name', E: 'supplier_sku', F: 'catalog_id', G: 'order_source',
  H: 'live_order_status', I: 'product_gst_pct', J: 'listing_price_incl_tax', K: 'quantity', L: 'transaction_id', M: 'payment_date',
  N: 'final_settlement_amount', O: 'price_type', P: 'sale_amount', Q: 'sale_return_amount', R: 'revenue_fixed_fee', S: 'revenue_warehousing_fee',
  T: 'return_premium', U: 'return_premium_reversal', V: 'commission_pct', W: 'commission_fee', X: 'gold_platform_fee', Y: 'mall_platform_fee',
  Z: 'deduction_fixed_fee', AA: 'deduction_warehousing_fee', AB: 'return_shipping_charge', AC: 'gst_compensation_prp_shipping',
  AD: 'shipping_charge', AE: 'other_support_service_charge', AF: 'waiver', AG: 'net_other_support_service_charge',
  AH: 'gst_on_net_support_service_charge', AI: 'tcs', AJ: 'tds_rate_pct', AK: 'tds', AL: 'compensation', AM: 'claims', AN: 'recovery',
  AO: 'compensation_reason', AP: 'claims_reason', AQ: 'recovery_reason',
};
export const PAYMENT_FIELD_ORDER = Object.values(LETTER_FIELDS);
// The printed formula in Excel letters (N = ...), and the columns that are NOT part of it.
export const FORMULA_LETTERS = ['P', 'Q', 'W', 'AB', 'AD', 'AG', 'AI', 'AL', 'AN', 'AK', 'T', 'U', 'AC', 'AM', 'Y', 'R', 'S', 'X'];
export const OUTSIDE_FORMULA_LETTERS = ['Z', 'AA', 'AE', 'AF', 'AH'];
const MONEY_LETTERS = Object.keys(LETTER_FIELDS).filter(l => !['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'K', 'L', 'M', 'O', 'V', 'AJ', 'AO', 'AP', 'AQ'].includes(l));

const cents = text => Math.round(Number(text) * 100);
const asText = c => `${c < 0 ? '-' : ''}${Math.floor(Math.abs(c) / 100)}.${String(Math.abs(c) % 100).padStart(2, '0')}`.replace(/(\.\d)0$/, '$1');

/**
 * One Order Payments data row, every cell TEXT like the real export. `o` is keyed by field name.
 * final_settlement_amount defaults to the printed formula of the money cells, so a row balances unless a test says otherwise.
 */
export function paymentRow(o = {}) {
  const f = {};
  for (const l of MONEY_LETTERS) f[LETTER_FIELDS[l]] = '0.0';
  Object.assign(f, {
    suborder_no: sub(1), order_datetime: '2026-07-30 01:19:29', dispatch_date: '2026-08-01', product_name: 'Test Kurti', supplier_sku: 'SKU-1',
    catalog_id: '270120248', order_source: '', live_order_status: 'Delivered', product_gst_pct: '5', listing_price_incl_tax: '420', quantity: '1',
    transaction_id: 'TXN0000000001', payment_date: '2026-08-03', price_type: '', compensation_reason: '', claims_reason: '', recovery_reason: '',
    commission_pct: '0.0', tds_rate_pct: '1.0',
    sale_amount: '400.0', sale_return_amount: '0.0', commission_fee: '-20.0', shipping_charge: '-10.0', ...o,
  });
  if (!('final_settlement_amount' in o)) {
    f.final_settlement_amount = asText(FORMULA_LETTERS.reduce((t, l) => t + cents(f[LETTER_FIELDS[l]]), 0));
  }
  return PAYMENT_FIELD_ORDER.map(name => f[name]);
}

const padTo = (row, n) => [...row, ...Array(Math.max(0, n - row.length)).fill(null)];

export function adsRow(o = {}) {
  const v = { duration: '2026-08-03', date: '2026-08-03', campaign: '12345678', cost: '100.0', credits: '0', incl: '-100.0', gst: '-18.0', total: '-118.0', ...o };
  return [v.duration, v.date, v.campaign, v.cost, v.credits, v.incl, v.gst, v.total];
}

export const referralRow = (o = {}) => {
  const v = { id: 'RW1', date: '2026-08-04', store: 'Store', reason: 'Referral', net: '50.0', taxes: '-5.0', ...o };
  return [v.id, v.date, v.store, v.reason, v.net, v.taxes];
};

export const compensationRow = (o = {}) => {
  const v = { date: '2026-08-05', program: 'SELLER_INSIGHTS', reason: 'Recovery for sellers', amount: '-1768.82', ...o };
  return padTo([v.date, v.program, v.reason, v.amount], 6);
};

export const ADS_HEADERS = ['Deduction Duration', 'Deduction Date', 'Campaign ID', 'Ad Cost', 'Credits / Waivers / Discounts', 'Ad Cost incl. Credits/Waivers/Discounts', 'GST', 'Total Ads Cost'];
export const REFERRAL_HEADERS = ['Reward Id', 'Payment Date', 'Store Name', 'Reason', 'Net Referral Amount', 'Taxes (GST/TDS)'];
export const COMPENSATION_HEADERS = ['Date', 'Program Name', 'Reason', 'Amount (inc GST) INR'];

/**
 * A full payment workbook as sheet-name -> rows, in the shape of the real export (merged group row, legend row,
 * blank row 3 on the small sheets, the "No data" sentinel on an empty Referral sheet, no legend on Compensation).
 */
export function paymentSheets({ postings = [paymentRow()], ads = [adsRow()], referral = null, compensation = [compensationRow()], legend = true } = {}) {
  return {
    Disclaimer: [['The amounts provided here are estimated. This is a synthetic disclaimer.']],
    'Order Payments': [PAYMENT_GROUP_ROW, PAYMENT_HEADERS, ...(legend ? [PAYMENT_LEGEND] : []), ...postings],
    'Ads Cost': [padTo(['Ads Cost'], 8), ADS_HEADERS, [null, null, null, 'A', 'B', '(A + B)', null, null], ...ads],
    'Referral Payments': [padTo(['Referral Payments'], 6), REFERRAL_HEADERS, Array(6).fill(null),
      ...(referral ?? [padTo(['No data is available for these dates.'], 6)])],
    'Compensation and Recovery': [padTo(['Platform Recovery & Compensation'], 6), padTo(COMPENSATION_HEADERS, 6), Array(6).fill(null), ...compensation],
  };
}

/** An in-memory .xlsx (Buffer) from sheet-name -> rows. Strings stay text cells, numbers numeric cells, null leaves the cell empty. */
export function workbookBuffer(sheetsByName) {
  const wb = XLSX.utils.book_new();
  for (const [name, rows] of Object.entries(sheetsByName)) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name);
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

/** The options the importer must use so dates arrive as serials and cells keep their types. */
export const POSITIONAL_OPTIONS = { read: { cellDates: false, raw: true }, json: { header: 1, defval: null, blankrows: true, raw: true } };
