/**
 * Scoped, restorable backup of exactly the rows rebuild.js deletes or edits (no pg_dump needed).
 * One gzip NDJSON line per row: {"t": table, "r": row}. Written 0600, never inside the repository.
 * Restore re-inserts missing rows by primary key (ON CONFLICT DO NOTHING) and puts back the two
 * order columns the reset rewrites, so it is safe to run on a database where nothing was lost.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { SCOPE_SQL } from './rebuild.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const FETCH = 1000;
const RESTORE_BATCH = 500;

// [table, SELECT over the temp scope tables]. Orders include kept orders whose return is deleted (their flags are rewritten).
export const BACKUP_SELECTS = [
  ['orders', `SELECT row_to_json(o)::text AS r FROM orders o WHERE o.id IN (SELECT id FROM _amz_del_orders)
      OR (o.marketplace = 'amazon' AND EXISTS (SELECT 1 FROM _amz_del_returns d WHERE d.order_id = o.order_id AND d.sku = o.sku))`],
  ['returns', `SELECT row_to_json(t)::text AS r FROM returns t WHERE t.id IN (SELECT id FROM _amz_del_returns)`],
  ['returns_received', `SELECT row_to_json(t)::text AS r FROM returns_received t WHERE t.marketplace = 'amazon' AND t.order_item_id IN (SELECT order_item_id FROM _amz_del_returns)`],
  ['return_tracking', `SELECT row_to_json(t)::text AS r FROM return_tracking t WHERE t.marketplace = 'amazon' AND t.order_item_id IN (SELECT order_item_id FROM _amz_del_returns)`],
  ['order_spf_tracking', `SELECT row_to_json(t)::text AS r FROM order_spf_tracking t WHERE t.order_item_id IN (SELECT order_item_id FROM _amz_del_orders WHERE order_item_id IS NOT NULL)`],
  ['fee_disputes', `SELECT row_to_json(t)::text AS r FROM fee_disputes t WHERE t.order_item_id IN (SELECT order_item_id FROM _amz_del_orders WHERE order_item_id IS NOT NULL)`],
  ['amazon_sale_order_shipments', `SELECT row_to_json(t)::text AS r FROM amazon_sale_order_shipments t JOIN _amz_del_orders d ON d.order_id = t.order_id AND d.sku = t.sku`],
];
const TABLES = new Set(BACKUP_SELECTS.map(([t]) => t));

// A row is kept as the raw JSON text PostgreSQL produced: parsing it in JavaScript would round bigint ids above 2^53 (orders.id is one).
const LINE = /^\{"t":"([a-z_]+)","r":(.*)\}$/s;
function splitLine(line) {
  const m = LINE.exec(line);
  if (!m) throw new Error('Malformed backup line');
  return { t: m[1], raw: m[2] };
}

export function assertSafeBackupPath(file, root = REPO_ROOT) {
  const abs = path.resolve(file);
  if (abs === root || abs.startsWith(root + path.sep)) throw new Error('Backup must be written outside the repository (it holds business data).');
  return abs;
}

export async function writeScopedBackup(pool, { since, file }) {
  const abs = assertSafeBackupPath(file);
  const client = await pool.connect(); // before the file exists, so a connection failure leaves nothing behind
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const out = zlib.createGzip();
  const sink = fs.createWriteStream(abs, { mode: 0o600 });
  const done = new Promise((res, rej) => { sink.on('finish', res); sink.on('error', rej); out.on('error', rej); });
  out.pipe(sink);
  const counts = {};
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    for (const sql of SCOPE_SQL) await client.query(sql, [since]);
    for (const [table, sql] of BACKUP_SELECTS) {
      counts[table] = 0;
      await client.query(`DECLARE bk CURSOR FOR ${sql}`);
      for (;;) {
        const { rows } = await client.query(`FETCH ${FETCH} FROM bk`);
        if (!rows.length) break;
        for (const { r } of rows) { if (!out.write(`{"t":"${table}","r":${r}}\n`)) await new Promise(res => out.once('drain', res)); }
        counts[table] += rows.length;
      }
      await client.query('CLOSE bk');
    }
    await client.query('ROLLBACK'); // only temp tables were written; nothing to commit
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    out.destroy(); fs.rmSync(abs, { force: true });
    throw e;
  } finally { client.release(); }
  out.end(); await done;
  return { file: abs, counts, bytes: fs.statSync(abs).size };
}

export async function restoreScopedBackup(pool, { file }) {
  if (!file || !fs.existsSync(file)) throw new Error(`Backup file not found: ${file}`);
  const client = await pool.connect();
  const restored = {}; let buffer = []; let table = null;
  const flush = async () => {
    if (!buffer.length) return;
    const json = `[${buffer.join(',')}]`;
    const res = await client.query(`INSERT INTO ${table} SELECT * FROM jsonb_populate_recordset(null::${table}, $1::jsonb) ON CONFLICT DO NOTHING`, [json]);
    restored[table] = (restored[table] || 0) + res.rowCount;
    if (table === 'orders') { // kept orders had their return flags rewritten: put the originals back
      await client.query(`UPDATE orders o SET return_type = b.return_type, orders_status = b.orders_status
        FROM jsonb_populate_recordset(null::orders, $1::jsonb) b WHERE o.id = b.id`, [json]);
    }
    buffer = [];
  };
  try {
    await client.query('BEGIN');
    // Created only now: readline starts reading at once, and lines emitted before the loop attaches would be lost.
    const rl = readline.createInterface({ input: fs.createReadStream(file).pipe(zlib.createGunzip()), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line) continue;
      const { t, raw } = splitLine(line);
      if (!TABLES.has(t)) throw new Error(`Unexpected table in backup: ${t}`); // table name is interpolated, so allow-list it
      if (t !== table || buffer.length >= RESTORE_BATCH) { await flush(); table = t; }
      buffer.push(raw);
    }
    await flush();
    await client.query('COMMIT');
    return { restored };
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
}

// Columns the Amazon order report never carries (FNSKU, warehouse, zone, weight slab, HSN, VB EXPORT SKU, ...) came from
// the manual Sale Orders upload. After a refetch they are copied back from the backup into the empty cells of the
// matching (order_id, sku) row. Amazon's own values always win (COALESCE), and the return flags are left to the sync.
const ENRICHMENT_SKIP = new Set(['id', 'order_id', 'sku', 'marketplace', 'order_item_id', 'return_type', 'orders_status']);

export async function restoreOrderEnrichment(pool, { file }) {
  if (!file || !fs.existsSync(file)) throw new Error(`Backup file not found: ${file}`);
  const { rows: cols } = await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'orders'`);
  const quoted = cols.map(c => c.column_name).filter(c => !ENRICHMENT_SKIP.has(c)).map(c => `"${c.replace(/"/g, '""')}"`);
  const set = quoted.map(c => `${c} = COALESCE(o.${c}, b.${c})`).join(', ');
  const client = await pool.connect();
  let updated = 0; let buffer = [];
  const flush = async () => {
    if (!buffer.length) return;
    const res = await client.query(`UPDATE orders o SET ${set} FROM jsonb_populate_recordset(null::orders, $1::jsonb) b
      WHERE o.marketplace = 'amazon' AND o.order_id = b.order_id AND o.sku = b.sku`, [`[${buffer.join(',')}]`]);
    updated += res.rowCount; buffer = [];
  };
  try {
    await client.query('BEGIN');
    const rl = readline.createInterface({ input: fs.createReadStream(file).pipe(zlib.createGunzip()), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line) continue;
      const { t, raw } = splitLine(line);
      if (t !== 'orders') continue;
      buffer.push(raw);
      if (buffer.length >= RESTORE_BATCH) await flush();
    }
    await flush();
    await client.query('COMMIT');
    return { updated };
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
}
