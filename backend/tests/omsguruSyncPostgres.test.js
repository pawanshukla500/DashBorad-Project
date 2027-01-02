// The gap-fill SQL and the run log against a real server. Runs only against the loopback ratecard_fixture database
// (RATECARD_TEST_DATABASE_URL), in an isolated schema.
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureOmsguruSchema } from '../db/initDb.js';
import { applyMappings, finishRun, mastersNeedingCategory, startRun, syncIsDue } from '../services/omsguruSync.js';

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
      CREATE TABLE orders (sku TEXT, vb_export_sku TEXT, vb_export_category TEXT);
      INSERT INTO vb_sku_master VALUES ('EJ-1', 'Saree', 120, 0.5, 'Saree one'), ('EJ-2', '', 0, NULL, NULL);
      INSERT INTO sku_master (master_sku, marketplace, listing_sku) VALUES ('HAND-PICKED', 'all', 'KEEP');
      INSERT INTO orders VALUES ('AMZ-9', NULL, NULL), ('AMZ-9', 'MANUAL', 'Own'), ('KEEP', NULL, NULL);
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

  it('allows one run at a time, closes a dead one and records the outcome', async () => {
    expect(await syncIsDue(pool)).toBe(true);
    const first = await startRun(pool, 'manual');
    expect(await startRun(pool, 'manual')).toBeNull();
    await pool.query(`UPDATE omsguru_sync_runs SET heartbeat_at = NOW() - interval '1 hour' WHERE id = $1`, [first]);
    const second = await startRun(pool, 'schedule');
    expect(second).toBeGreaterThan(first);
    const call = async path => {
      if (path === 'list_channels') return { data: [{ id: 1 }] };
      if (path.startsWith('skus')) return path.endsWith('=0') ? [{ id: '1', sku_code: 'EJ-1' }] : [];
      return { data: [] };
    };
    expect(await finishRun(pool, second, { call, log: {} })).toMatchObject({ masterSkus: 1, added: 1, needsCategory: 0 });
    expect(await syncIsDue(pool)).toBe(false);
    const third = await startRun(pool, 'manual');
    await expect(finishRun(pool, third, { call: async () => ({}), log: {} })).rejects.toThrow('no channels');
    const { rows } = await pool.query('SELECT status FROM omsguru_sync_runs ORDER BY id');
    expect(rows.map(r => r.status)).toEqual(['error', 'ok', 'error']);
  });
});
