// A whole sync (fake OMSGuru API, real SQL) against a real server. Runs only against the loopback ratecard_fixture database
// (RATECARD_TEST_DATABASE_URL), in an isolated schema.
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureOmsguruSchema } from '../db/initDb.js';
import { applyMappings, dueMode, finishRun, listListings, mastersNeedingCategory, startRun } from '../services/omsguruSync.js';

const url = process.env.RATECARD_TEST_DATABASE_URL;

describe.skipIf(!url)('OMSGuru sync on PostgreSQL', () => {
  let admin;
  let pool;
  let schema;
  beforeAll(async () => {
    const target = new URL(url);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) || target.pathname !== '/ratecard_fixture') {
      throw new Error('Integration tests require an isolated loopback ratecard_fixture database.');
    }
    admin = new Pool({ connectionString: url });
    schema = `omsguru_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await pool.query(`
      CREATE TABLE schema_version (version TEXT PRIMARY KEY);
      CREATE TABLE vb_sku_master (vb_export_sku TEXT PRIMARY KEY, category TEXT, cogs NUMERIC NOT NULL DEFAULT 0, weight_slab NUMERIC, product_name TEXT);
      CREATE TABLE sku_master (master_sku TEXT NOT NULL, marketplace TEXT NOT NULL, listing_sku TEXT NOT NULL, cogs NUMERIC NOT NULL DEFAULT 0,
        category TEXT, weight_slab NUMERIC, product_name TEXT, UNIQUE (marketplace, listing_sku));
      CREATE TABLE orders (sku TEXT, vb_export_sku TEXT, vb_export_category TEXT, marketplace TEXT, seller_account TEXT, order_item_id TEXT);
      CREATE TABLE meesho_suborder_rollup (seller_account TEXT, suborder_no TEXT, sku TEXT, original_size TEXT, latest_size TEXT);
      INSERT INTO vb_sku_master VALUES ('EJ-1', 'Saree', 120, 0.5, 'Saree one'), ('EJ-2', '', 0, NULL, NULL);
      INSERT INTO sku_master (master_sku, marketplace, listing_sku) VALUES ('HAND-PICKED', 'all', 'KEEP');
      INSERT INTO orders (sku, vb_export_sku, vb_export_category) VALUES ('AMZ-9', NULL, NULL), ('AMZ-9', 'MANUAL', 'Own'), ('KEEP', NULL, NULL);
    `);
    expect(await ensureOmsguruSchema(pool)).toBe(true);
  });
  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
  });

  it('adds only missing mappings with a known category, links only their unlinked orders, and repeats safely', async () => {
    const mappings = [['AMZ-9', 'ej-1'], ['KEEP', 'EJ-1'], ['NO-CATEGORY', 'EJ-2'], ['UNKNOWN', 'EJ-404']];
    expect(await applyMappings(pool, mappings)).toEqual({ added: 1, ordersLinked: 1 });
    expect(await applyMappings(pool, mappings)).toEqual({ added: 0, ordersLinked: 0 });
    const rows = (await pool.query('SELECT master_sku, listing_sku, category, cogs::float FROM sku_master ORDER BY listing_sku')).rows;
    expect(rows).toEqual([
      { master_sku: 'EJ-1', listing_sku: 'AMZ-9', category: 'Saree', cogs: 120 },
      { master_sku: 'HAND-PICKED', listing_sku: 'KEEP', category: null, cogs: 0 },
    ]);
    const orders = (await pool.query(`SELECT vb_export_sku FROM orders WHERE sku = 'AMZ-9' ORDER BY 1`)).rows;
    expect(orders.map(o => o.vb_export_sku)).toEqual(['EJ-1', 'MANUAL']);
    // A mapping that was already there is not this run's to act on.
    expect((await pool.query(`SELECT vb_export_sku FROM orders WHERE sku = 'KEEP'`)).rows).toEqual([{ vb_export_sku: null }]);
    expect(await mastersNeedingCategory(pool, ['EJ-1', 'EJ-2', 'EJ-404'])).toEqual(['EJ-2', 'EJ-404']);
  });

  it('syncs listings per marketplace, then only the new ones, and links sized Meesho orders', async () => {
    await pool.query(`
      INSERT INTO vb_sku_master VALUES ('BT-1_S', 'Kurta Set', 0, NULL, NULL), ('BT-1_2XL', 'Kurta Set', 0, NULL, NULL);
      INSERT INTO orders (marketplace, seller_account, order_item_id, sku) VALUES
        ('amazon', 'default', 'a1', 'NEW-AMZ'), ('meesho', 'default', 'm1', 'BT-1'), ('meesho', 'default', 'm2', 'BT-1'),
        ('meesho', 'default', 'm3', 'BT-1'), ('meesho', 'default', 'm4', 'BT-1');
      INSERT INTO meesho_suborder_rollup VALUES ('default', 'm1', 'BT-1', 'S', 'S'), ('default', 'm2', 'BT-1', 'XXL', 'XXL'),
        ('default', 'm3', 'BT-1', 'S', 'M'), ('default', 'm4', 'BT-1', NULL, NULL);
      -- Meesho's own mapping wins over the shared one.
      INSERT INTO sku_master (master_sku, marketplace, listing_sku) VALUES ('BT-1_S', 'all', 'BT-1_XXL'), ('BT-1_2XL', 'meesho', 'BT-1_XXL');
    `);
    const api = {
      channels: [{ id: 10, channel_name: 'Amazon FBA', name: 'Acc A' }, { id: 11, channel_name: 'Meesho', name: 'Acc M' }],
      skus: [{ id: 1, sku_code: 'BT-1_S' }, { id: 2, sku_code: 'BT-1_2XL' }, { id: 3, sku_code: 'EJ-2' }],
      listings: {
        10: [{ id: 100, listing_id: 'B0X', sku_name: 'NEW-AMZ', oms_sku_id: 1, title: 'Kurta', retail_price: '999' }],
        11: [{ id: 101, listing_id: '55_S', sku_name: 'BT-1_S', oms_sku_id: 1 }, { id: 102, listing_id: '55_XXL', sku_name: 'BT-1_XXL', oms_sku_id: 2 }],
      },
      cursors: [],
    };
    const call = async (path, body) => {
      if (path === 'list_channels') return { data: api.channels };
      if (path.startsWith('skus')) return api.skus.filter(row => row.id > Number(path.split('=')[1]));
      api.cursors.push(body.last_id);
      return { data: api.listings[body.channel_company_id].filter(row => row.id > body.last_id) };
    };

    expect(await dueMode(pool)).toBe('new');
    const first = await startRun(pool, 'schedule', 'new');
    expect(await startRun(pool, 'manual')).toBeNull();
    expect(await finishRun(pool, first, { call, log: {} })).toMatchObject({
      fetchedSkus: 3, fetchedListings: 3, added: 3, ordersLinked: 3, sizedOrdersLinked: 2, needsCategory: 1, conflicts: 0,
      marketplaces: [{ marketplace: 'meesho', listings: 2, linked: 2 }, { marketplace: 'amazon', listings: 1, linked: 1 }],
    });
    const linked = await pool.query(`SELECT order_item_id, vb_export_sku FROM orders WHERE order_item_id IS NOT NULL ORDER BY 1`);
    expect(linked.rows.map(row => row.vb_export_sku)).toEqual(['BT-1_S', 'BT-1_S', 'BT-1_2XL', null, null]);
    expect(await listListings(pool, { marketplace: 'amazon', search: 'b0x' })).toMatchObject({
      total: 1,
      data: [{ listing_id: 'B0X', seller_sku: 'NEW-AMZ', vb_export_sku: 'BT-1_S', category: 'Kurta Set', account_name: 'Acc A', retail_price: 999 }],
    });
    expect(await dueMode(pool)).toBeNull();

    // A listing added later is the only thing the next night reads.
    api.listings[10].push({ id: 200, listing_id: 'B0Y', sku_name: 'LATER', oms_sku_id: 2 });
    api.cursors = [];
    const second = await startRun(pool, 'schedule', 'new');
    expect(await finishRun(pool, second, { call, log: {} })).toMatchObject({ fetchedSkus: 0, fetchedListings: 1, added: 1 });
    expect(api.cursors).toEqual([100, 200, 102]);

    // Eight days on, with no full run since, the nightly run re-reads everything.
    await pool.query(`UPDATE omsguru_sync_runs SET started_at = NOW() - interval '8 days'`);
    expect(await dueMode(pool)).toBe('full');
  });

  it('closes a dead run, and records a failed one', async () => {
    const dead = await startRun(pool, 'manual');
    await pool.query(`UPDATE omsguru_sync_runs SET heartbeat_at = NOW() - interval '1 hour' WHERE id = $1`, [dead.id]);
    const next = await startRun(pool, 'manual', 'full');
    expect(next.mode).toBe('full');
    await expect(finishRun(pool, next, { call: async () => ({}), log: {} })).rejects.toThrow('no channels');
    const { rows } = await pool.query('SELECT status FROM omsguru_sync_runs WHERE id >= $1 ORDER BY id', [dead.id]);
    expect(rows.map(r => r.status)).toEqual(['error', 'error']);
  });
});
