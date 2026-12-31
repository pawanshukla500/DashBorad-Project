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
  // The order reports, read from report_order_facts.
  ...['', '?marketplace=flipkart', '?marketplace=amazon', '?marketplace=myntra_vb', '?marketplace=meesho', '?category=Kurtas',
    '?brand=brand%20a', '?startDate=2026-07-01&endDate=2026-08-31'].flatMap(filter => [
    `/summary${filter}`, `/sales-trend${filter}`, `/top-products${filter}`, `/brand-sales${filter}`, `/brand-top-skus${filter}`,
    `/profit-analysis${filter}`, `/reconcile/outstanding/orders${filter}`,
  ]),
  '/reconcile/outstanding/orders?type=returns', '/profit-analysis?sellerAccount=myntra_ej',
];

describe.skipIf(!url)('Stored report totals (PostgreSQL)', () => {
  const name = `store_${randomUUID().replaceAll('-', '')}`;
  let admin, db, pool, store, server, base, databaseUrl;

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
  const build = async () => {
    for (const each of Object.keys(store.REPORT_STORES)) expect(await store.buildStore(pool, each)).toBe(true);
  };
  const revenue = async () => +(await get('/summary')).totalRevenue;
  const factsReadTheStore = async () => {
    const before = await revenue();
    await query('UPDATE report_order_facts SET final_invoice_amount = final_invoice_amount + 1000');
    const reads = (await revenue()) !== before;
    await query('UPDATE report_order_facts SET final_invoice_amount = final_invoice_amount - 1000');
    return reads;
  };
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
    databaseUrl = target.href;
    vi.stubEnv('DATABASE_URL', databaseUrl);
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
    // Returns on two Flipkart orders, an Amazon return matched by order id and SKU, both Myntra accounts, a paid and an unpaid
    // Meesho suborder, and a master catalogue row that sets category, weight slab and COGS.
    await query(`INSERT INTO orders (order_item_id, order_id, marketplace, seller_account, order_date, final_invoice_amount, orders_status, sku, brand_name, qty)
      VALUES ('AZ-1', '403-1234567-1234567', 'amazon', 'default', '2026-08-02', 250, 'Shipped', 'SKU-A', 'Brand A', 1),
        ('M-1', 'M-1', 'myntra', 'myntra_vb', '2026-07-02', 100, 'Delivered', 'SKU-A', 'brand  a', 2),
        ('M-2', 'M-2', 'myntra', 'myntra_ej', '2026-07-03', 80, 'RTO', 'SKU-B', NULL, 1),
        ('ME-1', 'ME-1', 'meesho', 'default', '2026-08-03', 90, 'Delivered', 'SKU-B', 'Brand B', 1),
        ('ME-2', 'ME-2', 'meesho', 'default', '2026-08-04', 70, 'Delivered', 'SKU-C', 'Brand B', 1)`);
    await query(`INSERT INTO returns (return_id, order_item_id, order_id, sku, marketplace, return_type, return_status, product_title)
      VALUES ('R1', 'FK-3', 'FK-3', NULL, 'flipkart', 'customer_return', 'completed', 'Title one'),
        ('R2', 'FK-1', 'FK-1', NULL, 'flipkart', 'courier_return', 'completed', 'Title two'),
        ('R3', 'LPN-1', '403-1234567-1234567', 'SKU-A', 'amazon', 'Customer Return', 'completed', 'Title three')`);
    await query("INSERT INTO vb_sku_master (vb_export_sku, category, weight_slab, cogs) VALUES ('VB-A', 'Kurtas', '0.5', 40)");
    await query("INSERT INTO sku_master (listing_sku, marketplace, master_sku) VALUES ('SKU-A', 'all', 'VB-A')");

    const app = express();
    app.use((await import('../routes/data.js')).default);
    app.use('/reconcile', (await import('../routes/reconcile.js')).default);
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

  it('marks a store from every table it is built from', async () => {
    const { ORDER_FACTS_SELECT } = await import('../services/orderFacts.js');
    await query(`CREATE VIEW order_facts_probe AS ${ORDER_FACTS_SELECT}`);
    for (const [each, root] of [[store.SETTLEMENT_DAYS, 'unified_settlements'], [store.ORDER_FACTS, 'order_facts_probe']]) {
      const { rows } = await query(`
      WITH RECURSIVE used AS (
        SELECT '${root}'::regclass::oid AS oid
        UNION
        SELECT d.refobjid FROM used
          JOIN pg_rewrite r ON r.ev_class = used.oid
          JOIN pg_depend d ON d.classid = 'pg_rewrite'::regclass AND d.objid = r.oid AND d.refclassid = 'pg_class'::regclass
      )
      SELECT c.relname FROM used JOIN pg_class c ON c.oid = used.oid WHERE c.relkind IN ('r', 'p') ORDER BY 1`);
      const sources = store.REPORT_STORES[each].sources;
      expect(rows.length).toBeGreaterThan(3);
      expect(sources).toEqual(expect.arrayContaining(rows.map(row => row.relname)));
      const { rows: triggers } = await query('SELECT COUNT(*)::int AS n FROM pg_trigger WHERE tgname = $1', [`report_mark_${each}`]);
      expect(triggers[0].n).toBe(sources.length);
    }
    await query('DROP VIEW order_facts_probe');
  });

  it('answers the same from the store as from the live queries', async () => {
    expect(await reportsReadTheStore()).toBe(false);
    expect(await factsReadTheStore()).toBe(false);
    const live = await answers();
    await build();
    expect(await dirty()).toBe(0);
    // A stored table that lacks a column a report reads would answer live, only slower, and say so here.
    const warn = vi.spyOn(console, 'warn');
    expect(await reportsReadTheStore()).toBe(true);
    expect(await factsReadTheStore()).toBe(true);
    expect(await answers()).toEqual(live);
    expect(warn.mock.calls.flat().filter(line => String(line).includes('[report store]'))).toEqual([]);
    warn.mockRestore();
    expect(+live['/summary'].totalOrders).toBeGreaterThan(0);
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

  it('goes back to the live query after a write to what an order row is built from', async () => {
    const writes = [
      "UPDATE orders SET final_invoice_amount = final_invoice_amount + 1 WHERE order_item_id = 'FK-1'",
      "DELETE FROM returns WHERE return_id = 'R2'",
      "UPDATE vb_sku_master SET cogs = 55 WHERE vb_export_sku = 'VB-A'",
      "UPDATE sku_master SET master_sku = 'VB-Z' WHERE listing_sku = 'SKU-A'",
      "INSERT INTO meesho_settlement_items (order_item_id) VALUES ('ME-2')",
    ];
    for (const write of writes) {
      await build();
      await query(write);
      const changed = await answers();
      await build();
      expect(await factsReadTheStore(), write).toBe(true);
      expect(await answers(), write).toEqual(changed);
    }
  }, 60_000);

  it('rewrites only the order rows that changed', async () => {
    await build();
    const versions = async () => Object.fromEntries((await query('SELECT order_item_id, MIN(xmin::text) AS x FROM report_order_facts GROUP BY 1'))
      .rows.map(row => [row.order_item_id, row.x]));
    const before = await versions();
    await query("UPDATE orders SET orders_status = 'Lost' WHERE order_item_id = 'ME-2'");
    await build();
    const after = await versions();
    expect(Object.keys(after).filter(item => after[item] !== before[item])).toEqual(['ME-2']);
  });

  // ANALYZE on the still-empty table makes the planner expect one row. An insert that reads the table it fills then loops
  // over everything already inserted, for every new row: the first build of a large order table ran for hours.
  it('builds an analyzed empty order table without reading it back for each row', async () => {
    const { buildOrderFacts } = await import('../services/orderFacts.js');
    await query('TRUNCATE report_order_facts');
    await query('ANALYZE report_order_facts');
    const client = await pool.connect();
    let plan;
    try {
      await client.query('BEGIN');
      await buildOrderFacts({
        query: async sql => {
          if (sql.startsWith('INSERT INTO report_order_facts')) {
            plan = (await client.query(`EXPLAIN ${sql}`)).rows.map(row => row['QUERY PLAN']).join('\n');
          }
          return client.query(sql);
        },
      });
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    expect(plan).not.toMatch(/Scan (using \S+ )?on report_order_facts/);
    const { rows } = await query('SELECT COUNT(*)::int AS n FROM report_order_facts');
    expect(rows[0].n).toBeGreaterThan(0);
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
    await build();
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

  // The answer to `path` when `write` commits after its first report read and before any other read of the response:
  // the first connection checked out reads freely, every other SELECT waits for the commit.
  const getWithWriteBetween = async (path, write) => {
    let leader, open = null;
    const gate = new Promise(done => { open = done; });
    const writer = new pg.Client({ connectionString: databaseUrl });
    await writer.connect();
    const connect = pool.connect.bind(pool);
    const plain = pool.query.bind(pool);
    const connects = vi.spyOn(pool, 'connect').mockImplementation(async () => {
      const client = await connect();
      leader ??= client;
      const { query: run, release } = client;
      let written = false;
      client.query = async (sql, values) => {
        if (client !== leader && /^\s*(SELECT|WITH|\()/.test(sql)) await gate;
        const result = await run.call(client, sql, values);
        if (client === leader && !written && /report_order_facts|report_settlement_days|unified_settlements|FROM orders/.test(sql)
          && !/report_store_dirty/.test(sql)) {
          written = true;
          await write(writer);
          open();
        }
        return result;
      };
      client.release = error => { client.query = run; return release(error); };
      return client;
    });
    // The report cache looks up its data version before the report runs, whenever the last lookup is over 1.5 s old: never hold it.
    const queries = vi.spyOn(pool, 'query').mockImplementation(async (sql, values) => {
      if (!/pg_stat_user_tables/.test(sql)) await gate;
      return plain(sql, values);
    });
    try {
      return await get(path);
    } finally {
      connects.mockRestore();
      queries.mockRestore();
      await writer.end();
    }
  };

  it.each([
    '/profit-analysis',
    '/sales-trend',
    '/settlement/monthly-statement',
    '/settlement/sale-statement',
    '/reconcile/outstanding/orders',
  ])('answers %s from one snapshot when a write commits between its reads', async path => {
    await build();
    const before = await get(path);
    const id = `GAP${path.replaceAll(/\W/g, '')}`;
    const during = await getWithWriteBetween(path, async writer => {
      await writer.query(`INSERT INTO orders (order_item_id, order_id, marketplace, seller_account, order_date, final_invoice_amount, orders_status, sku)
        VALUES ($1, $1, 'flipkart', 'default', '2026-07-02', 1000, 'DELIVERED', 'SKU-GAP')`, [id]);
      await writer.query(`INSERT INTO fk_settlement_orders (order_item_id, order_id, payment_date, bank_settlement, sale_amount, commission, marketplace_fee, refund)
        VALUES ($1, $1, '2026-07-25', 700, 800, -10, -10, 0)`, [`PAID${id}`]);
      await writer.query("INSERT INTO fk_ads (payment_date, settlement_value) VALUES ('2026-07-25', -30)");
      await writer.query(`INSERT INTO charges_config (key, label, source, enabled, custom_type, custom_value)
        VALUES ($1, $1, 'custom', true, 'flat', 50)`, [id]);
    });
    expect(during).toEqual(before);
    expect(await get(path)).not.toEqual(before);
  }, 30_000);

  it('answers from the live queries when a stored read fails', async () => {
    await build();
    const before = await get('/profit-analysis');
    await query('ALTER TABLE report_order_facts RENAME COLUMN final_invoice_amount TO renamed');
    try {
      expect(await get('/profit-analysis')).toEqual(before);
    } finally {
      await query('ALTER TABLE report_order_facts RENAME COLUMN renamed TO final_invoice_amount');
    }
  });

  it('takes no more connections than the pool can give', async () => {
    let connects = 0;
    const small = {
      _realPool: { options: { max: 1 } },
      connect: () => { connects += 1; return pool.connect(); },
    };
    const one = client => client.query('SELECT 1 AS n').then(result => result.rows[0].n);
    expect(await store.readTogether(small, [], [one, one, one])).toEqual([1, 1, 1]);
    expect(connects).toBe(1);
  });
});
