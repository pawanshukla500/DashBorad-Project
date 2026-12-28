// Amazon return rows that tie on both sort dates (several units in one file, Flex rows without a return time) must always
// resolve to the same row: the one stored last. Covers a database that is already current, as production is.
// Needs RATECARD_TEST_DATABASE_URL (loopback fixture database); works in a database of its own, dropped afterwards.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const url = process.env.RATECARD_TEST_DATABASE_URL;

describe.skipIf(!url)('tied Amazon return rows (PostgreSQL)', () => {
  const name = `amazontie_${randomUUID().replaceAll('-', '')}`;
  let admin, db, initDb, ORDER_RETURN_FLAGS_SQL, putBack;
  const query = (sql, values) => db.getPool().query(sql, values);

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
    db = await import('../db/index.js');
    ({ initDb } = await import('../db/initDb.js'));
    ({ ORDER_RETURN_FLAGS_SQL } = await import('../services/amazonSpApi/sync.js'));
    await initDb();

    // Put back the view as it was before the tie-break, then start again on the now-current database.
    const [{ definition }] = (await query(`SELECT pg_get_viewdef('order_returns') AS definition`)).rows;
    const old = definition.replace(/,\s*r\.id DESC/, '');
    putBack = old !== definition;
    await query(`CREATE OR REPLACE VIEW order_returns AS ${old}`);
    await initDb();

    await query(`INSERT INTO orders (marketplace, order_id, order_item_id, sku, orders_status)
      VALUES ('amazon', 'ORDER-1', 'ITEM-1', 'SKU-1', 'Delivered')`);
    // One statement, so every row has the same uploaded_at; none has a return time.
    await query(`INSERT INTO returns (marketplace, order_item_id, order_id, sku, return_type, quantity)
      VALUES ('amazon', 'LPN-1-ORDER-1', 'ORDER-1', 'SKU-1', 'RTO', 1),
             ('amazon', 'LPN-2-ORDER-1', 'ORDER-1', 'SKU-1', 'RTO', 1),
             ('amazon', 'LPN-3-ORDER-1', 'ORDER-1', 'SKU-1', 'CUSTOMER_RETURN', 1)`);
  });

  afterAll(async () => {
    await db?.getPool().end();
    vi.unstubAllEnvs();
    await admin?.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin?.end();
  });

  it('replaces the old view on the next start of a current database', async () => {
    expect(putBack).toBe(true);
    const [{ definition }] = (await query(`SELECT pg_get_viewdef('order_returns') AS definition`)).rows;
    expect(definition).toMatch(/r\.id DESC/);
  });

  it('shows the row stored last, once, with every unit', async () => {
    const { rows } = await query(`SELECT return_type, quantity FROM order_returns WHERE order_item_id = 'ITEM-1'`);
    expect(rows).toEqual([{ return_type: 'CUSTOMER_RETURN', quantity: 3 }]);
  });

  it('flags the order with that same row', async () => {
    await query(ORDER_RETURN_FLAGS_SQL);
    const { rows } = await query(`SELECT return_type, orders_status FROM orders WHERE order_item_id = 'ITEM-1'`);
    expect(rows).toEqual([{ return_type: 'CUSTOMER_RETURN', orders_status: 'Returned' }]);
  });
});
