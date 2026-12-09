import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { RATE_CARD_SHOPSY_LEGACY_SCHEMA_VERSION, runRateCardShopsyLegacyMigration } from '../db/rateCardShopsyLegacyMigration.js';

const TABLES = ['rc_commission', 'rc_fixed_fee', 'rc_collection_fee', 'rc_reverse_shipping', 'rc_pick_pack'];

describe('2026.12.rc-shopsy-legacy-1 migration (statements)', () => {
  it('is versioned, closes only Flipkart-keyed Shopsy rows against a dated Shopsy successor, and never deletes', async () => {
    const statements = [];
    const tx = { query: async sql => { statements.push(sql); return { rows: [] }; } };
    let version = null;
    const applied = await runRateCardShopsyLegacyMigration({}, async (_pool, v, migrate) => { version = v; await migrate(tx); return true; });
    expect(applied).toBe(true);
    expect(version).toBe('2026.12.rc-shopsy-legacy-1');
    expect(RATE_CARD_SHOPSY_LEGACY_SCHEMA_VERSION).toBe(version);
    expect(statements).toHaveLength(TABLES.length);
    TABLES.forEach((table, i) => {
      expect(statements[i]).toContain(`UPDATE ${table} AS legacy`);
      expect(statements[i]).toContain("legacy.marketplace = 'flipkart'");
      expect(statements[i]).toContain("WHERE marketplace = 'shopsy'");
      expect(statements[i]).toContain('successor.first_start IS NOT NULL');
      expect(statements[i]).toContain('(legacy.start_date IS NULL OR legacy.start_date <= successor.first_start - 1)');
    });
    expect(statements.join('\n')).not.toMatch(/DELETE|INSERT/i);
  });
});

const url = process.env.RATECARD_TEST_DATABASE_URL;
describe.skipIf(!url)('2026.12.rc-shopsy-legacy-1 migration (PostgreSQL)', () => {
  let pool, client, schema;
  const rows = async table => (await client.query(`SELECT marketplace, seller_account, category, start_date::text AS start_date, end_date::text AS end_date
    FROM ${table} ORDER BY id`)).rows;

  beforeAll(async () => {
    pool = new Pool({ connectionString: url });
    schema = `shopsy_legacy_${randomUUID().replaceAll('-', '')}`;
    await pool.query(`CREATE SCHEMA ${schema}`);
    client = await pool.connect();
    await client.query(`SET search_path TO ${schema}`);
    for (const table of TABLES) {
      await client.query(`CREATE TABLE ${table}(id SERIAL PRIMARY KEY, marketplace TEXT, seller_account TEXT, category TEXT,
        start_date DATE, end_date DATE, updated_at TIMESTAMPTZ DEFAULT NOW())`);
    }
    await client.query(`INSERT INTO rc_reverse_shipping(marketplace, seller_account, category, start_date, end_date) VALUES
      ('flipkart', 'default', 'shopsy_kurta', '2026-05-01', '2026-06-30'),
      ('flipkart', 'default', 'shopsy_kurta', '2026-07-01', NULL),
      ('shopsy',   'default', 'shopsy_kurta', '2026-10-27', NULL),
      ('flipkart', 'default', 'shopsy_sari',  '2026-07-01', NULL),
      ('flipkart', 'default', 'kurta',        '2026-07-01', NULL),
      ('flipkart', 'other',   'shopsy_kurta', '2026-07-01', NULL),
      ('flipkart', 'default', 'shopsy_ethnic_set', NULL,    NULL),
      ('shopsy',   'default', 'shopsy_ethnic_set', '2026-10-27', NULL)`);
    await client.query(`INSERT INTO rc_fixed_fee(marketplace, seller_account, category, start_date, end_date) VALUES
      ('flipkart', 'default', 'shopsy_fabric', '2026-06-17', NULL),
      ('shopsy',   'default', 'shopsy_fabric', '2026-10-27', NULL),
      ('flipkart', 'default', 'shopsy_sari',   '2026-06-17', NULL),
      ('shopsy',   'default', 'shopsy_sari',   NULL,         NULL)`);
  });
  afterAll(async () => {
    client?.release();
    if (pool) {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await pool.end();
    }
  });

  it('closes each open legacy row the day before its dated Shopsy successor and leaves everything else as it was', async () => {
    const apply = async (_pool, _version, migrate) => { await migrate(client); return true; };
    await runRateCardShopsyLegacyMigration(pool, apply);

    expect(await rows('rc_reverse_shipping')).toEqual([
      { marketplace: 'flipkart', seller_account: 'default', category: 'shopsy_kurta', start_date: '2026-05-01', end_date: '2026-06-30' },
      { marketplace: 'flipkart', seller_account: 'default', category: 'shopsy_kurta', start_date: '2026-07-01', end_date: '2026-10-26' },
      { marketplace: 'shopsy', seller_account: 'default', category: 'shopsy_kurta', start_date: '2026-10-27', end_date: null },
      { marketplace: 'flipkart', seller_account: 'default', category: 'shopsy_sari', start_date: '2026-07-01', end_date: null },
      { marketplace: 'flipkart', seller_account: 'default', category: 'kurta', start_date: '2026-07-01', end_date: null },
      { marketplace: 'flipkart', seller_account: 'other', category: 'shopsy_kurta', start_date: '2026-07-01', end_date: null },
      { marketplace: 'flipkart', seller_account: 'default', category: 'shopsy_ethnic_set', start_date: null, end_date: '2026-10-26' },
      { marketplace: 'shopsy', seller_account: 'default', category: 'shopsy_ethnic_set', start_date: '2026-10-27', end_date: null }
    ]);
    expect(await rows('rc_fixed_fee')).toEqual([
      { marketplace: 'flipkart', seller_account: 'default', category: 'shopsy_fabric', start_date: '2026-06-17', end_date: '2026-10-26' },
      { marketplace: 'shopsy', seller_account: 'default', category: 'shopsy_fabric', start_date: '2026-10-27', end_date: null },
      { marketplace: 'flipkart', seller_account: 'default', category: 'shopsy_sari', start_date: '2026-06-17', end_date: null },
      { marketplace: 'shopsy', seller_account: 'default', category: 'shopsy_sari', start_date: null, end_date: null }
    ]);
  });

  it('is idempotent: a second run changes no row', async () => {
    const before = [...await rows('rc_reverse_shipping'), ...await rows('rc_fixed_fee')];
    await runRateCardShopsyLegacyMigration(pool, async (_pool, _version, migrate) => { await migrate(client); return true; });
    expect([...await rows('rc_reverse_shipping'), ...await rows('rc_fixed_fee')]).toEqual(before);
  });
});
