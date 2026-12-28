// A new installation starts from an empty database: initDb must create everything, in an order that works. A later start,
// or the full pass on a database that has everything, must change nothing. Many start-up statements swallow their errors,
// so every failed statement is collected here.
// Needs RATECARD_TEST_DATABASE_URL (loopback fixture database); works in a database of its own, dropped afterwards.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const url = process.env.RATECARD_TEST_DATABASE_URL;

describe.skipIf(!url)('initDb on an empty database (PostgreSQL)', () => {
  const name = `fresh_${randomUUID().replaceAll('-', '')}`;
  const failed = [];
  let admin, db, initDb, scheduleBackgroundIndexBuilds, CURRENT_SCHEMA_VERSION;

  const rows = async sql => (await db.getPool().query(sql)).rows;
  const start = async () => {
    await initDb();
    await scheduleBackgroundIndexBuilds(db.getPool());
  };
  const design = async () => ({
    columns: await rows(`SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = 'public' ORDER BY 1, 2`),
    indexes: await rows(`SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1, 2`),
    views: await rows(`SELECT viewname, definition FROM pg_views WHERE schemaname = 'public' ORDER BY 1`),
    versions: await rows('SELECT version FROM schema_version ORDER BY 1'),
  });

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

    const query = pg.Client.prototype.query;
    vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (...args) {
      const sql = String(args[0]?.text ?? args[0]).replace(/\s+/g, ' ').trim().slice(0, 160);
      const record = error => failed.push(`${error.message} | ${sql}`);
      if (typeof args.at(-1) === 'function') {
        const done = args.pop();
        return query.call(this, ...args, (error, result) => { if (error) record(error); done(error, result); });
      }
      const result = query.apply(this, args);
      result?.catch?.(record);
      return result;
    });
    db = await import('../db/index.js');
    ({ initDb, scheduleBackgroundIndexBuilds, CURRENT_SCHEMA_VERSION } = await import('../db/initDb.js'));
  });

  afterAll(async () => {
    await db?.getPool().end();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await admin?.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin?.end();
  });

  it('creates everything without a failed statement, and later starts change nothing', async () => {
    await start();
    expect(failed).toEqual([]);
    const created = await design();
    expect(created.views.map(view => view.viewname)).toEqual(['order_items_summary', 'order_returns', 'sor_outstanding', 'unified_settlements']);

    await start();
    expect(failed).toEqual([]);
    expect(await design()).toEqual(created);

    // The next CURRENT_SCHEMA_VERSION runs the full pass on a database that already has everything.
    await db.getPool().query(`DELETE FROM schema_version WHERE version = '${CURRENT_SCHEMA_VERSION}'`);
    await start();
    expect(failed).toEqual([]);
    expect(await design()).toEqual(created);

    // An attempt that stopped before the payment-date index is made good by the next start, rows or not.
    await db.getPool().query("INSERT INTO order_settlement_totals_by_seller (order_item_id, order_scope, settled_row_count) VALUES ('I1', 'myntra', 1)");
    await db.getPool().query('DROP INDEX ix_order_totals_by_seller_payment_date');
    await start();
    expect(failed).toEqual([]);
    expect(await design()).toEqual(created);
  }, 120_000);

  it('has the unique keys the imports and the rate card rely on', async () => {
    const keys = async table => (await rows(`SELECT indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = '${table}' AND indexdef LIKE 'CREATE UNIQUE%' ORDER BY 1`)).map(row => row.indexname);
    expect(await keys('orders')).toEqual(['orders_pkey', 'uq_orders_amazon_item', 'uq_orders_amazon_pending', 'uq_orders_market_account_item']);
    expect(await keys('returns')).toEqual(['returns_pkey', 'uq_returns_market_account_item']);
    expect(await keys('rc_franchise_fee')).toEqual(['rc_franchise_fee_pkey', 'rc_franchise_fee_uniq_period']);
    for (const table of ['rc_commission', 'rc_fixed_fee', 'rc_collection_fee', 'rc_pick_pack']) {
      expect(await keys(table)).toEqual(expect.arrayContaining([`${table}_uniq_period`, `${table}_uniq_active`]));
    }
    // One reverse-shipping row per weight slab: a key without the slab would refuse the second one.
    await db.getPool().query(`INSERT INTO rc_reverse_shipping (category, start_date, weight_slab, local_fee)
      VALUES ('kurta', '2026-01-01', '0-0.5', 10), ('kurta', '2026-01-01', '0.5-1', 20)`);
  });
});
