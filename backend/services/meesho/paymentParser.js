// Meesho "Payment" workbook: Disclaimer, Order Payments, Ads Cost, Referral Payments, Compensation and Recovery.
// Every cell on the payment sheets is TEXT, and the Order Payments sheet repeats header names ("Fixed Fee",
// "Warehousing fee"), so fields are assigned by POSITION (Excel column letters below), never by header text.
import { scanSheet, makeWarnings, periodOf, sha1, moneyCell, pctCell, wholeNumber, optionalDate, PARSER_VERSION } from './common.js';
import { normalizeId, normalizeSuborder, textOf, isBlank, MAX_ID_LENGTH } from './ids.js';
import { parseSourceDate } from './dates.js';
import { normalizeHeader } from './headers.js';
import { normalizeLiveStatus } from './status.js';
import { fromUnits, toUnits, TOLERANCE_UNITS } from './decimal.js';

export const ORDER_PAYMENT_HEADERS = [
  'Sub Order No', 'Order Date', 'Dispatch Date', 'Product Name', 'Supplier SKU', 'Catalog ID', 'Order source', 'Live Order Status',
  'Product GST %', 'Listing Price (Incl. taxes)', 'Quantity', 'Transaction ID', 'Payment Date', 'Final Settlement Amount', 'Price Type',
  'Total Sale Amount (Incl. Shipping & GST)', 'Total Sale Return Amount (Incl. Shipping & GST)', 'Fixed Fee (Incl. GST)',
  'Warehousing fee (inc Gst)', 'Return premium (incl GST)', 'Return premium (incl GST) of Return', 'Meesho Commission Percentage',
  'Meesho Commission (Incl. GST)', 'Meesho gold platform fee (Incl. GST)', 'Meesho mall platform fee (Incl. GST)', 'Fixed Fee (Incl. GST)',
  'Warehousing fee (Incl. GST)', 'Return Shipping Charge (Incl. GST)', 'GST Compensation (PRP Shipping)', 'Shipping Charge (Incl. GST)',
  'Other Support Service Charges (Excl. GST)', 'Waivers (Excl. GST)', 'Net Other Support Service Charges (Excl. GST)',
  'GST on Net Other Support Service Charges', 'TCS', 'TDS Rate %', 'TDS', 'Compensation', 'Claims', 'Recovery', 'Compensation Reason',
  'Claims Reason', 'Recovery Reason',
];

/** Row 1 group headings and the column each starts at (a mismatch is a warning: fields come from the positions). */
const GROUP_HEADINGS = [
  ['Order Related Details', 0], ['Payment Details', 11], ['Revenue Details', 14], ['Deductions', 21], ['Other Charges', 30],
  ['TCS & TDS', 34], ['Recovery, Claims and Compensation Details', 37],
];

/** Excel column A..AQ -> [field, kind]. kind: suborder | id | text | date | datetime | int | money | pct. */
export const ORDER_PAYMENT_FIELDS = [
  ['suborder_no', 'suborder'], ['order_datetime', 'datetime'], ['dispatch_date', 'date'], ['product_name', 'text'], ['supplier_sku', 'id'],
  ['catalog_id', 'id'], ['order_source', 'text'], ['live_order_status', 'text'], ['product_gst_pct', 'pct'],
  ['listing_price_incl_tax', 'money'], ['quantity', 'int'], ['transaction_id', 'id'], ['payment_date', 'date'],
  ['final_settlement_amount', 'money'], ['price_type', 'text'], ['sale_amount', 'money'], ['sale_return_amount', 'money'],
  ['revenue_fixed_fee', 'money'], ['revenue_warehousing_fee', 'money'], ['return_premium', 'money'], ['return_premium_reversal', 'money'],
  ['commission_pct', 'pct'], ['commission_fee', 'money'], ['gold_platform_fee', 'money'], ['mall_platform_fee', 'money'],
  ['deduction_fixed_fee', 'money'], ['deduction_warehousing_fee', 'money'], ['return_shipping_charge', 'money'],
  ['gst_compensation_prp_shipping', 'money'], ['shipping_charge', 'money'], ['other_support_service_charge', 'money'], ['waiver', 'money'],
  ['net_other_support_service_charge', 'money'], ['gst_on_net_support_service_charge', 'money'], ['tcs', 'money'],
  ['tds_rate_pct', 'pct'], ['tds', 'money'], ['compensation', 'money'], ['claims', 'money'], ['recovery', 'money'],
  ['compensation_reason', 'text'], ['claims_reason', 'text'], ['recovery_reason', 'text'],
];

export const ORDER_PAYMENT_MONEY_FIELDS = ORDER_PAYMENT_FIELDS.filter(([, kind]) => kind === 'money').map(([name]) => name);

/** N = P+Q+W+AB+AD+AG+AI+AL+AN+AK+T+U+AC+AM+Y+R+S+X (the printed formula). Z, AA, AE, AF, AH are stored but not in it. */
export const SETTLEMENT_FORMULA_FIELDS = [
  'sale_amount', 'sale_return_amount', 'commission_fee', 'return_shipping_charge', 'shipping_charge', 'net_other_support_service_charge',
  'tcs', 'compensation', 'recovery', 'tds', 'return_premium', 'return_premium_reversal', 'gst_compensation_prp_shipping', 'claims',
  'mall_platform_fee', 'revenue_fixed_fee', 'revenue_warehousing_fee', 'gold_platform_fee',
];

const REQUIRED = new Set(['transaction_id', 'payment_date', 'final_settlement_amount']);

function buildPosting(c, rowNo, warn) {
  const row = {};
  for (let i = 0; i < ORDER_PAYMENT_FIELDS.length; i++) {
    const [name, kind] = ORDER_PAYMENT_FIELDS[i];
    const cell = c[i];
    let value = null;
    switch (kind) {
      case 'suborder': {
        const s = normalizeSuborder(cell);
        if (!s.ok) return { reject: s.reason };
        value = s.value;
        break;
      }
      case 'id': {
        const id = normalizeId(cell);
        if (!id.ok) return { reject: `${id.reason}:${name}` };
        value = id.value;
        break;
      }
      case 'date': {
        const d = REQUIRED.has(name) ? parseSourceDate(cell) : optionalDate(cell, name, warn, rowNo);
        if (!d && !isBlank(cell) && REQUIRED.has(name)) return { reject: `invalid_date:${name}` };
        value = d ? d.date : null;
        break;
      }
      case 'datetime': {
        const d = optionalDate(cell, name, warn, rowNo);
        value = d ? `${d.date} ${d.time ?? '00:00:00'}` : null;
        break;
      }
      case 'int':
        if (!isBlank(cell)) {
          value = wholeNumber(cell, 0);
          if (value === null) return { reject: `invalid_quantity:${name}` };
        }
        break;
      case 'money':
      case 'pct': {
        const m = kind === 'pct' ? pctCell(cell, name, warn, rowNo) : moneyCell(cell, name, warn, rowNo);
        if (m.error) return { reject: m.error };
        value = m.value;
        break;
      }
      default:
        value = textOf(cell);
    }
    if (value === null && REQUIRED.has(name)) return { reject: `missing:${name}` };
    row[name] = value;
  }

  const live = normalizeLiveStatus(row.live_order_status);
  if (!live.known) warn.add('unknown_live_status', 'A live order status outside the known list was kept as UNKNOWN.', rowNo, row.live_order_status);
  row.live_order_status_norm = live.code;

  let calculated = 0n;
  for (const f of SETTLEMENT_FORMULA_FIELDS) if (row[f] !== null) calculated += toUnits(row[f]);
  const residual = toUnits(row.final_settlement_amount) - calculated;
  row.calculated_settlement = fromUnits(calculated);
  row.settlement_residual = fromUnits(residual);
  row.residual_over_tolerance = (residual < 0n ? -residual : residual) > TOLERANCE_UNITS;
  if (row.residual_over_tolerance) warn.add('residual_over_tolerance', 'Final Settlement Amount differs from the printed formula by more than 0.01.', rowNo);
  return { row };
}

const ADS_HEADERS = [
  'Deduction Duration', 'Deduction Date', 'Campaign ID', 'Ad Cost', 'Credits / Waivers / Discounts',
  'Ad Cost incl. Credits/Waivers/Discounts', 'GST', 'Total Ads Cost',
];
const REFERRAL_HEADERS = ['Reward Id', 'Payment Date', 'Store Name', 'Reason', 'Net Referral Amount', 'Taxes (GST/TDS)'];
const COMPENSATION_HEADERS = ['Date', 'Program Name', 'Reason', 'Amount (inc GST) INR'];

/** A single date, or 'date to date' / 'date - date' (space-surrounded dash); anything else leaves both null. */
function parseDuration(text) {
  if (text.length > 60) return [null, null]; // no real duration is this long; keeps the split below linear
  const one = parseSourceDate(text);
  if (one) return [one.date, one.date];
  const parts = text.split(/\s+(?:to|-|–)\s+/i);
  if (parts.length === 2) {
    const a = parseSourceDate(parts[0]);
    const b = parseSourceDate(parts[1]);
    if (a && b && a.date <= b.date) return [a.date, b.date];
  }
  return [null, null];
}

function buildAds(c, rowNo, warn) {
  const duration = textOf(c[0]);
  if (duration === null) return { reject: 'missing:deduction_duration' };
  if (duration.length > MAX_ID_LENGTH) return { reject: 'too_long:deduction_duration' };
  const date = parseSourceDate(c[1]);
  if (!date) return { reject: isBlank(c[1]) ? 'missing:deduction_date' : 'invalid_date:deduction_date' };
  const campaign = normalizeId(c[2]);
  if (!campaign.ok) return { reject: `${campaign.reason}:campaign_id` };
  if (campaign.value === null) return { reject: 'missing:campaign_id' };
  const money = {};
  for (const [field, cell] of [['ad_cost', c[3]], ['credits_waivers_discounts', c[4]], ['ad_cost_incl_credits', c[5]], ['gst', c[6]], ['total_ads_cost', c[7]]]) {
    const m = moneyCell(cell, field, warn, rowNo);
    if (m.error) return { reject: m.error };
    money[field] = m.value;
  }
  if (money.total_ads_cost === null) return { reject: 'missing:total_ads_cost' };
  if (money.ad_cost_incl_credits !== null && money.gst !== null) {
    const gap = toUnits(money.total_ads_cost) - toUnits(money.ad_cost_incl_credits) - toUnits(money.gst);
    if ((gap < 0n ? -gap : gap) > TOLERANCE_UNITS) warn.add('ads_total_mismatch', 'Total Ads Cost differs from Ad Cost incl. credits plus GST by more than 0.01 (the total is kept as exported).', rowNo);
  }
  const [start, end] = parseDuration(duration);
  return {
    row: {
      deduction_duration_raw: duration, duration_start: start, duration_end: end, deduction_date: date.date, campaign_id: campaign.value, ...money,
    },
  };
}

function buildReferral(c, rowNo, warn) {
  const reward = normalizeId(c[0]);
  if (!reward.ok) return { reject: `${reward.reason}:reward_id` };
  if (reward.value === null) return { reject: 'missing:reward_id' };
  const date = parseSourceDate(c[1]);
  if (!date) return { reject: isBlank(c[1]) ? 'missing:payment_date' : 'invalid_date:payment_date' };
  const net = moneyCell(c[4], 'net_referral_amount', warn, rowNo);
  if (net.error) return { reject: net.error };
  if (net.value === null) return { reject: 'missing:net_referral_amount' };
  const taxes = moneyCell(c[5], 'taxes_gst_tds', warn, rowNo);
  if (taxes.error) return { reject: taxes.error };
  return {
    row: {
      reward_id: reward.value, payment_date: date.date, store_name: textOf(c[2]), reason: textOf(c[3]),
      net_referral_amount: net.value, taxes_gst_tds: taxes.value,
    },
  };
}

function buildCompensation(c, rowNo, warn) {
  const date = parseSourceDate(c[0]);
  if (!date) return { reject: isBlank(c[0]) ? 'missing:entry_date' : 'invalid_date:entry_date' };
  const program = textOf(c[1]);
  if (program === null) return { reject: 'missing:program_name' };
  if (program.length > MAX_ID_LENGTH) return { reject: 'too_long:program_name' };
  const amount = moneyCell(c[3], 'amount', warn, rowNo);
  if (amount.error) return { reject: amount.error };
  if (amount.value === null) return { reject: 'missing:amount' };
  const reason = textOf(c[2]);
  return {
    row: {
      entry_date: date.date, program_name: program, reason, reason_hash: sha1((reason ?? '').toLowerCase().replace(/\s+/g, ' ').trim()),
      amount: amount.value,
    },
  };
}

/** Natural keys for classifyInFile (the merge step keys the same way). */
export const postingKey = r => `${r.transaction_id}|${r.suborder_no}`;
export const adsKey = r => `${r.deduction_duration_raw}|${r.deduction_date}|${r.campaign_id}`;
export const referralKey = r => `${r.reward_id}|${r.payment_date}`;
export const compensationKey = r => `${r.entry_date}|${r.program_name}|${r.reason_hash}`;

const sheetKey = name => String(name ?? '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
const looseHeading = s => normalizeHeader(s).replace(/[^a-z0-9]+/g, ' ').trim();

function checkGroupHeadings(rows, headerIndex, warn) {
  const groups = rows[headerIndex - 1];
  const wrong = GROUP_HEADINGS.filter(([name, col]) => looseHeading(Array.isArray(groups) ? groups[col] : null) !== looseHeading(name));
  if (wrong.length) warn.add('group_heading_mismatch', `Order Payments: the group headings above the columns differ from the expected ones (${wrong.map(([n]) => n).join(', ')}); fields were read by position.`);
}

/** The payment_date of a transaction must be one value: the majority wins (ties: the earliest), the other rows are quarantined. */
function enforceTransactionDates(sheet, rows, firstRow) {
  const counts = new Map();
  for (const r of sheet.rows) {
    const byDate = counts.get(r.transaction_id) ?? new Map();
    byDate.set(r.payment_date, (byDate.get(r.payment_date) ?? 0) + 1);
    counts.set(r.transaction_id, byDate);
  }
  const winner = new Map();
  for (const [txn, byDate] of counts) {
    winner.set(txn, [...byDate].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0][0]);
  }
  const keep = [];
  for (const r of sheet.rows) {
    if (r.payment_date === winner.get(r.transaction_id)) keep.push(r);
    else sheet.rejects.push({ sheet: 'Order Payments', row: r._row, reason: 'transaction_date_mismatch', raw: rows[r._row - firstRow] });
  }
  if (keep.length !== sheet.rows.length) {
    sheet.rows = keep;
    sheet.rejects.sort((a, b) => a.row - b.row);
  }
}

const SHEETS = [
  { key: 'order payments', name: 'Order Payments', label: 'Meesho Payment file, sheet "Order Payments"', headers: ORDER_PAYMENT_HEADERS, build: buildPosting, legendMinCells: 5, required: true, periodField: 'payment_date', onHeader: checkGroupHeadings },
  { key: 'ads cost', name: 'Ads Cost', label: 'Meesho Payment file, sheet "Ads Cost"', headers: ADS_HEADERS, build: buildAds, legendMinCells: 2, required: false, periodField: 'deduction_date' },
  { key: 'referral payments', name: 'Referral Payments', label: 'Meesho Payment file, sheet "Referral Payments"', headers: REFERRAL_HEADERS, build: buildReferral, legendMinCells: 2, required: false, periodField: 'payment_date' },
  { key: 'compensation and recovery', name: 'Compensation and Recovery', label: 'Meesho Payment file, sheet "Compensation and Recovery"', headers: COMPENSATION_HEADERS, build: buildCompensation, legendMinCells: 2, required: false, periodField: 'entry_date' },
];

const emptySheet = (status, warnings = []) => ({
  status, headerRow: null, dataRows: 0, rows: [], rejects: [], warnings, skipped: { blank: 0, legend: 0, sentinel: 0 },
});
const oneWarning = (code, message) => [{ code, message, count: 1, rows: [], values: [] }];

/**
 * @param {Record<string, unknown[][]>} sheetsByName positional rows per sheet (sheet names matched case/space-insensitively)
 * @param {{ firstRow?: number }} [opts]
 */
export function parsePaymentWorkbook(sheetsByName, { firstRow = 1 } = {}) {
  const names = Object.keys(sheetsByName ?? {});
  const byKey = new Map();
  const unknownNames = [];
  for (const n of names) {
    const k = sheetKey(n);
    if ((k === 'disclaimer' || SHEETS.some(s => s.key === k)) && !byKey.has(k)) byKey.set(k, n);
    else unknownNames.push(n);
  }

  const sheets = {};
  const blocking = [];
  const meta = { disclaimer: null };

  const disclaimerRows = sheetsByName?.[byKey.get('disclaimer')];
  if (disclaimerRows !== undefined) {
    const text = (disclaimerRows ?? []).flat().map(textOf).find(t => t !== null) ?? null;
    meta.disclaimer = text;
    sheets.Disclaimer = { ...emptySheet(text === null ? 'empty' : 'ok'), sourceName: byKey.get('disclaimer') };
  }

  let periodStart = null;
  let periodEnd = null;
  for (const spec of SHEETS) {
    const source = byKey.get(spec.key);
    if (source === undefined) {
      sheets[spec.name] = emptySheet('missing', oneWarning('missing_sheet', `The sheet "${spec.name}" is not in the workbook.`));
      if (spec.required) blocking.push(`Meesho Payment file: the sheet "${spec.name}" is missing (found: ${names.join(', ') || 'no sheets'}). Upload the Payment workbook exactly as downloaded from the Meesho portal.`);
      continue;
    }
    const rows = sheetsByName[source];
    const { blocking: problem, ...sheet } = scanSheet({
      sheet: spec.name, label: spec.label, headers: spec.headers, rows, firstRow, legendMinCells: spec.legendMinCells,
      required: spec.required, build: spec.build, onHeader: spec.onHeader,
    });
    if (spec.name === 'Order Payments' && !problem) enforceTransactionDates(sheet, rows, firstRow);
    if (problem) blocking.push(problem);
    const { start, end } = periodOf(sheet.rows, spec.periodField);
    sheets[spec.name] = { ...sheet, sourceName: source, periodStart: start, periodEnd: end };
    if (start !== null && (periodStart === null || start < periodStart)) periodStart = start;
    if (end !== null && (periodEnd === null || end > periodEnd)) periodEnd = end;
  }

  for (const n of unknownNames) {
    sheets[n] = emptySheet('unknown', oneWarning('unknown_sheet', `The sheet "${n}" is not part of the Meesho payment workbook and was ignored.`));
  }
  meta.unknownSheets = unknownNames;
  return { dataset: 'payment', parserVersion: PARSER_VERSION, sheets, periodStart, periodEnd, meta, blocking };
}

const sumUnits = (rows, field) => fromUnits(rows.reduce((t, r) => (r[field] === null ? t : t + toUnits(r[field])), 0n));

/** Exact control totals (canonical decimal strings) of a parsePaymentWorkbook result, per component. */
export function summarizePayment(parsed) {
  const postings = parsed.sheets['Order Payments']?.rows ?? [];
  const totals = {};
  for (const f of ORDER_PAYMENT_MONEY_FIELDS) totals[f] = sumUnits(postings, f);
  let residual = 0n;
  let maxAbs = 0n;
  let over = 0;
  for (const r of postings) {
    const u = toUnits(r.settlement_residual);
    residual += u;
    const abs = u < 0n ? -u : u;
    if (abs > maxAbs) maxAbs = abs;
    if (r.residual_over_tolerance) over++;
  }
  const ads = parsed.sheets['Ads Cost']?.rows ?? [];
  const referral = parsed.sheets['Referral Payments']?.rows ?? [];
  const compensation = parsed.sheets['Compensation and Recovery']?.rows ?? [];
  return {
    orderPayments: {
      rows: postings.length,
      suborders: new Set(postings.map(r => r.suborder_no)).size,
      transactions: new Set(postings.map(r => r.transaction_id)).size,
      totals,
      calculatedSettlement: sumUnits(postings, 'calculated_settlement'),
      residualTotal: fromUnits(residual),
      maxAbsResidual: fromUnits(maxAbs),
      rowsOverTolerance: over,
    },
    ads: {
      rows: ads.length,
      ad_cost: sumUnits(ads, 'ad_cost'),
      credits_waivers_discounts: sumUnits(ads, 'credits_waivers_discounts'),
      ad_cost_incl_credits: sumUnits(ads, 'ad_cost_incl_credits'),
      gst: sumUnits(ads, 'gst'),
      total_ads_cost: sumUnits(ads, 'total_ads_cost'),
    },
    referral: { rows: referral.length, net_referral_amount: sumUnits(referral, 'net_referral_amount'), taxes_gst_tds: sumUnits(referral, 'taxes_gst_tds') },
    compensation: { rows: compensation.length, amount: sumUnits(compensation, 'amount') },
  };
}
