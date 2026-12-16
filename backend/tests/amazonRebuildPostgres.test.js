// Real-PostgreSQL check of the scoped Amazon reset, its backup and its restore, in an isolated
// schema on the loopback ratecard_fixture database (RATECARD_TEST_DATABASE_URL), like the
// other PostgreSQL tests. The unit twin with a fake connection is amazonRebuild.test.js.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rebuildAmazonFrom } from '../services/amazonSpApi/rebuild.js';
import { writeScopedBackup, restoreScopedBackup, restoreOrderEnrichment } from '../services/amazonSpApi/backup.js';

const url = process.env.RATECARD_TEST_DATABASE_URL;
const TABLES = ['orders', 'returns', 'returns_received', 'return_tracking', 'order_spf_tracking', 'fee_disputes', 'amazon_sale_order_shipments'];

describe.skipIf(!url)('Amazon scoped reset (PostgreSQL)', () => {
  let admin, pool, schema, dir;
  const snapshot = async () => Object.fromEntries(await Promise.all(TABLES.map(async t =>
    [t, (await pool.query(`SELECT row_to_json(x)::text AS j FROM ${t} x ORDER BY 1`)).rows.map(r => r.j)])));

  beforeAll(async () => {
    const target = new URL(url);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) || target.pathname !== '/ratecard_fixture') {
      throw new Error('Integration tests require an isolated loopback ratecard_fixture database.');
    }
    admin = new Pool({ connectionString: url });
    schema = `amz_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amz-rebuild-'));
    await pool.query(`
      CREATE TABLE orders (id BIGSERIAL PRIMARY KEY, order_id TEXT, sku TEXT, marketplace TEXT, order_date DATE, order_item_id TEXT, return_type TEXT, orders_status TEXT, hsn_code TEXT, warehouse_id TEXT);
      CREATE TABLE returns (id SERIAL PRIMARY KEY, order_item_id TEXT NOT NULL, order_id TEXT, sku TEXT, marketplace TEXT, fulfilment_type TEXT, return_date DATE, return_requested_date DATE, return_approval_date DATE);
      CREATE TABLE returns_received (id SERIAL PRIMARY KEY, order_item_id TEXT NOT NULL UNIQUE, received_date DATE, marketplace TEXT);
      CREATE TABLE return_tracking (id SERIAL PRIMARY KEY, order_item_id TEXT NOT NULL, marketplace TEXT);
      CREATE TABLE order_spf_tracking (id SERIAL PRIMARY KEY, order_item_id TEXT NOT NULL UNIQUE);
      CREATE TABLE fee_disputes (id SERIAL PRIMARY KEY, order_item_id TEXT NOT NULL, fee_type TEXT NOT NULL);
      CREATE TABLE amazon_sale_order_shipments (order_id TEXT, sku TEXT, shipment_key TEXT, PRIMARY KEY (order_id, sku, shipment_key));
      -- A pre-April order whose only return is in April, one with a return on each side of the cut-off, April rows, and Flipkart rows that must survive.
      INSERT INTO orders (order_id, sku, marketplace, order_date, order_item_id, return_type, orders_status) VALUES
        ('A','s','amazon','2026-03-10','oiA',NULL,'Delivered'), ('B','s','amazon','2026-04-05','oiB','CUSTOMER_RETURN','Returned'),
        ('C','s','amazon','2026-03-20','oiC','RTO','RTO'), ('D','s','amazon','2026-03-25','oiD','CUSTOMER_RETURN','Returned'),
        ('E','s','flipkart','2026-04-09','oiE',NULL,'Delivered');
      INSERT INTO returns (order_item_id, order_id, sku, marketplace, return_date) VALUES
        ('LPN-B','B','s','amazon','2026-04-20'), ('LPN-C','C','s','amazon','2026-04-02'), ('LPN-D1','D','s','amazon','2026-03-28'),
        ('LPN-D2','D','s','amazon','2026-05-02'), ('LPN-E','E','s','flipkart','2026-04-12');
      UPDATE orders SET id = 1200862157519181311 WHERE order_id = 'B'; -- production ids exceed 2^53: a JavaScript round trip would change them
      INSERT INTO returns_received (order_item_id, received_date, marketplace) VALUES ('LPN-B','2026-04-21','amazon'), ('LPN-E','2026-04-13','flipkart');
      INSERT INTO return_tracking (order_item_id, marketplace) VALUES ('LPN-C','amazon'), ('LPN-E','flipkart');
      INSERT INTO order_spf_tracking (order_item_id) VALUES ('oiB'), ('oiA');
      INSERT INTO fee_disputes (order_item_id, fee_type) VALUES ('oiB','x'), ('oiA','x');
      INSERT INTO amazon_sale_order_shipments VALUES ('B','s','k'), ('A','s','k');`);
  });

  afterAll(async () => {
    if (admin) await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    if (pool) await pool.end().catch(() => {});
    if (admin) await admin.end().catch(() => {});
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('dry run counts without changing anything', async () => {
    const before = await snapshot();
    const r = await rebuildAmazonFrom(pool, { since: '2026-04-01' });
    expect(r.wouldDelete).toEqual({ orders: 1, returns: 3, kept_orders_to_repair: 1 });
    expect(await snapshot()).toEqual(before);
  });

  it('backs up, deletes only amazon rows from the cut-off, repairs only orders that lost every return, and restores exactly', async () => {
    const before = await snapshot();
    const file = path.join(dir, 'bk.ndjson.gz');
    const backup = await writeScopedBackup(pool, { since: '2026-04-01', file });
    expect(backup.counts).toMatchObject({ orders: 3, returns: 3, returns_received: 1, return_tracking: 1, order_spf_tracking: 1, fee_disputes: 1, amazon_sale_order_shipments: 1 });
    expect(fs.statSync(file).mode & 0o077).toBe(0); // owner-only

    const r = await rebuildAmazonFrom(pool, { since: '2026-04-01', apply: true, backupFile: file });
    expect(r.deleted).toMatchObject({ orders: 1, returns: 3, orders_repaired: 1 });
    const { rows } = await pool.query('SELECT order_id, return_type, orders_status FROM orders ORDER BY order_id');
    expect(rows).toEqual([
      { order_id: 'A', return_type: null, orders_status: 'Delivered' },
      { order_id: 'C', return_type: null, orders_status: 'Delivered' },          // its only return was deleted
      { order_id: 'D', return_type: 'CUSTOMER_RETURN', orders_status: 'Returned' }, // an earlier return remains
      { order_id: 'E', return_type: null, orders_status: 'Delivered' },          // Flipkart untouched
    ]);
    expect((await pool.query('SELECT order_item_id FROM returns ORDER BY 1')).rows.map(x => x.order_item_id)).toEqual(['LPN-D1', 'LPN-E']);

    await restoreScopedBackup(pool, { file });
    expect(await snapshot()).toEqual(before);
    await restoreScopedBackup(pool, { file }); // idempotent
    expect(await snapshot()).toEqual(before);
  });

  it('puts manual-upload columns back into a refetched row without overwriting Amazon values', async () => {
    await pool.query(`UPDATE orders SET hsn_code = '6104', warehouse_id = 'QWHF' WHERE order_id = 'B'`);
    const file = path.join(dir, 'enrich.ndjson.gz');
    await writeScopedBackup(pool, { since: '2026-04-01', file });
    await pool.query(`UPDATE orders SET hsn_code = NULL, warehouse_id = 'BOM5' WHERE order_id = 'B'`); // as if refetched: warehouse from Amazon, no HSN
    expect(await restoreOrderEnrichment(pool, { file })).toEqual({ updated: expect.any(Number) });
    expect((await pool.query(`SELECT hsn_code, warehouse_id FROM orders WHERE order_id = 'B'`)).rows[0]).toEqual({ hsn_code: '6104', warehouse_id: 'BOM5' });
    await pool.query(`UPDATE orders SET hsn_code = NULL, warehouse_id = NULL WHERE order_id = 'B'`);
  });

  it('refuses a backup path inside the repository', async () => {
    await expect(writeScopedBackup(pool, { since: '2026-04-01', file: path.join(process.cwd(), 'bk.ndjson.gz') })).rejects.toThrow(/outside the repository/);
  });
});
