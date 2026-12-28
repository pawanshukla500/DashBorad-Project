// Stored report totals on real PostgreSQL: a report answers the same from the store as from the live query, any write to a
// source sends it back to the live query, and every table a store is built from carries its trigger.
// Needs RATECARD_TEST_DATABASE_URL (loopback fixture database); works in a database of its own, dropped afterwards.
// All ids and amounts are synthetic.
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const url = process.env.RATECARD_TEST_DATABASE_URL;

const PATHS = [
  '/settlement/trend',
  '/settlement/trend?groupBy=week&startDate=2026-07-01&endDate=2026-08-31',
  ...['', 'flipkart', 'amazon', 'myntra', 'myntra_vb', 'myntra_ej', 'meesho'].flatMap(mp => [
    `/settlement/monthly-statement?marketplace=${mp}`,
    `/settlement/sale-statement?marketplace=${mp}`,
  ]),
];

describe.skipIf(!url)('Stored report totals (PostgreSQL)', () => {
  const name = `store_${randomUUID().replaceAll('-', '')}`;
  let admin, db, pool, store, server, base;

  const query = (sql, values) => pool.query(sql, values);
  const get = async path => {
    const res = await fetch(`${base}${path}`);
    const body = await res.json();
    expect(res.status, `${path}: ${body.error}`).toBe(200);
    return body;
  };
  const answers = async () => {
    const out = {};
    for (const path of PATHS) out[path] = await get(path);
    return out;
  };
  const dirty = async () => (await query('SELECT COUNT(*)::int AS marks FROM report_store_dirty')).rows[0].marks;
  const build = async () => expect(await store.buildStore(pool, store.SETTLEMENT_DAYS)).toBe(true);
  const flipkart = (item, date, bank, sale, commission) => query(
    `INSERT INTO fk_settlement_orders (order_item_id, order_id, payment_date, bank_settlement, sale_amount, commission, marketplace_fee, refund)
     VALUES ($1, $1, $2, $3, $4, $5, $5, 0)`, [item, date, bank, sale, commission]);
  /** A marketplace's monthly net, the figure a stale store would get wrong. */
  const net = async mp => (await get(`/settlement/monthly-statement?marketplace=${mp}`)).data
    .filter(row => row.description === 'NET SETTLED').reduce((sum, row) => sum + row.net, 0);
  // Changes the store without touching a source: the report shows it only when it reads the store.
  const reportsReadTheStore = async () => {
    const before = await net('flipkart');
    await query("UPDATE report_settlement_days SET bank_settlement = bank_settlement + 1000 WHERE marketplace = 'flipkart'");
    const reads = (await net('flipkart')) !== before;
    await query("UPDATE report_settlement_days SET bank_settlement = bank_settlement - 1000 WHERE marketplace = 'flipkart'");
    return reads;
  };

  beforeAll(async () => {
    const target = new URL(url);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) || target.pathname !== '/ratecard_fixture') {
      throw new Error('Integration tests require an isolated loopback ratecard_fixture database.');
    }
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    target.pathname = `/${name}`;
    vi.stubEnv('DATABASE_URL', target.href);
    vi.stubEnv('PG_SSL', 'false');
    vi.stubEnv('RUN_SCHEMA_MIGRATIONS', 'true');
    vi.stubEnv('REPORT_CACHE_TTL_MS', '0');
    db = await import('../db/index.js');
    const { initDb, scheduleBackgroundIndexBuilds } = await import('../db/initDb.js');
    await initDb();
    pool = db.getPool();
    await scheduleBackgroundIndexBuilds(pool);
    store = await import('../services/reportStore.js');

    // Flipkart: two payments and a clawback for one item in one month, another item a month later.
    await flipkart('FK-1', '2026-07-03', 80, 100, -10);
    await flipkart('FK-1', '2026-07-09', 5, 0, -1);
    await flipkart('FK-1', '2026-07-20', -50, -60, 4);
    await flipkart('FK-2', '2026-08-04', 150, 200, -20);
    // Both Myntra accounts, one reverse row.
    for (const [account, line, amount, invoice] of [['myntra_vb', 'M-1', 90, 100], ['myntra_ej', 'M-2', 70, 80], ['myntra_vb', 'M-3', -40, 45]]) {
      await query(`INSERT INTO mp_invoices (marketplace, seller_account, order_release_id, order_line_id, payment_date, amount_received, invoice_amount, commission_amount, order_type)
        VALUES ('myntra', $1, $2, $2, '2026-07-15', $3, $4, 5, $5)`, [account, line, amount, invoice, amount < 0 ? 'Return' : 'Forward']);
    }
    await query(`INSERT INTO amazon_settlement_reporting_rollups (settlement_id, posted_date_key, posted_date, order_id, sku, bank_settlement, sale_amount, refund_amount, commission)
      VALUES ('S1', '2026-08-06', '2026-08-06', '403-1234567-1234567', 'SKU-A', 210, 250, 0, 25)`);
    await query("INSERT INTO meesho_transactions (seller_account, transaction_id, payment_date) VALUES ('default', 'T1', '2026-08-07')");
    await query("INSERT INTO meesho_suborders (seller_account, suborder_no) VALUES ('default', 'ME-1')");
    await query(`INSERT INTO meesho_payment_postings (seller_account, transaction_id, suborder_no, payment_date, final_settlement_amount, row_fingerprint)
      VALUES ('default', 'T1', 'ME-1', '2026-08-07', 60, 'f1')`);
    await query(`INSERT INTO orders (order_item_id, order_id, marketplace, seller_account, order_date, final_invoice_amount, orders_status)
      VALUES ('FK-1', 'FK-1', 'flipkart', 'default', '2026-07-01', 100, 'DELIVERED'), ('FK-3', 'FK-3', 'flipkart', 'default', '2026-08-01', 300, 'DELIVERED')`);

    const app = express();
    app.use((await import('../routes/data.js')).default);
    server = app.listen(0, '127.0.0.1');
    await new Promise(done => { server.once('listening', done); });
    base = `http://127.0.0.1:${server.address().port}`;
  }, 120_000);

  afterAll(async () => {
    await new Promise(done => (server ? server.close(done) : done()));
    await pool?.end();
    vi.unstubAllEnvs();
    await admin?.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin?.end();
  });

  it('marks the store from every table the view reads', async () => {
    const { rows } = await query(`
      WITH RECURSIVE used AS (
        SELECT 'unified_settlements'::regclass::oid AS oid
        UNION
        SELECT d.refobjid FROM used
          JOIN pg_rewrite r ON r.ev_class = used.oid
          JOIN pg_depend d ON d.classid = 'pg_rewrite'::regclass AND d.objid = r.oid AND d.refclassid = 'pg_class'::regclass
      )
      SELECT c.relname FROM used JOIN pg_class c ON c.oid = used.oid WHERE c.relkind IN ('r', 'p') ORDER BY 1`);
    const sources = store.REPORT_STORES[store.SETTLEMENT_DAYS].sources;
    expect(rows.length).toBeGreaterThan(3);
    expect(sources).toEqual(expect.arrayContaining(rows.map(row => row.relname)));
    const { rows: triggers } = await query("SELECT COUNT(*)::int AS n FROM pg_trigger WHERE tgname = 'report_mark_settlement_days'");
    expect(triggers[0].n).toBe(sources.length);
  });

  it('answers the same from the store as from the live queries', async () => {
    expect(await reportsReadTheStore()).toBe(false);
    const live = await answers();
    await build();
    expect(await dirty()).toBe(0);
    expect(await reportsReadTheStore()).toBe(true);
    expect(await answers()).toEqual(live);
    // The month counts are distinct order items, not payments.
    expect(live['/settlement/sale-statement?marketplace=flipkart'].cashFlow.map(row => row.settledCount)).toEqual([1, 1]);
  });

  it('goes back to the live query after an insert, update, delete or truncate', async () => {
    const writes = [
      () => flipkart('FK-9', '2026-08-11', 33, 40, -3),
      () => query("UPDATE fk_settlement_orders SET bank_settlement = 36 WHERE order_item_id = 'FK-9'"),
      () => query("DELETE FROM fk_settlement_orders WHERE order_item_id = 'FK-9'"),
      () => query('TRUNCATE fk_settlement_orders'),
    ];
    const expected = [218, 221, 185, 0];
    for (const [index, write] of writes.entries()) {
      await build();
      await write();
      expect(await dirty(), `write ${index}`).toBeGreaterThan(0);
      expect(await net('flipkart'), `write ${index}`).toBe(expected[index]);
    }
    await build();
    expect(await net('flipkart')).toBe(0);
  });

  it('stays dirty when a write commits while the store is being built', async () => {
    const writer = await pool.connect();
    try {
      await writer.query('BEGIN');
      await writer.query("INSERT INTO fk_settlement_orders (order_item_id, payment_date, bank_settlement) VALUES ('FK-LATE', '2026-07-05', 500)");
      await build();
      await writer.query('COMMIT');
    } finally {
      writer.release();
    }
    expect(await dirty()).toBe(1);
    expect(await net('flipkart')).toBe(500);
  });

  it('ignores a store built by other code, or with a trigger switched off', async () => {
    await build();
    expect(await reportsReadTheStore()).toBe(true);
    await query("UPDATE report_store_state SET code_version = 'other release'");
    expect(await reportsReadTheStore()).toBe(false);
    await build();
    await query('ALTER TABLE mp_invoices DISABLE TRIGGER report_mark_settlement_days');
    expect(await reportsReadTheStore()).toBe(false);
    await query('ALTER TABLE mp_invoices ENABLE TRIGGER report_mark_settlement_days');
    expect(await reportsReadTheStore()).toBe(true);
  });

  it('rebuilds in the background once the marks stop changing', async () => {
    await flipkart('FK-10', '2026-07-07', 10, 12, -1);
    const builder = store.startReportStoreBuilder(pool, { intervalMs: 3_600_000 });
    try {
      await builder.tick();
      expect(await dirty()).toBe(1);
      await builder.tick();
      expect(await dirty()).toBe(0);
    } finally {
      builder.stop();
    }
    expect(await net('flipkart')).toBe(510);
  });
});
