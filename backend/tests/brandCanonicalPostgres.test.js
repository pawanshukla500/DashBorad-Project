// One brand stored under several spellings (HERE&NOW / Here&Now / ' here&now ',
// DIVASTRI / Divastri) is one brand in every breakdown: grouping by the
// canonical key from services/brandSql.js merges the lines and shows the
// most frequent stored spelling. Runs only against the loopback
// ratecard_fixture database (RATECARD_TEST_DATABASE_URL), in an isolated
// schema, like the other PostgreSQL tests; the static twin is
// brandCanonical.test.js.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { brandDisplaySql, brandKey, brandKeySql, brandRawSql } from '../services/brandSql.js';

const url = process.env.RATECARD_TEST_DATABASE_URL;

const COMBINED_SQL = `
  WITH raw AS (
    SELECT ${brandKeySql('o')} AS brand_key, ${brandRawSql('o')} AS raw_brand,
           COUNT(*) AS orders, COALESCE(SUM(o.final_invoice_amount), 0) AS revenue
    FROM orders o
    GROUP BY brand_key, raw_brand
  ), mode AS (
    SELECT brand_key, ${brandDisplaySql('raw_brand', 'orders')} AS brand
    FROM raw GROUP BY brand_key
  )
  SELECT mode.brand, SUM(raw.orders) AS orders, SUM(raw.revenue) AS revenue
  FROM raw JOIN mode USING (brand_key)
  GROUP BY brand_key, mode.brand
  ORDER BY revenue DESC NULLS LAST`;

const BY_MP_SQL = `
  WITH raw AS (
    SELECT ${brandKeySql('o')} AS brand_key, ${brandRawSql('o')} AS raw_brand,
           COALESCE(o.marketplace, 'Unknown') AS marketplace,
           COUNT(*) AS orders, COALESCE(SUM(o.final_invoice_amount), 0) AS revenue
    FROM orders o
    GROUP BY brand_key, raw_brand, COALESCE(o.marketplace, 'Unknown')
  ), totals AS (
    SELECT brand_key, raw_brand, SUM(orders) AS c FROM raw GROUP BY brand_key, raw_brand
  ), mode AS (
    SELECT brand_key, ${brandDisplaySql('raw_brand', 'c')} AS brand
    FROM totals GROUP BY brand_key
  )
  SELECT mode.brand, raw.marketplace, SUM(raw.orders) AS orders, SUM(raw.revenue) AS revenue
  FROM raw JOIN mode USING (brand_key)
  GROUP BY brand_key, mode.brand, raw.marketplace
  ORDER BY marketplace, revenue DESC NULLS LAST`;

const FILTERS_SQL = `
  SELECT raw_brand AS val FROM (
    SELECT DISTINCT ON (brand_key) raw_brand
    FROM (
      SELECT ${brandKeySql('o')} AS brand_key, ${brandRawSql('o')} AS raw_brand, COUNT(*) AS c
      FROM orders o
      WHERE o.brand_name IS NOT NULL AND BTRIM(o.brand_name) <> ''
      GROUP BY brand_key, raw_brand
    ) brand_counts
    ORDER BY brand_key, c DESC, raw_brand COLLATE "C"
  ) brands`;

const SKU_MERGE_SQL = `
  WITH raw_agg AS (
    SELECT ${brandKeySql('o')} AS brand_key, ${brandRawSql('o')} AS raw_brand,
           COALESCE(o.sku, 'Unknown') AS sku,
           COUNT(*) AS orders, COALESCE(SUM(o.final_invoice_amount), 0) AS revenue
    FROM orders o
    GROUP BY brand_key, raw_brand, COALESCE(o.sku, 'Unknown')
  ), totals AS (
    SELECT brand_key, raw_brand, SUM(orders) AS c FROM raw_agg GROUP BY brand_key, raw_brand
  ), mode AS (
    SELECT brand_key, ${brandDisplaySql('raw_brand', 'c')} AS brand
    FROM totals GROUP BY brand_key
  ), agg AS (
    SELECT brand_key, sku, SUM(orders) AS orders, SUM(revenue) AS revenue
    FROM raw_agg GROUP BY brand_key, sku
  )
  SELECT mode.brand, agg.sku, agg.orders, agg.revenue
  FROM agg JOIN mode USING (brand_key)
  ORDER BY mode.brand, agg.revenue DESC NULLS LAST`;

describe.skipIf(!url)('brand spellings merge into one line (PostgreSQL)', () => {
  let pool, client, schema;

  beforeAll(async () => {
    const target = new URL(url);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) || target.pathname !== '/ratecard_fixture') {
      throw new Error('Integration tests require an isolated loopback ratecard_fixture database.');
    }
    pool = new Pool({ connectionString: url });
    schema = `brand_${randomUUID().replaceAll('-', '')}`;
    await pool.query(`CREATE SCHEMA ${schema}`);
    client = await pool.connect();
    await client.query(`SET search_path TO ${schema}`);
    await client.query(`CREATE TABLE orders (id SERIAL PRIMARY KEY, brand_name TEXT, marketplace TEXT, sku TEXT, final_invoice_amount NUMERIC(12,2))`);
    const seed = [
      ...Array(3).fill(['HERE&NOW', 'flipkart', 'S1', 100]),
      ...Array(2).fill(['Here&Now', 'flipkart', 'S1', 200]),
      ['Here&Now', 'myntra', 'S2', 50],
      [' here&now ', 'flipkart', 'S3', 10],
      ...Array(2).fill(['DIVASTRI', 'flipkart', 'S4', 30]),
      ['Divastri', 'amazon', 'S4', 40],
      [null, 'flipkart', 'S5', 5],
      ['', 'flipkart', 'S5', 6],
    ];
    for (const [brand, mp, sku, amount] of seed) {
      await client.query('INSERT INTO orders (brand_name, marketplace, sku, final_invoice_amount) VALUES ($1,$2,$3,$4)', [brand, mp, sku, amount]);
    }
  });

  afterAll(async () => {
    if (client) {
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      client.release();
    }
    if (pool) await pool.end().catch(() => {});
  });

  it('combined: spelling variants merge, most frequent spelling displays', async () => {
    const { rows } = await client.query(COMBINED_SQL);
    expect(rows.map(r => [r.brand, +r.orders, +r.revenue])).toEqual([
      ['HERE&NOW', 7, 760],
      ['DIVASTRI', 3, 100],
      ['Unknown', 2, 11],
    ]);
  });

  it('by marketplace: variants merge within each marketplace too', async () => {
    const { rows } = await client.query(BY_MP_SQL);
    expect(rows.map(r => [r.brand, r.marketplace, +r.orders]).sort()).toEqual([
      ['DIVASTRI', 'amazon', 1],
      ['DIVASTRI', 'flipkart', 2],
      ['HERE&NOW', 'flipkart', 6],
      ['HERE&NOW', 'myntra', 1],
      ['Unknown', 'flipkart', 2],
    ]);
  });

  it('filter list: one entry per brand, no blank', async () => {
    const { rows } = await client.query(FILTERS_SQL);
    expect(rows.map(r => r.val).sort()).toEqual(['DIVASTRI', 'HERE&NOW']);
  });

  it('brand filter: either spelling matches every variant', async () => {
    for (const [spelling, expected] of [['Here&Now', 7], ['DIVASTRI', 3], ['Divastri', 3]]) {
      const { rows } = await client.query(
        `SELECT COUNT(*) AS c FROM orders o WHERE ${brandKeySql('o')} = $1`,
        [brandKey(spelling)],
      );
      expect(+rows[0].c).toBe(expected);
    }
  });

  it('top SKUs: one SKU row per brand merges its spelling variants', async () => {
    const { rows } = await client.query(SKU_MERGE_SQL);
    const s1 = rows.filter(r => r.brand === 'HERE&NOW' && r.sku === 'S1');
    expect(s1).toHaveLength(1);
    expect([+s1[0].orders, +s1[0].revenue]).toEqual([5, 700]);
  });
});
