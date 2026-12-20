// Shared plumbing of the Meesho parsers: row fingerprints, warning aggregation, the single table scanner
// (header validation, blank/legend/sentinel skipping, per-row build) and the in-file duplicate classifier.
import { createHash } from 'node:crypto';
import { findHeaderRow, headerError } from './headers.js';
import { isBlank } from './ids.js';
import { parseDecimal, toUnits, fromUnits } from './decimal.js';
import { parseSourceDate } from './dates.js';

export const PARSER_VERSION = 'meesho-2026.12.2';

export const sha1 = text => createHash('sha1').update(text).digest('hex');

/** sha256 of the key-sorted business fields (underscore fields and `omit` are not part of the identity of the data). */
export function fingerprint(row, omit = []) {
  const keys = Object.keys(row).filter(k => k[0] !== '_' && !omit.includes(k)).sort();
  return createHash('sha256').update(JSON.stringify(keys.map(k => [k, row[k]]))).digest('hex');
}

/** Aggregated warnings: one entry per code with a count, the first 10 physical rows and the first 10 distinct values. */
export function makeWarnings() {
  const byCode = new Map();
  return {
    add(code, message, row, value) {
      let w = byCode.get(code);
      if (!w) byCode.set(code, (w = { code, message, count: 0, rows: [], values: [] }));
      w.count++;
      if (row !== undefined && w.rows.length < 10) w.rows.push(row);
      if (value !== undefined && w.values.length < 10 && !w.values.includes(value)) w.values.push(value);
    },
    list: () => [...byCode.values()],
  };
}

/** Money cell -> canonical string or null; invalid -> { error }. A rounded value is counted as a warning. */
export function moneyCell(cell, field, warn, rowNo) {
  const d = parseDecimal(cell);
  if (d.error) return { error: `invalid_money:${field}` };
  if (d.rounded) warn.add('rounded_decimal', 'A value with more than 8 decimals was rounded to 8.', rowNo, field);
  return { value: d.value };
}

/**
 * Percentage cell for a NUMERIC(12,6) column: blank -> null; > 6 decimals -> rounded half away from zero to 6 (warned);
 * abs >= 1,000,000 -> { error: 'out_of_range:<field>' } so the database can never refuse the row.
 */
export function pctCell(cell, field, warn, rowNo) {
  const m = moneyCell(cell, field, warn, rowNo);
  if (m.error || m.value === null) return m;
  const units = toUnits(m.value); // scale 1e-8
  const abs = units < 0n ? -units : units;
  const roundUp = abs % 100n >= 50n ? 1n : 0n;
  const kept = abs / 100n + roundUp; // scale 1e-6
  if (kept * 100n >= PCT_LIMIT_UNITS) return { error: `out_of_range:${field}` };
  if (abs % 100n === 0n) return m;
  warn.add('rounded_pct', 'A percentage with more than 6 decimals was rounded to 6.', rowNo, field);
  return { value: fromUnits((units < 0n ? -kept : kept) * 100n) };
}
const PCT_LIMIT_UNITS = 1_000_000n * 100_000_000n;

/** Optional date: blank -> null; unparseable -> null plus a warning (the row itself is still valid). */
export function optionalDate(cell, field, warn, rowNo) {
  if (isBlank(cell)) return null;
  const d = parseSourceDate(cell);
  if (!d) warn.add('invalid_optional_date', 'A date that could not be read exactly was left empty.', rowNo, field);
  return d;
}

export const INT4_MAX = 2_147_483_647;

/** Whole number in min..INT4_MAX (PostgreSQL INT) from a number or numeric text ("2", "2.0"); otherwise null. */
export function wholeNumber(cell, min = 1) {
  const { value } = parseDecimal(cell);
  if (value === null || !/^\d+$/.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= min && n <= INT4_MAX ? n : null;
}

const FORMULA = /^(?:\(.*\)|[A-Z]{1,2}(?:\s*=.*)?)$/;
const SENTINEL = /^no data (?:is )?available/i;

const isLegendRow = (row, minCells) => isBlank(row[0])
  && row.filter(c => typeof c === 'string' && FORMULA.test(c.trim())).length >= minCells;
const isSentinelRow = row => {
  const filled = row.filter(c => !isBlank(c));
  return filled.length === 1 && typeof filled[0] === 'string' && SENTINEL.test(filled[0].trim());
};

/**
 * Scans one sheet (positional rows) and builds its canonical rows.
 * @param {object} o
 * @param {string} o.sheet sheet name for rejects; o.label message prefix; o.headers expected header texts
 * @param {unknown[][]} o.rows
 * @param {number} [o.firstRow=1] physical Excel row of rows[0]
 * @param {number} [o.legendMinCells=0] a formula-legend row (empty first cell, this many formula-looking cells)
 *   directly under the header (before the first data row) is skipped when > 0
 * @param {boolean} [o.required=true] a sheet with no rows at all is a blocking error
 * @param {(row: unknown[], rowNo: number, warn: object) => ({ row: object } | { reject: string })} o.build
 * @param {string[]} [o.omit] fields left out of the fingerprint
 * @param {(rows: unknown[][], headerIndex: number, warn: object) => void} [o.onHeader]
 * @returns the sheet result of the contract plus `skipped` and `blocking` (string|null)
 */
export function scanSheet({ sheet, label, headers, rows, firstRow = 1, legendMinCells = 0, required = true, build, omit = [], onHeader }) {
  const warn = makeWarnings();
  const out = {
    status: 'ok', headerRow: null, dataRows: 0, rows: [], rejects: [], warnings: [],
    skipped: { blank: 0, legend: 0, sentinel: 0 }, blocking: null,
  };
  if (!Array.isArray(rows) || rows.every(r => !Array.isArray(r) || r.every(isBlank))) {
    out.status = 'empty';
    if (required) out.blocking = `${label}: the sheet has no rows.`;
    return out;
  }
  const match = findHeaderRow(rows, headers);
  out.headerRow = match.index + firstRow;
  if (!match.ok) {
    out.status = 'invalid';
    out.blocking = headerError(label, match, firstRow);
    return out;
  }
  if (match.extra.length) warn.add('extra_columns', `${label}: extra trailing columns were ignored: ${match.extra.join(', ')}.`);
  onHeader?.(rows, match.index, warn);

  let seenData = false;
  for (let i = match.index + 1; i < rows.length; i++) {
    const row = rows[i];
    if (!Array.isArray(row) || row.every(isBlank)) { out.skipped.blank++; continue; }
    if (isSentinelRow(row)) { out.skipped.sentinel++; continue; }
    if (!seenData && legendMinCells > 0 && isLegendRow(row, legendMinCells)) { out.skipped.legend++; continue; }
    seenData = true;
    const rowNo = i + firstRow;
    const built = build(row, rowNo, warn);
    if (built.reject) {
      out.rejects.push({ sheet, row: rowNo, reason: built.reject, raw: row });
    } else {
      built.row._row = rowNo;
      built.row._fp = fingerprint(built.row, omit);
      out.rows.push(built.row);
    }
  }
  out.dataRows = out.rows.length + out.rejects.length;
  out.status = out.dataRows > 0 ? 'ok' : 'empty';
  out.warnings = warn.list();
  return out;
}

/** min/max of an ISO date field over rows; both null when no row has one. */
export function periodOf(rows, field) {
  let start = null;
  let end = null;
  for (const r of rows) {
    const d = r[field];
    if (d == null) continue;
    if (start === null || d < start) start = d;
    if (end === null || d > end) end = d;
  }
  return { start, end };
}

/**
 * Splits rows by natural key and fingerprint: one row per key whose copies agree is `unique` (the rest are
 * `duplicates`); a key seen with different fingerprints puts EVERY variant in `conflicts` (none is applied).
 * The merge step reuses this with the posting/event key of its dataset.
 */
export function classifyInFile(rows, keyOf = r => r.event_key) {
  const groups = new Map();
  for (const r of rows) {
    const k = keyOf(r);
    const g = groups.get(k);
    if (g) g.push(r);
    else groups.set(k, [r]);
  }
  const unique = [];
  const duplicates = [];
  const conflicts = [];
  for (const g of groups.values()) {
    if (g.some(r => r._fp !== g[0]._fp)) conflicts.push(...g);
    else {
      unique.push(g[0]);
      duplicates.push(...g.slice(1));
    }
  }
  return { unique, duplicates, conflicts };
}

/** Contract result for a single-sheet dataset (orders, returns). */
export function singleSheetResult(dataset, sheetName, sheet, periodField) {
  const { blocking, ...rest } = sheet;
  const { start, end } = periodOf(rest.rows, periodField);
  return {
    dataset, parserVersion: PARSER_VERSION, sheets: { [sheetName]: rest },
    periodStart: start, periodEnd: end, meta: {}, blocking: blocking ? [blocking] : [],
  };
}

/** Contract result when a workbook contributed one or more data sheets. */
export function workbookResult(dataset, sheets, periodField, blocking, meta = {}) {
  const rows = Object.values(sheets).flatMap(sheet => sheet.rows ?? []);
  const { start, end } = periodOf(rows, periodField);
  return { dataset, parserVersion: PARSER_VERSION, sheets, periodStart: start, periodEnd: end, meta, blocking };
}

export const isSheetMap = value => value !== null && typeof value === 'object' && !Array.isArray(value);
