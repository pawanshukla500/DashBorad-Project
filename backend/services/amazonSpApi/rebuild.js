/**
 * Scoped reset of Amazon data from a cut-off date, so the SP-API sync can refetch it.
 *
 * Deletes ONLY marketplace='amazon' rows on or after `since` (orders by order_date,
 * returns by their effective return date, never Flex returns: no API source exists) plus the rows that hang off them. Settlements
 * are never deleted here: the sync replaces each settlement in place by settlement_id,
 * which is the same result without a gap and also covers the settlement that straddles
 * the cut-off. Everything runs in one transaction under the sync advisory lock, so a
 * failure leaves the database exactly as it was.
 */
import fs from 'node:fs';
import { SYNC_LOCK_KEY } from './sync.js';

export const BACKUP_MAX_AGE_MS = 24 * 3_600_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const RETURN_DATE_SQL = 'COALESCE(return_date, return_requested_date, return_approval_date)';

export class RebuildRefused extends Error {}

/** A usable backup is a non-empty file written in the last 24 h. */
export function assertFreshBackup(file, { now = Date.now(), stat = fs.statSync } = {}) {
  if (!file) throw new RebuildRefused('A backup file is required (--backup=<pg_dump file>).');
  let st;
  try { st = stat(file); } catch { throw new RebuildRefused(`Backup file not found: ${file}`); }
  if (!st.isFile() || st.size <= 0) throw new RebuildRefused('Backup file is empty.');
  if (now - st.mtimeMs > BACKUP_MAX_AGE_MS) throw new RebuildRefused('Backup file is older than 24 hours; take a fresh one.');
  return { file, bytes: st.size };
}

// Temp tables pin the id sets first, so every later delete uses the same rows.
export const SCOPE_SQL = [
  `CREATE TEMP TABLE _amz_del_orders ON COMMIT DROP AS
     SELECT id, order_id, sku, order_item_id FROM orders
      WHERE marketplace = 'amazon' AND order_date >= $1::date`,
  `CREATE TEMP TABLE _amz_del_returns ON COMMIT DROP AS
     SELECT id, order_id, sku, order_item_id FROM returns
      WHERE marketplace = 'amazon' AND ${RETURN_DATE_SQL} >= $1::date
        AND COALESCE(fulfilment_type, '') <> 'Flex'`, // Flex (QWHF) returns come only from the RMA upload; the API cannot refetch them
];

// [label, sql]. Order matters: dependents before parents. Each statement names its scope.
export const DELETE_SQL = [
  ['amazon_sale_order_shipments', `DELETE FROM amazon_sale_order_shipments s USING _amz_del_orders d WHERE s.order_id = d.order_id AND s.sku = d.sku`],
  ['returns_received', `DELETE FROM returns_received WHERE marketplace = 'amazon' AND order_item_id IN (SELECT order_item_id FROM _amz_del_returns)`],
  ['return_tracking', `DELETE FROM return_tracking WHERE marketplace = 'amazon' AND order_item_id IN (SELECT order_item_id FROM _amz_del_returns)`],
  ['order_spf_tracking', `DELETE FROM order_spf_tracking WHERE order_item_id IN (SELECT order_item_id FROM _amz_del_orders WHERE order_item_id IS NOT NULL)`],
  ['fee_disputes', `DELETE FROM fee_disputes WHERE order_item_id IN (SELECT order_item_id FROM _amz_del_orders WHERE order_item_id IS NOT NULL)`],
  ['returns', `DELETE FROM returns WHERE id IN (SELECT id FROM _amz_del_returns)`],
  ['orders', `DELETE FROM orders WHERE id IN (SELECT id FROM _amz_del_orders)`],
];

// Kept (pre-cut-off) orders whose return was just deleted would still say Returned/RTO.
// Only orders that actually lost a return are touched; the refetch sets the flags again.
const LOST_RETURN_SQL = `FROM orders o
  WHERE o.marketplace = 'amazon' AND o.order_date < $1::date AND o.return_type IS NOT NULL
    AND EXISTS (SELECT 1 FROM _amz_del_returns d WHERE d.order_id = o.order_id AND d.sku = o.sku)
    AND NOT EXISTS (SELECT 1 FROM returns r WHERE r.marketplace = 'amazon' AND r.order_id = o.order_id AND r.sku = o.sku
                      AND r.id NOT IN (SELECT id FROM _amz_del_returns))`;
export const REPAIR_SQL = `UPDATE orders o SET return_type = NULL,
    orders_status = CASE WHEN o.orders_status IN ('Returned', 'RTO') THEN 'Delivered' ELSE o.orders_status END
  WHERE o.id IN (SELECT o.id ${LOST_RETURN_SQL})`;

const COUNT_SQL = [
  ['orders', `SELECT COUNT(*)::int n FROM _amz_del_orders`],
  ['returns', `SELECT COUNT(*)::int n FROM _amz_del_returns`],
  ['kept_orders_to_repair', `SELECT COUNT(*)::int n ${LOST_RETURN_SQL}`],
];

/**
 * @param {import('pg').Pool} pool
 * @param {{since:string, apply?:boolean, backupFile?:string, backupCheck?:Function, refresh?:Function, invalidate?:Function}} opts
 * Dry run (apply=false) counts what would go and always rolls back.
 */
export async function rebuildAmazonFrom(pool, { since, apply = false, backupFile, backupCheck = assertFreshBackup, refresh, invalidate } = {}) {
  if (!DATE_RE.test(String(since))) throw new RebuildRefused('since must be YYYY-MM-DD.');
  const backup = apply ? backupCheck(backupFile) : null;
  const client = await pool.connect();
  const report = { since, apply, backup, deleted: {}, wouldDelete: {} };
  let inTx = false;
  try {
    const lock = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [SYNC_LOCK_KEY]);
    if (!lock.rows[0]?.ok) throw new RebuildRefused('An Amazon sync is running; wait for it to finish.');
    await client.query('BEGIN'); inTx = true;
    await client.query(`SET LOCAL lock_timeout = '10s'`);
    for (const sql of SCOPE_SQL) await client.query(sql, [since]);
    for (const [key, sql] of COUNT_SQL) report.wouldDelete[key] = (await client.query(sql, sql.includes('$1') ? [since] : [])).rows[0].n;
    if (!apply) { await client.query('ROLLBACK'); inTx = false; return report; }

    for (const [table, sql] of DELETE_SQL) report.deleted[table] = (await client.query(sql)).rowCount;
    report.deleted.orders_repaired = (await client.query(REPAIR_SQL, [since])).rowCount;
    await client.query('COMMIT'); inTx = false;
    // Totals are derived data: rebuilding them after the commit cannot lose rows.
    if (refresh) await refresh(pool);
    if (invalidate) invalidate();
    return report;
  } catch (e) {
    if (inTx) await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [SYNC_LOCK_KEY]).catch(() => {});
    client.release();
  }
}
