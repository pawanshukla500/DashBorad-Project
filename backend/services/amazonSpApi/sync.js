import { forEachDbBatch } from '../../utils/dbBatch.js';
import { raiseSyncAlerts } from './alerts.js';
import { featureUnavailable } from '../featureReadiness.js';
import { latestAmazonReturnSql } from '../returnClassSql.js';
import { collectPages } from './client.js';
import { applyShipmentCentres, parseShipmentCentres } from './shipments.js';
import { buildSettlementRows, mergeEventPages, toV2Tsv } from './financesToV2.js';

/**
 * Incremental Amazon SP-API sync. Reuses the existing upload importers on the
 * downloaded report text, so API data lands exactly like an uploaded file
 * (same keys, same post-write refreshes, same upload_log rows).
 *
 * Resumability: every (stream, window) is a row in amazon_sync_chunks. A done
 * chunk is never fetched again, a failed chunk is retried by the next run, and
 * a stream's cursor only moves over contiguous done chunks, so a crash or a
 * deploy mid-run loses nothing and duplicates nothing (importers are idempotent
 * upserts / per-settlement replacements).
 */
export const FINANCES_FILE_PREFIX = 'spapi-finances-';
export const SYNC_LOCK_KEY = 7_140_231_130; // distinct from the settlement ingest (…120) and totals (…117) locks
const DAY = 86_400_000;
const STALE_RUN_MS = 12 * 3_600_000; // longest plausible run (a first full history takes ~5 h)
const IST_OFFSET = '+05:30';

export const STREAMS = Object.freeze({
  orders: { reportType: 'GET_FLAT_FILE_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL', windowDays: 30 },
  shipments: { reportType: 'GET_AMAZON_FULFILLED_SHIPMENTS_DATA_GENERAL', windowDays: 30 },
  returns_fba: { reportType: 'GET_FBA_FULFILLMENT_CUSTOMER_RETURNS_DATA', windowDays: 30 },
  reimbursements: { reportType: 'GET_FBA_REIMBURSEMENTS_DATA', windowDays: 30 },
});
export const DEFAULT_STREAM_ORDER = ['orders', 'shipments', 'returns_fba', 'reimbursements', 'settlements', 'payments'];
// Manual one-time stream: rebuilds settlements older than Amazon's 90-day V2 report retention from Finances events.
export const ALL_STREAMS = [...DEFAULT_STREAM_ORDER, 'settlements_history'];
// First fetch from the floor (1 April): the same resumable streams, repeated until every one has caught up with today.
// Orders come first (the others are capped at the orders cursor); settlements_history fills the periods older than Amazon's 90-day V2 window.
// settlements_history is last: it is the only stream that lists Finances groups outside a recorded chunk, so its failure must never delay the others.
export const FIRST_FETCH_STREAMS = ['orders', 'shipments', 'returns_fba', 'reimbursements', 'settlements', 'payments', 'settlements_history'];
// A stream is caught up when its cursor is within this many days of now (a weekly run leaves it up to 7 days + 3 h behind).
// settlements_history only matters for periods older than the V2 window and is not in the weekly run: a full pass moves its cursor to now.
const CAUGHT_UP_WITHIN_DAYS = { orders: 9, shipments: 9, returns_fba: 9, reimbursements: 9, settlements: 9, payments: 4, settlements_history: 30 };

export const floorDate = (env = process.env) => new Date(`${env.AMAZON_SYNC_FLOOR || '2026-04-01'}T00:00:00${IST_OFFSET}`);

/** Fixed-size windows [from, until) in ascending order. */
export function buildWindows(from, until, days) {
  const out = [];
  for (let s = +from; s < +until; s += days * DAY) out.push({ start: new Date(s), end: new Date(Math.min(s + days * DAY, +until)) });
  return out.filter(w => +w.end - +w.start >= 60_000); // a sub-minute tail is picked up next run
}

/**
 * The orders report is "by last update", so it also returns older orders that changed inside the window. Lines purchased
 * before the floor are dropped (the reset and the history start at the floor); a line with no readable purchase date is
 * kept so the importer reports it instead of it vanishing here.
 */
export function dropOrdersBefore(buffer, floor) {
  const [head, ...lines] = buffer.toString('utf8').split(/\r?\n/);
  const at = head.split('\t').map(c => c.trim().toLowerCase()).indexOf('purchase-date');
  if (at < 0) return { buffer, dropped: 0 };
  const kept = lines.filter(l => {
    if (!l.trim()) return false;
    const t = Date.parse((l.split('\t')[at] || '').trim());
    return Number.isNaN(t) || t >= +floor;
  });
  return { buffer: Buffer.from([head, ...kept].join('\n') + '\n'), dropped: lines.filter(l => l.trim()).length - kept.length };
}

/**
 * Drop the report lines the orders importer skips on purpose: no order-item-id yet (blank or 0: the line has not shipped) and
 * quantity 0 (cancelled). A line that later ships comes back in a later window by its new last-updated time. Done here so a
 * window made only of such lines never reaches the importer, which would log an upload error for it.
 */
export function dropUnshippedOrderLines(buffer) {
  const [head, ...lines] = buffer.toString('utf8').split(/\r?\n/);
  const cols = head.split('\t').map(c => c.trim().toLowerCase());
  const idAt = cols.indexOf('order-item-id'); const qtyAt = cols.indexOf('quantity');
  if (idAt < 0 && qtyAt < 0) return { buffer, dropped: 0 };
  const kept = lines.filter(l => {
    if (!l.trim()) return false;
    const cells = l.split('\t');
    const id = idAt >= 0 ? (cells[idAt] || '').trim() : 'x';
    const qty = qtyAt >= 0 ? (cells[qtyAt] || '').trim() : '1';
    return id !== '' && id !== '0' && !(qty !== '' && Number(qty) === 0);
  });
  return { buffer: Buffer.from([head, ...kept].join('\n') + '\n'), dropped: lines.filter(l => l.trim()).length - kept.length };
}

export const rowCount = buffer => Math.max(0, buffer.toString('utf8').split(/\r?\n/).filter(l => l.trim()).length - 1);

// Same statement the FBA / Flex return importers run after a file: flags the order with its latest return. Re-run here after the
// orders and returns streams, so a return that arrived before its order (or an order re-fetched after a reset) is never left unflagged.
export const ORDER_RETURN_FLAGS_SQL = `
  UPDATE orders o
  SET return_type = r.return_type,
      orders_status = CASE
        WHEN r.return_type = 'RTO' THEN 'RTO'
        WHEN o.orders_status IS NULL OR o.orders_status IN ('Delivered', 'Shipped', 'Complete', '') THEN 'Returned'
        ELSE o.orders_status END
  FROM (SELECT DISTINCT ON (order_id, sku) order_id, sku, return_type FROM returns WHERE marketplace = 'amazon'
         ORDER BY order_id, sku, ${latestAmazonReturnSql()}) r
  WHERE o.order_id = r.order_id AND o.sku = r.sku AND o.marketplace = 'amazon'
    AND (o.return_type IS DISTINCT FROM r.return_type OR o.orders_status IN ('Delivered', 'Shipped', 'Complete', ''))`;

// The order report has no FNSKU. A SKU that maps to exactly one FNSKU in our own orders gets it; ambiguous SKUs stay empty (never guessed).
export const ORDER_FNSKU_FILL_SQL = `
  UPDATE orders o SET fnsku = m.fnsku
  FROM (SELECT sku, MAX(fnsku) AS fnsku FROM orders WHERE marketplace = 'amazon' AND fnsku IS NOT NULL
         GROUP BY sku HAVING COUNT(DISTINCT fnsku) = 1) m
  WHERE o.marketplace = 'amazon' AND o.sku = m.sku AND o.fnsku IS NULL`;

/** 'COD' | 'PREPAID' | null from an Orders v2026-01-01 order. */
export function paymentMethodOf(order) {
  const executions = order?.payment?.paymentExecutions || [];
  if (!executions.length) return null;
  return executions.some(e => /cash.?on.?delivery|^cod$/i.test(String(e.paymentMethod || ''))) ? 'COD' : 'PREPAID';
}

const REIMBURSEMENT_FIELDS = [
  'reimbursement_id', 'amazon_order_id', 'sku', 'original_reimbursement_id', 'case_id', 'fnsku', 'asin', 'product_name', 'reason',
  'condition', 'currency', 'amount_per_unit', 'amount_total', 'quantity_cash', 'quantity_inventory', 'quantity_total',
  'original_reimbursement_type', 'approval_date',
];

/** Parse GET_FBA_REIMBURSEMENTS_DATA (tab separated). Rows without a reimbursement-id are skipped, not guessed. */
// Columns the importer cannot do without. A renamed one would store NULLs (or skip every row) while the chunk still counts as done.
const REIMBURSEMENT_REQUIRED_HEADERS = ['reimbursement-id', 'amazon-order-id', 'sku', 'reason', 'currency-unit', 'amount-total', 'quantity-reimbursed-total', 'approval-date'];

export function parseReimbursements(text) {
  const [headerLine, ...lines] = text.split(/\r?\n/).filter(l => l.trim());
  if (!headerLine) return { rows: [], skipped: 0, missing: [] };
  const h = headerLine.split('\t').map(c => c.trim().toLowerCase());
  const missing = REIMBURSEMENT_REQUIRED_HEADERS.filter(c => !h.includes(c));
  const at = n => h.indexOf(n);
  const num = v => { const n = Number(String(v ?? '').replace(/,/g, '')); return v === '' || v == null || Number.isNaN(n) ? null : n; };
  const int = v => { const n = num(v); return n == null ? null : Math.trunc(n); };
  const date = v => { const d = v ? new Date(v) : null; return d && !Number.isNaN(+d) ? d.toISOString() : null; };
  const rows = new Map(); let skipped = 0;
  for (const line of lines) {
    const c = line.split('\t'); const get = n => (at(n) >= 0 ? (c[at(n)] ?? '').trim() : '');
    const reimbursementId = get('reimbursement-id');
    if (!reimbursementId) { skipped += 1; continue; }
    const row = {
      reimbursement_id: reimbursementId, amazon_order_id: get('amazon-order-id'), sku: get('sku'), original_reimbursement_id: get('original-reimbursement-id'),
      case_id: get('case-id') || null, fnsku: get('fnsku') || null, asin: get('asin') || null, product_name: get('product-name') || null, reason: get('reason') || null,
      condition: get('condition') || null, currency: get('currency-unit') || null, amount_per_unit: num(get('amount-per-unit')), amount_total: num(get('amount-total')),
      quantity_cash: int(get('quantity-reimbursed-cash')), quantity_inventory: int(get('quantity-reimbursed-inventory')), quantity_total: int(get('quantity-reimbursed-total')),
      original_reimbursement_type: get('original-reimbursement-type') || null, approval_date: date(get('approval-date')),
    };
    rows.set([row.reimbursement_id, row.amazon_order_id, row.sku, row.original_reimbursement_id].join('\u0001'), row); // last wins in-file
  }
  return { rows: [...rows.values()], skipped, missing };
}

async function upsertReimbursements(pool, rows) {
  const update = REIMBURSEMENT_FIELDS.slice(4).map(f => `${f} = EXCLUDED.${f}`).join(', ');
  let touched = 0;
  await forEachDbBatch(rows, REIMBURSEMENT_FIELDS.length, async batch => {
    const values = [];
    const groups = batch.map(r => {
      const start = values.length;
      REIMBURSEMENT_FIELDS.forEach(f => values.push(r[f] ?? null));
      return `(${REIMBURSEMENT_FIELDS.map((_, i) => `$${start + i + 1}`).join(',')})`;
    });
    const res = await pool.query(
      `INSERT INTO amazon_reimbursements (${REIMBURSEMENT_FIELDS.join(',')}) VALUES ${groups.join(',')}
       ON CONFLICT (reimbursement_id, amazon_order_id, sku, original_reimbursement_id) DO UPDATE SET ${update}, uploaded_at = NOW()`,
      values,
    );
    touched += res.rowCount;
  });
  return touched;
}

/** Run an Express upload handler in-process with an in-memory file. */
export async function invokeUploadHandler(handler, buffer, filename) {
  let status = 200; let body;
  const res = { status(code) { status = code; return res; }, json(b) { body = b; return res; } };
  await handler({ file: { buffer, originalname: filename, size: buffer.length }, query: {}, body: {}, headers: {} }, res);
  if (status >= 400) throw Object.assign(new Error(`${filename}: ${body?.error || `HTTP ${status}`}`), { status });
  return body;
}

export function createSyncEngine({ pool, client, handlers, log = console, env = process.env, now = () => new Date(), invalidate = () => {} }) {
  const loadHandlers = async () => handlers || import('../../routes/amazonUpload.js');

  async function chunkState(stream, start, end) {
    const { rows } = await pool.query('SELECT status FROM amazon_sync_chunks WHERE stream=$1 AND window_start=$2 AND window_end=$3', [stream, start, end]);
    return rows[0]?.status || null;
  }
  async function markChunk(stream, w, runId, patch) {
    await pool.query(
      `INSERT INTO amazon_sync_chunks (stream, window_start, window_end, status, attempts, rows_in, rows_out, report_id, run_id, last_error)
       VALUES ($1,$2,$3,$4,1,$5,$6,$7,$8,$9)
       ON CONFLICT (stream, window_start, window_end) DO UPDATE SET status=EXCLUDED.status, attempts=amazon_sync_chunks.attempts+1,
         rows_in=EXCLUDED.rows_in, rows_out=EXCLUDED.rows_out, report_id=COALESCE(EXCLUDED.report_id, amazon_sync_chunks.report_id),
         run_id=EXCLUDED.run_id, last_error=EXCLUDED.last_error, updated_at=NOW()`,
      [stream, w.start, w.end, patch.status, patch.rowsIn ?? 0, patch.rowsOut ?? 0, patch.reportId ?? null, runId, patch.error ? String(patch.error).slice(0, 500) : null],
    );
  }
  async function advanceCursor(stream, through) {
    await pool.query(
      `INSERT INTO amazon_sync_cursors (stream, synced_through) VALUES ($1,$2)
       ON CONFLICT (stream) DO UPDATE SET synced_through = GREATEST(amazon_sync_cursors.synced_through, EXCLUDED.synced_through), last_success_at = NOW()`,
      [stream, through],
    );
  }
  async function cursorOf(stream) {
    const { rows } = await pool.query('SELECT synced_through FROM amazon_sync_cursors WHERE stream=$1', [stream]);
    return rows[0]?.synced_through ? new Date(rows[0].synced_through) : null;
  }

  /** Walk windows in order; stop the stream at the first failure so the cursor never skips a gap. */
  async function runWindows(stream, windows, runId, work) {
    const result = { windows: windows.length, done: 0, rows: 0, skipped: 0, failed: null };
    for (const w of windows) {
      if ((await chunkState(stream, w.start, w.end)) === 'done') { result.done += 1; await advanceCursor(stream, w.end); continue; }
      try {
        await markChunk(stream, w, runId, { status: 'running' });
        const out = await work(w);
        await markChunk(stream, w, runId, { status: 'done', rowsIn: out.rowsIn, rowsOut: out.rowsOut, reportId: out.reportId });
        await advanceCursor(stream, w.end);
        result.done += 1; result.rows += out.rowsOut || 0; result.skipped += out.skipped || 0;
      } catch (error) {
        await markChunk(stream, w, runId, { status: 'error', error: error.message }).catch(() => {});
        log.error?.(`[amazon-sync] ${stream} ${w.start.toISOString()} failed: ${error.message}`);
        result.failed = error.message;
        break;
      }
    }
    if (!result.skipped) delete result.skipped;
    return result;
  }

  async function windowsFor(stream, days, until) {
    const from = (await cursorOf(stream)) || floorDate(env);
    return buildWindows(from, until, days);
  }

  const reportStreams = {
    async orders(runId, until) {
      const { amazonOrderReportsHandler } = await loadHandlers();
      return runWindows('orders', await windowsFor('orders', STREAMS.orders.windowDays, until), runId, async w => {
        const r = await client.fetchReport({ reportType: STREAMS.orders.reportType, dataStartTime: w.start.toISOString(), dataEndTime: w.end.toISOString() });
        if (!r.buffer || rowCount(r.buffer) === 0) return { reportId: r.reportId };
        const afterFloor = dropOrdersBefore(r.buffer, floorDate(env));
        const { buffer, dropped: unshipped } = dropUnshippedOrderLines(afterFloor.buffer);
        const n = rowCount(buffer);
        // Nothing left to import is a finished window (not an importer error, which would also write a failed-upload row).
        if (n === 0) return { reportId: r.reportId, rowsIn: unshipped, rowsOut: 0, skipped: unshipped };
        const body = await invokeUploadHandler(amazonOrderReportsHandler, buffer, `spapi-orders-${w.start.toISOString().slice(0, 10)}.tsv`);
        log.info?.(`[amazon-sync] orders ${w.start.toISOString().slice(0, 10)}: ${n} lines in, ${body.inserted || 0} new, ${body.updated || 0} updated, ${body.skipped || 0} skipped by the importer, ${unshipped} not shipped or cancelled, ${afterFloor.dropped} before the floor`);
        return { reportId: r.reportId, rowsIn: n + unshipped, rowsOut: (body.inserted || 0) + (body.updated || 0), skipped: unshipped + (body.skipped || 0) };
      });
    },
    async shipments(runId, until) {
      const { calculateAmazonZone } = await loadHandlers();
      return runWindows('shipments', await windowsFor('shipments', STREAMS.shipments.windowDays, until), runId, async w => {
        const r = await client.fetchReport({ reportType: STREAMS.shipments.reportType, dataStartTime: w.start.toISOString(), dataEndTime: w.end.toISOString() });
        if (!r.buffer || rowCount(r.buffer) === 0) return { reportId: r.reportId };
        const rows = parseShipmentCentres(r.buffer.toString('utf8'));
        const out = await applyShipmentCentres(pool, rows, { calculateZone: calculateAmazonZone });
        if (out.unknownCentres.length) log.warn?.(`[amazon-sync] shipments: fulfilment centres missing from amazon_fc_master: ${out.unknownCentres.join(', ')}`);
        return { reportId: r.reportId, rowsIn: rows.length, rowsOut: out.updated };
      });
    },
    async returns_fba(runId, until) {
      const { amazonFbaReturnsHandler } = await loadHandlers();
      return runWindows('returns_fba', await windowsFor('returns_fba', STREAMS.returns_fba.windowDays, until), runId, async w => {
        const r = await client.fetchReport({ reportType: STREAMS.returns_fba.reportType, dataStartTime: w.start.toISOString(), dataEndTime: w.end.toISOString() });
        if (!r.buffer || rowCount(r.buffer) === 0) return { reportId: r.reportId };
        const n = rowCount(r.buffer);
        const body = await invokeUploadHandler(amazonFbaReturnsHandler, r.buffer, `spapi-fba-returns-${w.start.toISOString().slice(0, 10)}.tsv`);
        if (body.skipped) log.warn?.(`[amazon-sync] returns_fba ${w.start.toISOString().slice(0, 10)}: ${body.skipped} of ${n} rows skipped by the importer (see the upload log)`);
        return { reportId: r.reportId, rowsIn: n, rowsOut: (body.inserted || 0) + (body.updated || 0), skipped: body.skipped || 0 };
      });
    },
    async reimbursements(runId, until) {
      return runWindows('reimbursements', await windowsFor('reimbursements', STREAMS.reimbursements.windowDays, until), runId, async w => {
        const r = await client.fetchReport({ reportType: STREAMS.reimbursements.reportType, dataStartTime: w.start.toISOString(), dataEndTime: w.end.toISOString() });
        if (!r.buffer) return { reportId: r.reportId };
        const { rows, skipped, missing } = parseReimbursements(r.buffer.toString('utf8'));
        if (missing.length) throw new Error(`reimbursements report header changed: missing ${missing.join(', ')}`);
        return { reportId: r.reportId, rowsIn: rows.length, rowsOut: rows.length ? await upsertReimbursements(pool, rows) : 0, skipped };
      });
    },
  };

  /** The real V2 report is the original: a settlement built from Finances events for the same period is deleted (not updated in place; the ids differ), so it is never counted twice. */
  async function dropFinancesBuiltSettlement(start) {
    const { rows } = await pool.query(
      `SELECT settlement_id FROM amazon_settlements WHERE filename LIKE $1 AND settlement_start_date::date = $2::date`,
      [`${FINANCES_FILE_PREFIX}%`, start.toISOString().slice(0, 10)],
    );
    for (const { settlement_id: id } of rows) {
      await pool.query('DELETE FROM amazon_settlement_lines WHERE settlement_id = $1', [id]);
      await pool.query('DELETE FROM amazon_settlements WHERE settlement_id = $1', [id]);
    }
  }

  /** Settlement V2 reports are created by Amazon; list the DONE ones (<= 90 days old) and ingest the unseen ones. */
  async function settlements(runId) {
    const { processAmazonSettlementWorkbook } = await loadHandlers();
    const floor = floorDate(env);
    const reports = await collectPages(async token => {
      const r = await client.reports.list(token ? { nextToken: token } : { reportTypes: 'GET_V2_SETTLEMENT_REPORT_DATA_FLAT_FILE_V2', processingStatuses: 'DONE', pageSize: 100 });
      return { items: r.reports || [], next: r.nextToken };
    });
    const todo = reports.filter(r => r.reportDocumentId && new Date(r.dataEndTime) > floor).sort((a, b) => a.dataStartTime.localeCompare(b.dataStartTime));
    const windows = todo.map(r => ({ start: new Date(r.dataStartTime), end: new Date(r.dataEndTime), report: r }));
    const result = await runWindows('settlements', windows, runId, async w => {
      const buffer = await client.downloadReport(w.report.reportDocumentId);
      await dropFinancesBuiltSettlement(w.start);
      const body = await processAmazonSettlementWorkbook({ buffer, filename: `spapi-settlement-${w.report.reportId}.tsv` });
      return { reportId: w.report.reportId, rowsIn: body.total, rowsOut: body.linesInserted, skipped: body.skipped || 0 };
    });
    // The listing is every report Amazon has published, and all are stored. Amazon issues a report only when a settlement period closes,
    // so the last report's end can lag weeks behind; without this the catch-up would re-run this stream for ever with nothing new.
    // An empty listing proves nothing (a permission problem looks the same), so it leaves the cursor alone.
    if (!result.failed && reports.length) await advanceCursor('settlements', new Date(+now() - 3 * 3_600_000));
    return result;
  }

  /**
   * Settlements older than the 90-day V2 report window, checked against Finances events.
   * - A stored settlement from a real V2 file is the original: it is only verified (same period and total), never replaced.
   * - A stored settlement we built earlier from Finances is rebuilt in place (idempotent).
   * - No stored settlement (a period nobody uploaded): built from the events under the group's Amazon id, so the gap is filled.
   * Lines that do not add up to the group total are refused and show up as a failing chunk.
   */
  async function settlementsHistory(runId) {
    const { processAmazonSettlementWorkbook } = await loadHandlers();
    const floor = floorDate(env);
    const until = new Date(+now() - 5 * 60_000);
    const covered = new Set((await collectPages(async token => {
      const r = await client.reports.list(token ? { nextToken: token } : { reportTypes: 'GET_V2_SETTLEMENT_REPORT_DATA_FLAT_FILE_V2', processingStatuses: 'DONE', pageSize: 100 });
      return { items: r.reports || [], next: r.nextToken };
    })).map(r => new Date(r.dataStartTime).toISOString().slice(0, 16)));
    const groups = [];
    for (const w of buildWindows(new Date(+floor - 8 * DAY), until, 170)) { // Finances returns nothing for ranges over 180 days
      groups.push(...await collectPages(async token => {
        const r = await client.finances.groups(token ? { NextToken: token } : { FinancialEventGroupStartedAfter: w.start.toISOString(), FinancialEventGroupStartedBefore: w.end.toISOString(), MaxResultsPerPage: 100 });
        return { items: r.payload?.FinancialEventGroupList || [], next: r.payload?.NextToken };
      }));
    }
    const windows = groups
      .filter(g => g.ProcessingStatus === 'Closed' && new Date(g.FinancialEventGroupEnd) > floor && !covered.has(new Date(g.FinancialEventGroupStart).toISOString().slice(0, 16)))
      .sort((a, b) => a.FinancialEventGroupStart.localeCompare(b.FinancialEventGroupStart))
      .map(g => ({ start: new Date(g.FinancialEventGroupStart), end: new Date(g.FinancialEventGroupEnd), group: g }));
    const result = await runWindows('settlements_history', windows, runId, async ({ group }) => {
      const total = Number(group.OriginalTotal?.CurrencyAmount);
      const { rows } = await pool.query(
        `SELECT settlement_id, filename FROM amazon_settlements WHERE settlement_start_date::date = $1::date AND ABS(total_amount - $2) < 0.02`,
        [group.FinancialEventGroupStart.slice(0, 10), total],
      );
      if (rows.length > 1) throw new Error(`ambiguous stored settlements for group starting ${group.FinancialEventGroupStart.slice(0, 10)} with total ${total}`);
      if (rows.length === 1 && !String(rows[0].filename || '').startsWith(FINANCES_FILE_PREFIX)) return { rowsIn: 0, rowsOut: 0 }; // original V2 data kept
      const settlementId = rows[0]?.settlement_id || group.FinancialEventGroupId;
      const pages = await collectPages(async token => {
        const r = await client.finances.eventsByGroup(group.FinancialEventGroupId, token ? { NextToken: token } : { MaxResultsPerPage: 100 });
        return { items: [r.payload?.FinancialEvents || {}], next: r.payload?.NextToken };
      });
      const built = buildSettlementRows(group, mergeEventPages(pages), settlementId);
      if (built.warnings.length) log.warn?.(`[amazon-sync] settlements_history ${settlementId}: ${built.warnings.join('; ').slice(0, 400)}`); // an unmapped fee or adjustment type is treated as other income/cost: review it
      const body = await processAmazonSettlementWorkbook({ buffer: toV2Tsv(built), filename: `${FINANCES_FILE_PREFIX}${settlementId}.tsv` });
      return { rowsIn: built.rows.length, rowsOut: body.linesInserted, skipped: body.skipped || 0 };
    });
    // A pass that built or verified every group moves the cursor to now, so the first fetch counts it done. A pass cut short
    // (failure, killed process) leaves the cursor at the last finished group, so the stream stays behind and the catch-up runs it again.
    if (!result.failed) await advanceCursor('settlements_history', until);
    return result;
  }

  /** COD / prepaid per order from searchOrders payment executions, 3-day chunks (0.0056 req/s makes this the slow stream). */
  async function payments(runId, until, { budgetMs = Number(env.AMAZON_SYNC_PAYMENTS_BUDGET_MS) || 3 * 3_600_000 } = {}) {
    const deadline = +now() + budgetMs;
    // 3-day chunks: the searchOrders quota (about 100 orders per 3 minutes sustained) is the bottleneck, so a chunk is ~40 minutes.
    const budgeted = await windowsFor('payments', 3, until);
    const result = { windows: budgeted.length, done: 0, rows: 0, failed: null, deferred: 0 };
    for (const w of budgeted) {
      if (+now() > deadline) { result.deferred = budgeted.length - result.done; break; }
      const sub = await runWindows('payments', [w], runId, async win => {
        const updates = new Map();
        await collectPages(async token => {
          // Amazon requires the same filters on every page; only the token is added.
          const base = { lastUpdatedAfter: win.start.toISOString(), lastUpdatedBefore: win.end.toISOString(), maxResultsPerPage: 100, includedData: 'PAYMENT' };
          const r = await client.orders.search(token ? { ...base, paginationToken: token } : base);
          for (const o of r.orders || []) { const pm = paymentMethodOf(o); if (pm) updates.set(o.orderId, pm); }
          return { items: [], next: r.pagination?.nextToken };
        });
        const ids = [...updates.keys()]; let changed = 0;
        await forEachDbBatch(ids, 2, async batch => {
          const res = await pool.query(
            `UPDATE orders o SET payment_method = v.pm FROM unnest($1::text[], $2::text[]) AS v(oid, pm)
             WHERE o.marketplace = 'amazon' AND o.order_id = v.oid AND o.payment_method IS DISTINCT FROM v.pm`,
            [batch, batch.map(id => updates.get(id))],
          );
          changed += res.rowCount;
        });
        return { rowsIn: ids.length, rowsOut: changed };
      });
      result.done += sub.done; result.rows += sub.rows;
      if (sub.failed) { result.failed = sub.failed; break; }
    }
    return result;
  }

  /** One full run. Returns the run summary; never throws for a stream failure (recorded as partial). */
  async function run({ trigger = 'manual', streams = DEFAULT_STREAM_ORDER, until } = {}) {
    const client_ = await pool.connect();
    try {
      const { rows: [{ locked }] } = await client_.query('SELECT pg_try_advisory_lock($1) AS locked', [SYNC_LOCK_KEY]);
      if (!locked) return { skipped: 'another sync run holds the lock' };
      // Holding the advisory lock proves no other run is alive, so any row still 'running' was left by a process that died.
      await pool.query(`UPDATE amazon_sync_runs SET status = 'error', finished_at = NOW(), error_msg = 'interrupted: the process stopped before this run finished' WHERE status = 'running'`);
      const { rows: [{ id: runId }] } = await pool.query('INSERT INTO amazon_sync_runs (trigger) VALUES ($1) RETURNING id', [trigger]);
      const horizon = until || new Date(+now() - 3 * 3_600_000); // reports can lag; never ask for the last 3 hours
      const summary = {}; let failed = false;
      try {
        for (const stream of streams) {
          const fn = stream === 'settlements' ? settlements : stream === 'settlements_history' ? settlementsHistory : stream === 'payments' ? payments : reportStreams[stream];
          if (!fn) { summary[stream] = { failed: 'unknown stream' }; failed = true; continue; }
          // Returns and payment flags are written onto existing orders, so they must not run ahead of the orders that landed:
          // a chunk marked done for a window whose orders failed would never be revisited.
          // Also when orders is not part of this run: it is the stored orders cursor that says which orders exist.
          const dependsOnOrders = stream === 'shipments' || stream === 'returns_fba' || stream === 'payments';
          const streamUntil = dependsOnOrders ? new Date(Math.min(+horizon, +((await cursorOf('orders')) || 0))) : horizon;
          // One stream's failure (a report quota, a Finances outage) must not starve the streams after it: record it and go on.
          try { summary[stream] = await fn(runId, streamUntil); } catch (error) { summary[stream] = { failed: String(error.message).slice(0, 500) }; log.error?.(`[amazon-sync] ${stream} failed: ${error.message}`); }
          if (summary[stream].failed) failed = true;
        }
        if (streams.includes('orders') || streams.includes('returns_fba')) {
          try { await pool.query(ORDER_RETURN_FLAGS_SQL); await pool.query(ORDER_FNSKU_FILL_SQL); }
          catch (error) { log.error?.(`[amazon-sync] order flag reconcile failed: ${error.message}`); summary.reconcile = { failed: error.message }; failed = true; }
        }
        const status = failed ? 'partial' : 'ok';
        await pool.query('UPDATE amazon_sync_runs SET status=$2, finished_at=NOW(), summary=$3 WHERE id=$1', [runId, status, JSON.stringify(summary)]);
        return { runId, status, summary };
      } catch (error) {
        await pool.query('UPDATE amazon_sync_runs SET status=\'error\', finished_at=NOW(), summary=$2, error_msg=$3 WHERE id=$1', [runId, JSON.stringify(summary), String(error.message).slice(0, 500)]).catch(() => {});
        throw error;
      } finally {
        invalidate();
      }
    } finally {
      await client_.query('SELECT pg_advisory_unlock($1)', [SYNC_LOCK_KEY]).catch(() => {});
      client_.release();
    }
  }

  return { run, streams: { ...reportStreams, settlements, settlementsHistory, payments } };
}

// ---- weekly scheduling -------------------------------------------------------

/** The most recent occurrence (<= now) of weekday/hour in IST. weekday 0=Sunday. */
export function lastScheduledAt(now, weekday = 1, hourIst = 3) {
  const ist = new Date(+now + 5.5 * 3_600_000); // shift so UTC getters read IST wall time
  let d = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), hourIst, 0, 0);
  d -= ((ist.getUTCDay() - weekday + 7) % 7) * DAY;
  if (d > +ist) d -= 7 * DAY;
  return new Date(d - 5.5 * 3_600_000);
}

/** True when this week's scheduled slot has passed and no scheduled run has started since (errors retry after 2 h). */
export async function syncIsDue(pool, now = new Date(), env = process.env) {
  const slot = lastScheduledAt(now, Number(env.AMAZON_SYNC_WEEKDAY ?? 1), Number(env.AMAZON_SYNC_HOUR_IST ?? 3));
  const { rows } = await pool.query(
    `SELECT status, started_at FROM amazon_sync_runs WHERE trigger = 'schedule' AND started_at >= $1 ORDER BY started_at DESC`, [slot]);
  // A 'running' row older than STALE_RUN_MS belongs to a process that died (deploy, crash): it must not block the schedule.
  if (rows.some(r => r.status === 'ok' || (r.status === 'running' && +now - +new Date(r.started_at) < STALE_RUN_MS))) return false;
  const last = rows[0];
  return !last || +now - +new Date(last.started_at) >= 2 * 3_600_000;
}

const STREAM_LABELS = Object.freeze({
  orders: 'Orders', shipments: 'Warehouse per order (QWHF)', returns_fba: 'FBA returns', reimbursements: 'Reimbursements',
  settlements: 'Settlements (payments)', settlements_history: 'Older settlements (Finances API)', payments: 'COD / prepaid',
});

// A chunk that still needs work: failed, or stuck "running" past the stale limit ($1 = that limit), and still ahead of its stream's
// cursor. A failed window the cursor has since passed no longer counts: the final window of each run ends at "now minus 3 h", so
// the next run uses a new key and the old row would otherwise stay failed forever. settlements_history advances its cursor only
// after a full pass with no failure, so its failed groups stay counted until then.
export const UNRESOLVED_CHUNK_SQL = `(c.status = 'error' OR (c.status = 'running' AND c.updated_at < $1))
  AND (k.synced_through IS NULL OR c.window_end > k.synced_through)`;

/**
 * Where the first fetch stands: for every stream, how far its cursor has moved from the floor (1 April) towards today.
 * A stream is complete once its cursor is within CAUGHT_UP_WITHIN_DAYS of now; settlements_history is complete once a full pass moved its
 * cursor to now (a cut-short pass leaves it at the last finished group). Chunk errors never change the cursor
 * rule: a failing window is retried, and the cursor only moves over contiguous done chunks.
 */
export async function firstFetchProgress(pool, now = new Date(), env = process.env) {
  const floor = floorDate(env);
  const horizon = new Date(+now - 3 * 3_600_000);
  const staleBefore = new Date(+now - STALE_RUN_MS);
  const [cur, chunk, run] = await Promise.all([
    pool.query('SELECT stream, synced_through, last_success_at FROM amazon_sync_cursors'),
    pool.query(`SELECT c.stream, COUNT(*) FILTER (WHERE c.status = 'done')::int AS done,
                       COUNT(DISTINCT c.window_start) FILTER (WHERE ${UNRESOLVED_CHUNK_SQL})::int AS unresolved,
                       (ARRAY_AGG(c.last_error ORDER BY c.updated_at DESC) FILTER (WHERE ${UNRESOLVED_CHUNK_SQL} AND c.status = 'error'))[1] AS last_error
                  FROM amazon_sync_chunks c LEFT JOIN amazon_sync_cursors k ON k.stream = c.stream GROUP BY c.stream`, [staleBefore]),
    pool.query(`SELECT COUNT(*)::int AS running FROM amazon_sync_runs WHERE status = 'running' AND started_at > $1`, [staleBefore]),
  ]);
  const cursors = new Map(cur.rows.map(r => [r.stream, r]));
  const chunks = new Map(chunk.rows.map(r => [r.stream, r]));
  const running = Number(run.rows[0]?.running || 0) > 0;
  const span = Math.max(+horizon - +floor, 1);
  const streams = FIRST_FETCH_STREAMS.map(stream => {
    const c = cursors.get(stream); const k = chunks.get(stream) || { done: 0, unresolved: 0, last_error: null };
    const through = c?.synced_through ? new Date(c.synced_through) : null;
    const complete = Boolean(through) && !k.unresolved && +now - +through <= CAUGHT_UP_WITHIN_DAYS[stream] * DAY;
    const percent = complete ? 100 : through ? Math.min(99, Math.max(0, Math.floor(((+through - +floor) / span) * 100))) : 0;
    const state = complete ? 'complete' : k.unresolved ? 'failing' : running ? 'running' : through ? 'behind' : 'waiting';
    return { stream, label: STREAM_LABELS[stream], syncedThrough: through ? through.toISOString() : null, lastSuccessAt: c?.last_success_at ?? null,
      percent, state, chunksDone: k.done, chunksFailing: k.unresolved, lastError: k.unresolved ? k.last_error : null };
  });
  // A first window that fails (or is running) before any cursor exists is already in progress.
  const state = streams.every(x => x.state === 'complete') ? 'complete' : streams.some(x => x.state !== 'waiting') ? 'in_progress' : 'not_started';
  // Rounding down: a stream that is not caught up must never lift the total to 100 %.
  const percent = state === 'complete' ? 100 : Math.min(99, Math.floor(streams.reduce((n, x) => n + x.percent, 0) / streams.length));
  return { floor: floor.toISOString(), state, percent, running, streams };
}

/**
 * The streams a catch-up pass should run, or [] when none is due. A first fetch (or any long outage) needs many passes: the
 * report quotas and the Orders API (~100 orders per 3 minutes) cap what one pass can do. Due when orders have synced once
 * (the weekly run does that), some stream is behind, nothing is running, and the last catch-up pass finished long enough
 * ago (15 min after success, 2 h after a failure). Orders always run first: the other streams are capped at its cursor.
 */
export async function catchUpStreams(pool, now = new Date(), env = process.env) {
  const progress = await firstFetchProgress(pool, now, env);
  const behind = progress.streams.filter(x => x.state !== 'complete').map(x => x.stream);
  const ordersSynced = progress.streams[0].syncedThrough;
  if (!behind.length || progress.running || !ordersSynced) return [];
  const { rows: recent } = await pool.query(
    `SELECT status, COALESCE(finished_at, started_at) AS at FROM amazon_sync_runs WHERE trigger = 'backfill' ORDER BY id DESC LIMIT 8`);
  const [last] = recent;
  if (last?.at) {
    // After a good pass wait 15 min; after failed passes back off 2 h, 4 h, 8 h ... up to a day, so a stream that cannot succeed
    // (an unbalanced Finances group, a missing role) is retried and alerted about once a day, not every two hours.
    const firstOk = recent.findIndex(r => r.status === 'ok');
    const failedInARow = firstOk === -1 ? recent.length : firstOk;
    const wait = last.status === 'ok' ? 15 * 60_000 : Math.min(24 * 3_600_000, 2 * 3_600_000 * 2 ** Math.max(0, failedInARow - 1));
    if (+now - +new Date(last.at) < wait) return [];
  }
  return FIRST_FETCH_STREAMS.filter(x => x === 'orders' || behind.includes(x));
}

/**
 * Mark runs left 'running' by a process that died (deploy, crash). Only safe while nobody holds the sync lock, so it takes the
 * lock first; a live run keeps it and nothing is touched. Without this a dead row blocks the catch-up, the weekly slot and
 * manual starts for 12 h, because only a new run used to reap it.
 */
export async function reapInterruptedRuns(pool) {
  const client = await pool.connect();
  try {
    const { rows: [{ locked }] } = await client.query('SELECT pg_try_advisory_lock($1) AS locked', [SYNC_LOCK_KEY]);
    if (!locked) return 0;
    try {
      const r = await client.query(`UPDATE amazon_sync_runs SET status = 'error', finished_at = NOW(), error_msg = 'interrupted: the process stopped before this run finished' WHERE status = 'running'`);
      return r.rowCount || 0;
    } finally { await client.query('SELECT pg_advisory_unlock($1)', [SYNC_LOCK_KEY]).catch(() => {}); }
  } finally { client.release(); }
}

export function startAmazonSyncScheduler({ pool, engine, runInBackground, env = process.env, log = console }) {
  if (!/^(1|true|yes)$/i.test(String(env.AMAZON_SYNC_ENABLED || ''))) return null;
  const slotOf = now => lastScheduledAt(now, Number(env.AMAZON_SYNC_WEEKDAY ?? 1), Number(env.AMAZON_SYNC_HOUR_IST ?? 3));
  const tick = () => {
    if (featureUnavailable('amazon-sync')) return;
    reapInterruptedRuns(pool).catch(error => log.warn?.('[amazon-sync] could not reap interrupted runs:', error.message))
      .then(() => syncIsDue(pool, new Date(), env))
      .then(async due => {
        if (due) return runInBackground('amazon-sync', () => engine.run({ trigger: 'schedule' }));
        // First fetch / catch-up: whatever is still behind, orders first (the others are capped at the orders that landed).
        const streams = await catchUpStreams(pool, new Date(), env);
        if (streams.length) return runInBackground('amazon-sync', () => engine.run({ trigger: 'backfill', streams }));
      })
      .catch(error => log.warn?.('[amazon-sync] schedule check failed:', error.message))
      .then(() => { const now = new Date(); return raiseSyncAlerts(pool, { now, slot: slotOf(now), log }); });
  };
  const timer = setInterval(tick, Math.max(Number(env.AMAZON_SYNC_CHECK_MS) || 1_800_000, 60_000));
  timer.unref?.();
  setTimeout(tick, 60_000).unref?.(); // catch up after a restart or deploy that crossed the slot
  return timer;
}
