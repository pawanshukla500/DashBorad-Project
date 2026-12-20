// Meesho "Return" export (Sheet1, headers on row 1) -> canonical return-event rows.
// The suborder (text) is the only link to orders and payments. The file's "Order Number" is a float Excel
// rounded, so it is kept as raw text plus its cell type and never joined. "S No" is a row counter of that
// export: audit only, outside the identity and the fingerprint.
import { sha1, optionalDate, wholeNumber } from './common.js';
import { parseNamedWorkbook } from './workbook.js';
import { normalizeId, normalizeSuborder, parentOrderId, textOf, isBlank, MAX_ID_LENGTH } from './ids.js';
import { parseDecimal } from './decimal.js';
import { parseSourceDate } from './dates.js';
import { KNOWN_SUBTYPES, normalizeReturnStatus, normalizeReturnType, normalizeSubtype } from './status.js';

export const RETURN_SHEET = 'Sheet1';

export const RETURN_HEADERS = [
  'S No', 'Product Name', 'SKU', 'Variation', 'Meesho PID', 'Category', 'Qty', 'Order Number', 'Suborder Number', 'Dispatch Date',
  'Return Created Date', 'Type of Return', 'Sub Type', 'Expected Delivery Date', 'Courier Partner', 'AWB Number', 'Status', 'Attempt',
  'Tracking Link', 'Return Price Type', 'Return Reason', 'Detailed Return Reason',
];

export const RETURN_HEADER_ALIASES = {
  'S No': ['S. No', 'SNo', 'Sr No', 'Serial No'],
  'Product Name': ['Product name'],
  SKU: ['Supplier SKU', 'Sku'],
  Qty: ['Quantity', 'QTY'],
  'Order Number': ['Order No', 'Order Id', 'Order ID'],
  'Suborder Number': ['Sub Order No', 'Sub Order Number', 'Suborder No', 'Suborder'],
  'Dispatch Date': ['Dispatched Date'],
  'Return Created Date': ['Return Date', 'Return created date'],
  'Type of Return': ['Return Type', 'Type Of Return'],
  'Sub Type': ['Subtype', 'Return Sub Type'],
  'Expected Delivery Date': ['Expected Date'],
  'Courier Partner': ['Courier'],
  'AWB Number': ['AWB', 'Tracking ID', 'Tracking Id'],
  Status: ['Return Status'],
  'Tracking Link': ['Tracking URL', 'Tracking Url'],
  'Return Reason': ['Reason'],
  'Detailed Return Reason': ['Detailed Reason', 'Return Sub Reason'],
};

export const RETURN_REQUIRED_HEADERS = ['Suborder Number', 'Qty', 'Return Created Date', 'Type of Return'];

/** return_event_id = 'mre_' + sha1(suborder|return_created_date|type_norm|subtype_norm). */
export const returnEventId = (suborder, createdDate, type, subtype) => `mre_${sha1(`${suborder}|${createdDate}|${type}|${subtype ?? ''}`)}`;

const cellType = cell => (isBlank(cell) ? 'blank' : typeof cell === 'number' ? 'number' : 'string');

/** Digits (6 or more) at the end of the link path, ignoring a query, a fragment and trailing slashes. Scanned by hand: linear. */
function trailingDigits(link) {
  const path = link.split(/[?#]/, 1)[0];
  let end = path.length;
  while (end > 0 && path.charCodeAt(end - 1) === 47) end--;
  let start = end;
  while (start > 0 && path.charCodeAt(start - 1) >= 48 && path.charCodeAt(start - 1) <= 57) start--;
  return end - start >= 6 ? path.slice(start, end) : null;
}

/**
 * An AWB typed as a number is held by Excel to 15 significant digits, so a long numeric AWB is not trustworthy;
 * the digits at the end of the tracking link are offered as a candidate but never substituted.
 * confidence: 'exact' | 'link_mismatch' | 'imprecise_numeric' | 'missing'
 */
export function awbFields(awbCell, linkCell) {
  const link = textOf(linkCell);
  const candidate = link === null ? null : trailingDigits(link);
  const raw = textOf(awbCell);
  const type = cellType(awbCell);
  let confidence;
  if (raw === null) confidence = 'missing';
  else if (type === 'number') {
    if (candidate !== null && raw === candidate) confidence = 'exact';
    else if (!Number.isInteger(awbCell) || raw.length >= 16) confidence = 'imprecise_numeric';
    else confidence = candidate === null ? 'exact' : 'link_mismatch';
  } else {
    confidence = candidate !== null && raw !== candidate && !raw.endsWith(candidate) ? 'link_mismatch' : 'exact';
  }
  return { awb_raw: raw, awb_cell_type: type, awb_display: raw, awb_link_candidate: candidate, awb_confidence: confidence };
}

/** { value } (null when empty or garbled, the latter counted) or { reject } for a whole number beyond PostgreSQL INT. */
function parseAttempt(cell, warn, rowNo) {
  if (isBlank(cell)) return { value: null };
  if (typeof cell === 'string' && /^(na|n\/a|null)$/i.test(cell.trim())) return { value: null };
  const n = wholeNumber(cell, 0);
  if (n === null) {
    if (/^\d+$/.test(parseDecimal(cell).value ?? '')) return { reject: 'out_of_range:attempt' };
    warn.add('invalid_attempt', 'An attempt count that is not a whole number was left empty.', rowNo, textOf(cell));
  }
  return { value: n };
}

function buildReturn(c, rowNo, warn) {
  const sub = normalizeSuborder(c[8]);
  if (!sub.ok) return { reject: sub.reason };
  const quantity = wholeNumber(c[6]);
  if (quantity === null) return { reject: 'invalid_quantity' };
  const created = parseSourceDate(c[10]);
  if (!created) return { reject: isBlank(c[10]) ? 'missing:return_created_date' : 'invalid_date:return_created_date' };
  const type = normalizeReturnType(c[11]);
  if (type === null) return { reject: isBlank(c[11]) ? 'missing:return_type' : 'unknown_return_type' };
  const sku = normalizeId(c[2]);
  if (!sku.ok) return { reject: `${sku.reason}:sku` };

  const attempt = parseAttempt(c[17], warn, rowNo);
  if (attempt.reject) return attempt;
  const awb = awbFields(c[15], c[18]);
  if (awb.awb_raw !== null && awb.awb_raw.length > MAX_ID_LENGTH) return { reject: 'too_long:awb_raw' };

  const subtype = normalizeSubtype(c[12]);
  if (subtype !== null && !KNOWN_SUBTYPES.has(subtype)) warn.add('unknown_return_subtype', 'A return sub type outside the known list was kept as written.', rowNo, subtype);
  const status = normalizeReturnStatus(c[16]);
  if (!status.known) warn.add('unknown_return_status', 'A return status other than Delivered was kept in lower case.', rowNo, textOf(c[16]));

  return {
    row: {
      return_event_id: returnEventId(sub.value, created.date, type, subtype),
      suborder_no: sub.value,
      parent_order_id: parentOrderId(sub.value),
      source_serial: textOf(c[0]),
      product_name: textOf(c[1]),
      sku: sku.value,
      variation: textOf(c[3]),
      meesho_pid: textOf(c[4]),
      category: textOf(c[5]),
      quantity,
      order_number_raw: textOf(c[7]),
      order_number_cell_type: cellType(c[7]),
      dispatch_date: optionalDate(c[9], 'dispatch_date', warn, rowNo)?.date ?? null,
      return_created_date: created.date,
      return_type_raw: textOf(c[11]),
      return_type: type,
      sub_type_raw: textOf(c[12]),
      sub_type: subtype,
      expected_delivery_date: optionalDate(c[13], 'expected_delivery_date', warn, rowNo)?.date ?? null,
      courier_partner: textOf(c[14]),
      ...awb,
      status_raw: textOf(c[16]),
      status: status.code,
      attempt: attempt.value,
      tracking_link: textOf(c[18]),
      return_price_type: textOf(c[19]),
      return_reason: textOf(c[20]),
      detailed_return_reason: textOf(c[21]),
    },
  };
}

/**
 * @param {unknown[][]|Record<string, unknown[][]>} input rows of one sheet, or every sheet of a workbook
 * @param {{ firstRow?: number }} [opts]
 */
export function parseReturnRows(input, { firstRow = 1 } = {}) {
  return parseNamedWorkbook({
    dataset: 'returns', defaultSheet: RETURN_SHEET, label: 'Meesho Return file', headers: RETURN_HEADERS,
    aliases: RETURN_HEADER_ALIASES, required: RETURN_REQUIRED_HEADERS, periodField: 'return_created_date',
    build: buildReturn, omit: ['source_serial'], input, firstRow,
  });
}

export const parseReturnWorkbook = parseReturnRows;
