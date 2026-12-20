// Meesho native import: parse -> validate -> ONE transaction merge -> derived refresh -> commit -> log.
// Contract: docs/MEESHO_RECONCILIATION.md sections 2, 3 and 5. The parsers (./index.js) are pure; this file is the
// only writer of the meesho_* source tables. Nothing here is guessed: a row is merged exactly as parsed, or it is
// counted as a reject / conflict and kept for download.
import { createHash } from 'node:crypto';
import { parseSpreadsheet } from '../spreadsheetWorker.js';
import { forEachDbBatch } from '../../utils/dbBatch.js';
import { refreshOrderSettlementTotals } from '../orderSettlementTotals.js';
import { invalidateReportCache } from '../reportCache.js';
import { logUpload, saveSkippedRows } from '../uploadLog.js';
import { refreshMeeshoDerived } from './rollup.js';
import {
  PARSER_VERSION, ORDER_PAYMENT_FIELDS, ORDER_PAYMENT_MONEY_FIELDS, classifyInFile, parseOrderWorkbook, parseReturnWorkbook,
  parsePaymentWorkbook, summarizePayment, parentOrderId,
} from './index.js';

/** Transaction-scoped advisory lock of every Meesho merge. Taken FIRST; refreshOrderSettlementTotals' own lock (…117) comes after it, never before. */
export const MEESHO_MERGE_LOCK_KEY = 7_140_231_121;
export const FORMULA_VERSION = 'meesho-printed-formula-1';
export const REJECT_RETENTION_DAYS = 14;
// shortcut: only the first 50,000 rejected rows of a job are kept for download (the counts stay exact); raise it if a real file needs more.
export const MAX_STORED_REJECTS = 50_000;
const MAX_LOGGED_SKIPS = 1_000;

// One parse for every dataset. range: 0 starts rows at sheet row 1 whatever the used range says, so the array index + 1
// is always the physical Excel row (firstRow = 1); columns are still counted from the range start (Meesho exports start in column A).
export const PARSE_OPTIONS = {
  read: { cellDates: false, raw: true },
  json: { header: 1, defval: null, blankrows: true, raw: true, range: 0 },
};
const FIRST_ROW = 1;

/** An error whose message is meant for the person who uploaded the file (the job stores it as is). */
export class MeeshoImportError extends Error {
  constructor(message, { code = 'import_failed', retryable = false, result = null } = {}) {
    super(message);
    this.name = 'MeeshoImportError';
    this.code = code;
    this.retryable = retryable;
    this.result = result;
  }
}

const same = names => Object.fromEntries(names.map(n => [n, n]));

// DB column -> parser field (or a function of the parser row). Key columns come first in each entity's `keys`.
const ENTITIES = {
  order_event: {
    table: 'meesho_order_events',
    keys: ['suborder_no', 'event_key'],
    columns: same(['suborder_no', 'event_key', 'credit_status_raw', 'credit_status', 'event_date', 'catalog_id', 'order_source_raw', 'is_ad_order',
      'state_raw', 'product_name', 'sku', 'size', 'quantity', 'listed_price', 'discounted_price', 'packet_id']),
    money: ['listed_price', 'discounted_price'],
  },
  return_event: {
    table: 'meesho_return_events',
    keys: ['suborder_no', 'return_event_id'],
    columns: {
      suborder_no: 'suborder_no', return_event_id: 'return_event_id',
      source_serial: r => (/^\d{1,9}$/.test(r.source_serial ?? '') ? Number(r.source_serial) : null),
      product_title: 'product_name', sku: 'sku', variation: 'variation', meesho_pid: 'meesho_pid', category_raw: 'category',
      returned_qty: 'quantity', order_number_raw: 'order_number_raw', order_number_cell_type: 'order_number_cell_type',
      dispatch_date: 'dispatch_date', return_created_date: 'return_created_date', return_type_raw: 'return_type_raw', return_type: 'return_type',
      subtype_raw: 'sub_type_raw', subtype: 'sub_type', expected_delivery_date: 'expected_delivery_date', courier: 'courier_partner',
      awb_raw: 'awb_raw', awb_cell_type: 'awb_cell_type', awb_display: 'awb_display', tracking_url: 'tracking_link',
      awb_link_candidate: 'awb_link_candidate', awb_confidence: 'awb_confidence', status_raw: 'status_raw', status: 'status',
      attempt: 'attempt', return_price_type: 'return_price_type', return_reason: 'return_reason', return_sub_reason: 'detailed_return_reason',
    },
    money: [],
  },
  payment_posting: {
    table: 'meesho_payment_postings',
    keys: ['transaction_id', 'suborder_no'],
    columns: {
      ...same(ORDER_PAYMENT_FIELDS.map(([name]) => name)), calculated_settlement: 'calculated_settlement',
      settlement_residual: 'settlement_residual', formula_version: () => FORMULA_VERSION,
    },
    money: [...ORDER_PAYMENT_MONEY_FIELDS, 'calculated_settlement', 'settlement_residual'],
  },
  ads_cost: {
    table: 'meesho_ads_cost',
    keys: ['deduction_duration', 'deduction_date', 'campaign_id'],
    columns: {
      deduction_duration: 'deduction_duration_raw', deduction_date: 'deduction_date', campaign_id: 'campaign_id', duration_start: 'duration_start',
      duration_end: 'duration_end', ad_cost: 'ad_cost', credits_waivers_discounts: 'credits_waivers_discounts', net_ad_cost: 'ad_cost_incl_credits',
      gst: 'gst', total_ads_cost: 'total_ads_cost',
    },
    money: ['ad_cost', 'credits_waivers_discounts', 'net_ad_cost', 'gst', 'total_ads_cost'],
  },
  referral_payment: {
    table: 'meesho_referral_payments',
    keys: ['reward_id', 'payment_date'],
    columns: { reward_id: 'reward_id', payment_date: 'payment_date', store_name: 'store_name', reason: 'reason', net_referral_amount: 'net_referral_amount', taxes: 'taxes_gst_tds' },
    money: ['net_referral_amount', 'taxes'],
  },
  compensation_recovery: {
    table: 'meesho_compensation_recovery',
    keys: ['entry_date', 'program_name', 'reason_hash'],
    columns: { entry_date: 'entry_date', program_name: 'program_name', reason_hash: 'reason_hash', reason: 'reason', amount_incl_gst: 'amount' },
    money: ['amount_incl_gst'],
  },
};

const FINGERPRINT = 'row_fingerprint';

/** Specs for mergeEntity (exported for the tests): the DB side of ENTITIES. */
export const mergeSpec = name => {
  const e = ENTITIES[name];
  const keyColumns = ['seller_account', ...e.keys];
  return {
    table: e.table, entity: name, keyColumns,
    valueColumns: Object.keys(e.columns).filter(c => !e.keys.includes(c)),
    moneyColumns: e.money, fingerprintColumn: FINGERPRINT,
  };
};

// Sheet plans: which parsed sheet feeds which entity. Order matters for the payment workbook (postings first).
const DATASETS = {
  orders: {
    logType: 'meesho_orders', label: 'Order', entity: 'order_event',
    parse: sheets => parseOrderWorkbook(sheets, { firstRow: FIRST_ROW }),
  },
  returns: {
    logType: 'meesho_returns', label: 'Return', entity: 'return_event',
    parse: sheets => parseReturnWorkbook(sheets, { firstRow: FIRST_ROW }),
  },
  payment: {
    logType: 'meesho_settlements', label: 'Payment',
    parse: sheets => parsePaymentWorkbook(sheets, { firstRow: FIRST_ROW }),
    sheets: [
      { name: 'Order Payments', entity: 'payment_posting', gated: true },
      { name: 'Ads Cost', entity: 'ads_cost' },
      { name: 'Referral Payments', entity: 'referral_payment' },
      { name: 'Compensation and Recovery', entity: 'compensation_recovery' },
    ],
  },
};

function sheetPlan(dataset, parsed) {
  const plan = DATASETS[dataset];
  if (plan.sheets) return plan.sheets;
  return Object.keys(parsed.sheets ?? {})
    .filter(name => ['ok', 'empty'].includes(parsed.sheets[name]?.status))
    .map(name => ({ name, entity: plan.entity }));
}

export const uploadLogType = dataset => DATASETS[dataset]?.logType;

/** Fallback when a caller still passes a one-sheet orders/returns parse that used the default name. */
function singleSheet(sheets) {
  const names = Object.keys(sheets);
  const name = names.find(n => n.trim().toLowerCase() === 'sheet1') ?? names[0];
  return name === undefined ? [] : sheets[name];
}

// ---------------------------------------------------------------------------------------------------------------------
// Reasons
// ---------------------------------------------------------------------------------------------------------------------
// Words "invalid" and "empty" together with "date"/"amount" make Data health report an upload as "dropped rows"
// (services/dataHealth.js rows-dropped-on-upload), so the saved text below never uses them.
export function reasonText(code) {
  const text = reasonSentence(code);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function reasonSentence(code) {
  const [kind, field] = String(code).split(':');
  const f = field ? field.replace(/_/g, ' ') : 'a cell';
  switch (kind) {
    case 'missing_suborder': return 'Sub Order No is missing';
    case 'invalid_suborder': return 'Sub Order No is not of the form digits_number';
    case 'unsafe_numeric_id': return `${f} is a number too large or fractional to keep exactly (format the column as text)`;
    case 'invalid_id_type': return `${f} has a cell type that cannot be an id`;
    case 'too_long': return `${f} is too long to store`;
    case 'missing': return `${f} is missing`;
    case 'invalid_date': return `${f} is not a readable date`;
    case 'invalid_money': return `${f} is not a readable number`;
    case 'invalid_quantity': return `${f === 'a cell' ? 'quantity' : f} is not a whole number in the range the database can store`;
    case 'out_of_range': return `${f} is outside the range the database can store`;
    case 'unknown_return_type': return 'Type of Return is not one of the known types';
    case 'transaction_date_mismatch': return 'Payment date differs from the rest of the same transaction';
    case 'conflicting_duplicate_key': return 'The same key appears more than once with different values; none of the copies was imported';
    case 'unsupported_character': return 'A text cell holds a character that cannot be stored';
    default: return String(code).replace(/invalid/gi, 'unreadable').replace(/empty/gi, 'blank').replace(/_/g, ' ');
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Set-based merge
// ---------------------------------------------------------------------------------------------------------------------

/** Multi-row INSERT in parameter-safe batches. Returns the rows written (ON CONFLICT DO NOTHING rows are not counted). */
export async function batchInsert(client, table, columns, rows, { suffix = '', onBatch } = {}) {
  let written = 0;
  await forEachDbBatch(rows, columns.length, async batch => {
    const values = [];
    const tuples = batch.map(row => {
      const base = values.length;
      for (const c of columns) values.push(row[c] ?? null);
      return `(${columns.map((_, i) => `$${base + i + 1}`).join(',')})`;
    });
    const res = await client.query(`INSERT INTO ${table} (${columns.join(',')}) VALUES ${tuples.join(',')} ${suffix}`, values);
    written += res.rowCount;
    onBatch?.(batch.length);
  });
  return written;
}

/**
 * Merges `rows` (DB-named objects carrying `_fp` and `_row`, unique by key) into spec.table inside the caller's transaction.
 * new -> inserted (revision 0); same fingerprint, or a fingerprint already in meesho_source_revisions (a stale replay of an
 * older version) -> unchanged; different -> updated (the previous row is copied to meesho_source_revisions first).
 * @returns {{ inserted, updated, unchanged, stale, parity }} exact counts; parity compares the money sums of the file with the table.
 */
export async function mergeEntity(client, spec, rows, { account, jobId = null, onBatch } = {}) {
  const { table, entity, keyColumns, valueColumns, moneyColumns = [], fingerprintColumn: fp = FINGERPRINT } = spec;
  const out = { inserted: 0, updated: 0, unchanged: 0, stale: 0, parity: null };
  if (!rows.length) return out;

  const staged = [...keyColumns, ...valueColumns, fp, 'source_job', 'source_row'];
  const stage = `meesho_stage_${entity}`;
  const keyEq = (a, b) => keyColumns.map(k => `${a}.${k} = ${b}.${k}`).join(' AND ');
  // entity_key = every key column but the account, as text, joined by '|'.
  const keyText = a => `concat_ws('|', ${keyColumns.slice(1).map(k => `${a}.${k}::text`).join(', ')})`;
  const unseen = `NOT EXISTS (SELECT 1 FROM meesho_source_revisions r WHERE r.seller_account = s.seller_account
      AND r.entity = $1::text AND r.entity_key = ${keyText('s')} AND r.fingerprint = s.${fp})`;

  // AS SELECT ... WITH NO DATA keeps the exact column types of the target but not its BIGSERIAL id default,
  // which would otherwise burn one sequence value per staged row.
  await client.query(`DROP TABLE IF EXISTS pg_temp.${stage}`);
  await client.query(`CREATE TEMP TABLE ${stage} ON COMMIT DROP AS SELECT ${staged.join(', ')} FROM ${table} WITH NO DATA`);
  await batchInsert(client, stage, staged, rows.map(r => ({ ...r, [fp]: r._fp, source_job: jobId, source_row: r._row })), { onBatch });
  await client.query(`CREATE UNIQUE INDEX ON ${stage} (${keyColumns.join(', ')})`);
  await client.query(`ANALYZE ${stage}`);

  // 1) keep the previous version of every row that is about to change, 2) change it, 3) add what is new.
  await client.query(
    `INSERT INTO meesho_source_revisions (seller_account, entity, entity_key, fingerprint, previous, job_id)
     SELECT t.seller_account, $1::text, ${keyText('t')}, t.${fp}, to_jsonb(t), $2::uuid
     FROM ${stage} s JOIN ${table} t ON ${keyEq('s', 't')}
     WHERE t.${fp} <> s.${fp} AND ${unseen}
     ON CONFLICT DO NOTHING`,
    [entity, jobId],
  );
  const set = [...valueColumns, fp, 'source_job', 'source_row'].map(c => `${c} = s.${c}`).join(', ');
  const updated = await client.query(
    `UPDATE ${table} t SET ${set}, revision = t.revision + 1, updated_at = now()
     FROM ${stage} s WHERE ${keyEq('s', 't')} AND t.${fp} <> s.${fp} AND ${unseen}`,
    [entity],
  );
  const inserted = await client.query(
    `INSERT INTO ${table} (${staged.join(', ')})
     SELECT ${staged.map(c => `s.${c}`).join(', ')} FROM ${stage} s
     WHERE NOT EXISTS (SELECT 1 FROM ${table} t WHERE ${keyEq('s', 't')})`,
  );
  out.inserted = inserted.rowCount;
  out.updated = updated.rowCount;
  out.unchanged = rows.length - out.inserted - out.updated;

  if (moneyColumns.length) out.parity = await parityOf(client, { table, stage, keyColumns, moneyColumns, fp, keyEq }, rows, out);
  return out;
}

const toUnits = text => {
  const [int, frac = ''] = text.replace(/^-/, '').split('.');
  const n = BigInt(int + frac.padEnd(8, '0').slice(0, 8));
  return text.startsWith('-') ? -n : n;
};

/**
 * Re-sums the money columns of the rows this merge just wrote (the staged keys whose fingerprint the table now holds)
 * and compares them with the same rows summed from the parsed file in BigInt. A row whose table copy carries another
 * fingerprint is a stale replay of an older version and is left out of both sides.
 */
async function parityOf(client, { table, stage, keyColumns, moneyColumns, fp, keyEq }, rows, counts) {
  const sums = moneyColumns.map((c, i) => `COALESCE(SUM(t.${c}), 0)::text AS m${i}`).join(', ');
  const { rows: [db] } = await client.query(
    `SELECT count(*)::int AS matched, ${sums} FROM ${stage} s JOIN ${table} t ON ${keyEq('s', 't')} WHERE t.${fp} = s.${fp}`,
  );
  let counted = rows;
  if (db.matched !== rows.length) {
    const { rows: stale } = await client.query(
      `SELECT ${keyColumns.map(k => `s.${k}::text AS ${k}`).join(', ')} FROM ${stage} s JOIN ${table} t ON ${keyEq('s', 't')} WHERE t.${fp} <> s.${fp}`,
    );
    const key = r => keyColumns.map(k => String(r[k])).join('\u0001');
    const skip = new Set(stale.map(key));
    counted = rows.filter(r => !skip.has(key(r)));
    counts.stale = stale.length;
  }
  const mismatches = [];
  moneyColumns.forEach((column, i) => {
    let source = 0n;
    for (const r of counted) if (r[column] !== null && r[column] !== undefined) source += toUnits(r[column]);
    if (source !== toUnits(db[`m${i}`])) mismatches.push({ column, source: source.toString(), database: toUnits(db[`m${i}`]).toString(), unit: '1e-8' });
  });
  return { rows: counted.length, staleRows: counts.stale, mismatches };
}

// ---------------------------------------------------------------------------------------------------------------------
// Row preparation (mapping, in-file duplicate / conflict decisions)
// ---------------------------------------------------------------------------------------------------------------------

const hasNul = row => Object.values(row).some(v => typeof v === 'string' && v.includes('\u0000'));
// A NUL cannot be stored in JSONB (the copy of a refused row) and would fail the whole import for one hostile cell.
const safeRaw = row => (Array.isArray(row) ? row.map(c => (typeof c === 'string' ? c.replaceAll('\u0000', '') : c)) : null);

/**
 * Parsed rows -> DB-named rows, then the in-file decision: unique (one kept), duplicate (same key and values: counted),
 * conflict (same key, different values: every copy quarantined). A text cell with a NUL byte cannot be stored: rejected.
 */
function prepareSheet(entityName, sheetName, parsedSheet, account, rawRows) {
  const entity = ENTITIES[entityName];
  const rejects = parsedSheet.rejects.map(r => ({ sheet: r.sheet, row_no: r.row, kind: 'rejected', reason: r.reason, raw: safeRaw(r.raw) }));
  const mapped = [];
  for (const parsed of parsedSheet.rows) {
    const row = { seller_account: account, _fp: parsed._fp, _row: parsed._row };
    for (const [column, source] of Object.entries(entity.columns)) row[column] = typeof source === 'function' ? source(parsed) : parsed[source] ?? null;
    if (hasNul(row)) {
      rejects.push({ sheet: sheetName, row_no: parsed._row, kind: 'rejected', reason: 'unsupported_character', raw: safeRaw(rawRows[parsed._row - FIRST_ROW]) });
    } else mapped.push(row);
  }
  const keyOf = r => entity.keys.map(k => r[k]).join('\u0001');
  const { unique, duplicates, conflicts } = classifyInFile(mapped, keyOf);
  for (const r of conflicts) {
    rejects.push({ sheet: sheetName, row_no: r._row, kind: 'conflict', reason: 'conflicting_duplicate_key', raw: safeRaw(rawRows[r._row - FIRST_ROW]) });
  }
  return { entity: entityName, sheetName, dataRows: parsedSheet.dataRows, unique, duplicate: duplicates.length, conflict: conflicts.length, rejects };
}

const sheetStats = prepared => ({
  inserted: 0, updated: 0, unchanged: 0,
  duplicate: prepared.duplicate, rejected: prepared.rejects.filter(r => r.kind === 'rejected').length, conflict: prepared.conflict,
  uniqueEntities: prepared.unique.length,
});

function assertSheetInvariant(name, dataRows, s) {
  const accounted = s.inserted + s.updated + s.unchanged + s.duplicate + s.rejected + s.conflict;
  if (accounted !== dataRows) {
    throw new Error(`Meesho import invariant failed for "${name}": ${dataRows} data rows but ${accounted} accounted for (${JSON.stringify(s)}).`);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The import
// ---------------------------------------------------------------------------------------------------------------------

async function readWorkbook(buffer, dataset) {
  try {
    const book = await parseSpreadsheet(buffer, PARSE_OPTIONS);
    return book.Sheets;
  } catch (error) {
    throw new MeeshoImportError(
      `The ${DATASETS[dataset].label.toLowerCase()} file could not be read as a spreadsheet (${String(error?.message ?? error).slice(0, 160)}). `
      + 'Upload the workbook exactly as downloaded from the Meesho portal.',
      { code: 'unreadable_file' },
    );
  }
}

async function previousFinishedJob(client, { jobId, account, dataset, sha }) {
  const { rows } = await client.query(
    `SELECT job_id FROM meesho_import_jobs
     WHERE seller_account = $1 AND dataset = $2 AND file_sha256 = $3 AND parser_version = $4
       AND status IN ('done', 'partial') AND ($5::uuid IS NULL OR job_id <> $5)
     ORDER BY finished_at DESC NULLS LAST LIMIT 1`,
    [account, dataset, sha, PARSER_VERSION, jobId],
  );
  return rows[0]?.job_id ?? null;
}

const countLinked = async (client, account, keys) => Number((await client.query(
  `SELECT count(*) AS n FROM meesho_suborders
   WHERE seller_account = $1 AND suborder_no = ANY($2::text[]) AND (has_order::int + has_return::int + has_payment::int) > 1`,
  [account, keys],
)).rows[0].n);

function rejectSummary(rejects) {
  const byReason = {};
  for (const r of rejects) byReason[`${r.kind}:${r.reason}`] = (byReason[`${r.kind}:${r.reason}`] ?? 0) + 1;
  return {
    total: rejects.length, stored: Math.min(rejects.length, MAX_STORED_REJECTS), truncated: rejects.length > MAX_STORED_REJECTS, byReason,
    sample: rejects.slice(0, 20).map(r => ({ sheet: r.sheet, row: r.row_no, kind: r.kind, reason: r.reason, message: reasonText(r.reason) })),
  };
}

async function storeRejects(client, jobId, rejects) {
  if (!jobId) return;
  await client.query('DELETE FROM meesho_import_rejects WHERE job_id = $1', [jobId]);
  const expires = new Date(Date.now() + REJECT_RETENTION_DAYS * 86_400_000).toISOString();
  const rows = rejects.slice(0, MAX_STORED_REJECTS).map(r => ({
    job_id: jobId, sheet: r.sheet, row_no: r.row_no, kind: r.kind, reason: r.reason, raw: JSON.stringify(r.raw ?? null), expires_at: expires,
  }));
  await batchInsert(client, 'meesho_import_rejects', ['job_id', 'sheet', 'row_no', 'kind', 'reason', 'raw', 'expires_at'], rows);
}

/**
 * Parses, validates and merges one Meesho file. Resolves with the result object stored in meesho_import_jobs.result;
 * result.finalStatus is the job status to record ('done' | 'partial' | 'failed'). Throws MeeshoImportError for a problem the
 * uploader can act on (nothing is written) and any other error for a failure (the transaction is rolled back).
 *
 * @param {object} pool the repo pool (a connection is taken for the whole merge)
 * @param {{ jobId?: string, account: string, dataset: 'orders'|'returns'|'payment', buffer: Buffer, options?: {acceptPartial?: boolean},
 *   onProgress?: Function, refreshTotals?: Function, refreshDerived?: Function, fileName?: string, fileSize?: number }} ctx
 */
export async function ingestMeeshoFile(pool, ctx) {
  const { jobId = null, account, dataset, buffer, options = {}, fileName = null } = ctx;
  const plan = DATASETS[dataset];
  if (!plan) throw new MeeshoImportError(`Unknown Meesho dataset "${dataset}".`, { code: 'bad_dataset' });
  const refreshTotals = ctx.refreshTotals ?? refreshOrderSettlementTotals;
  const refreshDerived = ctx.refreshDerived ?? refreshMeeshoDerived;
  const fileSize = ctx.fileSize ?? buffer?.length ?? null;
  const emit = event => { try { ctx.onProgress?.(event); } catch { /* progress must never fail an import */ } };
  const acceptPartial = options?.acceptPartial === true;

  emit({ stage: 'parsing' });
  const sheetsByName = await readWorkbook(buffer, dataset);
  const parsed = plan.parse(sheetsByName);
  const sheetsToMerge = sheetPlan(dataset, parsed);
  // The rows of a sheet as read from the file, for the raw copy of a rejected row.
  const rawOf = name => sheetsByName[parsed.sheets[name]?.sourceName ?? name] ?? singleSheet(sheetsByName) ?? [];
  if (parsed.blocking.length) {
    throw new MeeshoImportError(parsed.blocking.join(' '), { code: 'blocking', result: { dataset, account, fileName, blocking: parsed.blocking } });
  }

  // ---- validating: map, decide in-file duplicates / conflicts, count
  emit({ stage: 'validating' });
  const prepared = sheetsToMerge.map(s => ({ ...s, ...prepareSheet(s.entity, s.name, parsed.sheets[s.name], account, rawOf(s.name)) }));
  const totalDataRows = prepared.reduce((t, p) => t + p.dataRows, 0);
  if (totalDataRows === 0) {
    throw new MeeshoImportError(`The ${plan.label.toLowerCase()} file has headers but no data rows. Nothing was saved.`, { code: 'no_rows', result: { dataset, account, fileName } });
  }

  const sha = createHash('sha256').update(buffer).digest('hex');
  const sheets = {};
  for (const [name, s] of Object.entries(parsed.sheets)) {
    sheets[name] = { status: s.status, dataRows: s.dataRows, inserted: 0, updated: 0, unchanged: 0, duplicate: 0, rejected: 0, conflict: 0, uniqueEntities: 0 };
  }
  for (const p of prepared) Object.assign(sheets[p.sheetName], sheetStats(p));
  const progressSheets = Object.fromEntries(prepared.map(p => [p.sheetName, { status: 'queued', total: p.unique.length, done: 0 }]));
  const totalToStage = prepared.reduce((t, p) => t + p.unique.length, 0);
  let stagedDone = 0;

  const warnings = [];
  for (const p of prepared) for (const w of parsed.sheets[p.sheetName].warnings) warnings.push({ sheet: p.sheetName, ...w });
  // Sheets that are not merged (an unexpected sheet) still tell the uploader they were ignored; merged ones are covered above.
  for (const [name, s] of Object.entries(parsed.sheets)) {
    if (s.status === 'unknown') for (const w of s.warnings) warnings.push({ sheet: name, ...w });
  }

  const base = {
    dataset, account, fileName, fileSize, parserVersion: PARSER_VERSION, periodStart: parsed.periodStart, periodEnd: parsed.periodEnd,
    disclaimer: parsed.meta?.disclaimer ?? null, warnings,
  };
  if (dataset === 'payment') base.totals = summarizePayment(parsed);

  const merge = async client => {
    // ---- the payment date of a transaction already stored must not change
    const touched = [];
    const touchedSet = new Set();
    for (const p of prepared) {
      if (p.entity === 'payment_posting') {
        const ids = [...new Set(p.unique.map(r => r.transaction_id))];
        const { rows: known } = ids.length
          ? await client.query(
            `SELECT transaction_id, payment_date::text AS payment_date FROM meesho_transactions
             WHERE seller_account = $1 AND transaction_id = ANY($2::text[])`,
            [account, ids],
          )
          : { rows: [] };
        const dates = new Map(known.map(k => [k.transaction_id, k.payment_date]));
        const keep = [];
        for (const r of p.unique) {
          if (dates.has(r.transaction_id) && dates.get(r.transaction_id) !== r.payment_date) {
            p.rejects.push({ sheet: p.sheetName, row_no: r._row, kind: 'rejected', reason: 'transaction_date_mismatch', raw: safeRaw(rawOf(p.sheetName)[r._row - FIRST_ROW]) });
          } else keep.push(r);
        }
        p.unique = keep;
        Object.assign(sheets[p.sheetName], { rejected: p.rejects.filter(r => r.kind === 'rejected').length, uniqueEntities: keep.length });
        progressSheets[p.sheetName].total = keep.length;
      }
      for (const r of p.unique) if (r.suborder_no && !touchedSet.has(r.suborder_no)) { touchedSet.add(r.suborder_no); touched.push(r.suborder_no); }
    }
    const allRejects = prepared.flatMap(p => p.rejects);

    // ---- an incomplete Order Payments sheet is never written silently
    const gated = prepared.find(p => p.gated);
    if (gated && !acceptPartial && (gated.rejects.length > 0 || gated.conflict > 0)) {
      return {
        needsReview: true,
        allRejects,
        result: {
          ...base, merged: false, needsReview: true, incomplete: true, finalStatus: 'failed', sheets, rejects: rejectSummary(allRejects),
          error: `The Order Payments sheet has ${gated.rejects.length} row(s) that cannot be imported. Nothing was saved. `
            + 'Download the rejected rows, correct the file and upload it again, or import the valid rows only.',
        },
      };
    }

    // ---- importing
    const totalRows = totalToStage;
    const stageBatch = name => n => {
      stagedDone += n;
      progressSheets[name].done += n;
      emit({ stage: 'importing', sheet: name, sheetDone: progressSheets[name].done, sheetTotal: progressSheets[name].total, done: stagedDone, total: totalRows, sheets: progressSheets });
    };
    emit({ stage: 'importing', done: 0, total: totalRows, sheets: progressSheets });

    const bySubOrder = new Map();
    for (const p of prepared) if (ENTITIES[p.entity].keys.includes('suborder_no')) {
      for (const r of p.unique) if (!bySubOrder.has(r.suborder_no)) bySubOrder.set(r.suborder_no, { seller_account: account, suborder_no: r.suborder_no, parent_order_id: parentOrderId(r.suborder_no) });
    }
    await batchInsert(client, 'meesho_suborders', ['seller_account', 'suborder_no', 'parent_order_id'], [...bySubOrder.values()],
      { suffix: 'ON CONFLICT (seller_account, suborder_no) DO NOTHING' });

    for (const p of prepared) {
      if (p.entity === 'payment_posting') {
        const txns = new Map();
        for (const r of p.unique) if (!txns.has(r.transaction_id)) txns.set(r.transaction_id, { seller_account: account, transaction_id: r.transaction_id, payment_date: r.payment_date, first_job: jobId });
        await batchInsert(client, 'meesho_transactions', ['seller_account', 'transaction_id', 'payment_date', 'first_job'], [...txns.values()],
          { suffix: 'ON CONFLICT (seller_account, transaction_id) DO NOTHING' });
      }
    }
    for (const p of prepared) {
      progressSheets[p.sheetName].status = 'importing';
      const spec = mergeSpec(p.entity);
      const res = await mergeEntity(client, spec, p.unique, { account, jobId, onBatch: stageBatch(p.sheetName) });
      Object.assign(sheets[p.sheetName], { inserted: res.inserted, updated: res.updated, unchanged: res.unchanged });
      p.merge = res;
      progressSheets[p.sheetName].status = 'done';
    }
    for (const p of prepared) assertSheetInvariant(p.sheetName, p.dataRows, sheets[p.sheetName]);

    // ---- storing the rejects belongs to the same transaction: a failed import leaves no half-saved list
    await storeRejects(client, jobId, allRejects);

    // ---- linking: money parity with the file, and how many suborders the three sources now share
    emit({ stage: 'linking', sheets: progressSheets });
    const parity = {};
    for (const p of prepared) if (p.merge.parity) parity[p.sheetName] = p.merge.parity;
    const bad = Object.entries(parity).flatMap(([sheet, v]) => v.mismatches.map(m => `${sheet}.${m.column}`));
    if (bad.length) {
      throw new MeeshoImportError(
        `The saved amounts do not match the file totals (${bad.slice(0, 6).join(', ')}). Nothing was saved; upload the file again and contact support if it repeats.`,
        { code: 'parity_mismatch', retryable: true },
      );
    }
    const linkedBefore = touched.length ? await countLinked(client, account, touched) : 0;

    // ---- refreshing: flags, rollup and generic projections, then (payment) the settlement totals
    emit({ stage: 'refreshing', sheets: progressSheets });
    const derived = touched.length ? await refreshDerived(client, { account, keys: touched }) : null;
    const linkedAfter = touched.length ? await countLinked(client, account, touched) : 0;
    if (dataset === 'payment') await refreshTotals(client);

    const stale = prepared.reduce((t, p) => t + (p.merge.stale || 0), 0);
    if (stale) warnings.push({ sheet: null, code: 'stale_replay', message: 'Rows that repeat an older version of an already revised row were left unchanged.', count: stale, rows: [], values: [] });
    const totals = prepared.reduce((t, p) => {
      for (const k of ['inserted', 'updated', 'unchanged', 'duplicate', 'rejected', 'conflict']) t[k] += sheets[p.sheetName][k];
      return t;
    }, { inserted: 0, updated: 0, unchanged: 0, duplicate: 0, rejected: 0, conflict: 0 });
    const incomplete = totals.rejected + totals.conflict > 0;
    return {
      needsReview: false, allRejects, totals,
      result: {
        ...base, merged: true, finalStatus: incomplete ? 'partial' : 'done', ...(incomplete ? { incomplete: true } : {}), sheets, rowTotals: totals,
        rejects: rejectSummary(allRejects), parity,
        counts: { suborders: touched.length, newlyLinked: Math.max(0, linkedAfter - linkedBefore), staleRows: stale, derived },
      },
    };
  };

  // ---- the one transaction
  let outcome;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [MEESHO_MERGE_LOCK_KEY]);
    outcome = await merge(client);
    if (outcome.needsReview) {
      await client.query('ROLLBACK');
      // The rejects are job metadata, not business data: keep them so the uploader can download what was refused.
      await client.query('BEGIN');
      await storeRejects(client, jobId, outcome.allRejects);
      await client.query('COMMIT');
    } else {
      emit({ stage: 'committing', sheets: progressSheets });
      outcome.result.replayOf = await previousFinishedJob(client, { jobId, account, dataset, sha });
      outcome.result.repeatUpload = outcome.result.replayOf !== null;
      await client.query('COMMIT');
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  const { result } = outcome;
  if (outcome.needsReview) {
    result.replayOf = null;
    result.repeatUpload = false;
    return result;
  }

  // ---- after the commit: caches and the audit trail (a failure here must not undo or hide a committed import)
  invalidateReportCache();
  const t = outcome.totals;
  const skipped = outcome.allRejects.length;
  const logId = await logUpload(pool, plan.logType, fileName, 'meesho', t.inserted, t.updated, skipped, 'ok');
  if (logId) {
    await saveSkippedRows(pool, logId, outcome.allRejects.slice(0, MAX_LOGGED_SKIPS).map(r => ({
      rowNum: r.row_no, reason: `${r.sheet ?? plan.label}: ${reasonText(r.reason)}`, data: r.raw,
    }))).catch(error => console.warn('[meesho] skipped-row log failed:', error.message));
  }
  result.uploadLogId = logId;
  return result;
}
