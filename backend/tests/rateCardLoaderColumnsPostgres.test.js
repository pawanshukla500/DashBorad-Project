// Old-shape rc_* tables (created before marketplace/seller_account/
// fulfilment columns existed) must heal at startup: ensureRateCardLoaderColumns
// adds every column loadFromDb selects, so the loader queries succeed instead
// of failing the whole card ("The flipkart rate card could not be loaded").
// Runs only against the loopback ratecard_fixture database
// (RATECARD_TEST_DATABASE_URL), in an isolated schema; unit twin is
// rateCardLoaderColumns.test.js. The last case runs the real loadFromDb:
// its `SELECT *, TO_CHAR(start_date) AS start_date` queries once made a bare
// ORDER BY start_date ambiguous, which the trimmed selects here never caught.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { randomUUID } from 'node:crypto';

const db = vi.hoisted(() => ({ client: null }));
vi.mock('../db/index.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getPool: () => db.client,
}));

const { ensureRateCardLoaderColumns } = await import('../db/initDb.js');
const { loadFromDb } = await import('../services/rateCard.js');

const url = process.env.RATECARD_TEST_DATABASE_URL;

// The minimal shapes from the TABLES creates in initDb.js (pre-column era).
const OLD_TABLES = [
  `CREATE TABLE rc_commission (id SERIAL PRIMARY KEY, category TEXT NOT NULL, start_date DATE, end_date DATE, price_min NUMERIC(12,2) DEFAULT 0, price_max NUMERIC(12,2) DEFAULT 999999, rate NUMERIC(8,6) NOT NULL DEFAULT 0)`,
  `CREATE TABLE rc_fixed_fee (id SERIAL PRIMARY KEY, category TEXT NOT NULL, start_date DATE, end_date DATE, price_min NUMERIC(12,2) DEFAULT 0, price_max NUMERIC(12,2) DEFAULT 999999, rate NUMERIC(10,2) NOT NULL DEFAULT 0)`,
  `CREATE TABLE rc_collection_fee (id SERIAL PRIMARY KEY, category TEXT NOT NULL, start_date DATE, end_date DATE, price_min NUMERIC(12,2) DEFAULT 0, price_max NUMERIC(12,2) DEFAULT 999999, prepaid NUMERIC(8,6) DEFAULT 0, postpaid NUMERIC(8,6) DEFAULT 0)`,
  `CREATE TABLE rc_pick_pack (id SERIAL PRIMARY KEY, category TEXT NOT NULL, start_date DATE, end_date DATE, price_min NUMERIC(12,2) DEFAULT 0, price_max NUMERIC(12,2) DEFAULT 999999, rate NUMERIC(10,2) NOT NULL DEFAULT 0)`,
  `CREATE TABLE rc_reverse_shipping (id SERIAL PRIMARY KEY, category TEXT NOT NULL, start_date DATE, end_date DATE, weight_slab TEXT, local_fee NUMERIC(10,2) DEFAULT 0, zonal_fee NUMERIC(10,2) DEFAULT 0, national_fee NUMERIC(10,2) DEFAULT 0)`,
  `CREATE TABLE rc_franchise_fee (id SERIAL PRIMARY KEY, category TEXT NOT NULL, start_date DATE, end_date DATE, price_min NUMERIC(12,2) DEFAULT 0, price_max NUMERIC(12,2) DEFAULT 999999, rate NUMERIC(10,2) NOT NULL DEFAULT 0)`,
];

// The loader's per-table select shapes (accountSql + ordered columns), trimmed.
const ACCOUNT_SQL = `COALESCE(NULLIF(TRIM(seller_account), ''), 'default')`;
const LOADER_SELECTS = [
  `SELECT category, COALESCE(brand_name, '') AS brand_name, price_min, price_max, rate FROM rc_commission WHERE marketplace = 'flipkart' AND ${ACCOUNT_SQL} = ANY(ARRAY['default']) ORDER BY category, price_min`,
  `SELECT category, fulfilment_type, price_min, price_max, rate FROM rc_fixed_fee WHERE marketplace = 'flipkart' AND ${ACCOUNT_SQL} = ANY(ARRAY['default']) ORDER BY category, price_min`,
  `SELECT category, COALESCE(fulfilment_type,'ALL') AS fulfilment_type, price_min, price_max, prepaid, postpaid, COALESCE(prepaid_type,'pct') AS prepaid_type, COALESCE(postpaid_type,'pct') AS postpaid_type FROM rc_collection_fee WHERE marketplace = 'flipkart' AND ${ACCOUNT_SQL} = ANY(ARRAY['default']) ORDER BY category, price_min`,
  `SELECT *, COALESCE(fulfilment_type,'ALL') AS fulfilment_type FROM rc_pick_pack WHERE marketplace = 'flipkart' AND ${ACCOUNT_SQL} = ANY(ARRAY['default']) ORDER BY category, price_min`,
  `SELECT category, price_min, price_max, weight_slab, local_fee FROM rc_reverse_shipping WHERE marketplace = 'flipkart' AND ${ACCOUNT_SQL} = ANY(ARRAY['default']) ORDER BY category, price_min`,
  `SELECT category, COALESCE(brand_name,'') AS brand_name, price_min, price_max, rate FROM rc_franchise_fee WHERE marketplace = 'flipkart' AND ${ACCOUNT_SQL} = ANY(ARRAY['default']) ORDER BY category, price_min`,
];

describe.skipIf(!url)('rc loader columns heal old-shape tables (PostgreSQL)', () => {
  let pool, client, schema;

  beforeAll(async () => {
    const target = new URL(url);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) || target.pathname !== '/ratecard_fixture') {
      throw new Error('Integration tests require an isolated loopback ratecard_fixture database.');
    }
    pool = new Pool({ connectionString: url });
    schema = `rcloader_${randomUUID().replaceAll('-', '')}`;
    await pool.query(`CREATE SCHEMA ${schema}`);
    client = await pool.connect();
    db.client = client;
    await client.query(`SET search_path TO ${schema}`);
    await client.query(`CREATE TABLE schema_version (id SERIAL PRIMARY KEY, version TEXT NOT NULL UNIQUE, applied_at TIMESTAMPTZ DEFAULT NOW())`);
    for (const ddl of OLD_TABLES) await client.query(ddl);
  });

  afterAll(async () => {
    if (client) {
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      client.release();
    }
    if (pool) await pool.end().catch(() => {});
  });

  it('loader selects fail before the ensure on old-shape tables', async () => {
    await expect(client.query(LOADER_SELECTS[2])).rejects.toThrow(/fulfilment_type|seller_account/);
  });

  it('ensure adds the columns and every loader select succeeds', async () => {
    await ensureRateCardLoaderColumns(client);
    for (const sql of LOADER_SELECTS) {
      const { rows } = await client.query(sql);
      expect(rows).toEqual([]);
    }
    const { rows } = await client.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'rc_franchise_fee' ORDER BY column_name`,
    );
    const cols = rows.map(r => r.column_name);
    expect(cols).toContain('marketplace');
    expect(cols).toContain('seller_account');
    expect(cols).toContain('brand_name');
  });

  it('second ensure is a no-op', async () => {
    await ensureRateCardLoaderColumns(client);
    const { rows } = await client.query(`SELECT version FROM schema_version WHERE version = '2026.12.rc-loader-columns-1'`);
    expect(rows).toHaveLength(1);
  });

  it('the real loadFromDb reads every table, later period first', async () => {
    await ensureRateCardLoaderColumns(client); // no-op after the cases above; lets this case run alone
    const tables = ['rc_commission', 'rc_fixed_fee', 'rc_collection_fee', 'rc_pick_pack', 'rc_reverse_shipping', 'rc_franchise_fee'];
    for (const table of tables) {
      // Two overlapping periods of one category; the later start must come first.
      await client.query(
        `INSERT INTO ${table} (category, start_date, marketplace, seller_account) VALUES
           ('kurta', DATE '2026-01-01', 'myntra', 'myntra_ej'), ('kurta', DATE '2026-06-01', 'myntra', 'myntra_ej')`,
      );
    }
    const card = await loadFromDb('myntra', 'myntra_ej');
    expect(card).not.toBeNull();
    for (const key of ['commission', 'fixedFee', 'collectionFee', 'pickAndPack', 'reverseShipping', 'franchiseFee']) {
      expect(card[key].map(r => r.startDate)).toEqual(['2026-06-01', '2026-01-01']);
    }
    const flipkart = await loadFromDb('flipkart', 'default');
    expect(flipkart.pickAndPack).toEqual([]);
  });
});
