// Shopsy orders are rated from the Shopsy channel, and the legacy flipkart-labelled Shopsy rows move there once.
// Runs only against the loopback ratecard_fixture database (RATECARD_TEST_DATABASE_URL), in an isolated schema.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { runShopsyChannelMigration } from '../db/shopsyChannelMigration.js';
import { APPLICABLE_FIXED_FEE_ORDER_SQL, ORDER_RATE_CATEGORY_SQL, ORDER_RATE_MARKETPLACE_SQL, orderMarketplaceFilterSql } from '../services/orderRateChannel.js';

const url = process.env.RATECARD_TEST_DATABASE_URL;
const RATE_COLUMNS = 'id SERIAL PRIMARY KEY, marketplace TEXT, seller_account TEXT, category TEXT, brand_name TEXT, fulfilment_type TEXT, weight_slab TEXT, weight_min NUMERIC(12,3), weight_max NUMERIC(12,3), price_min NUMERIC(12,2), price_max NUMERIC(12,2), rate NUMERIC(12,2), prepaid NUMERIC(12,2), postpaid NUMERIC(12,2), prepaid_type TEXT, postpaid_type TEXT, local_fee NUMERIC(12,2), zonal_fee NUMERIC(12,2), national_fee NUMERIC(12,2), start_date DATE, end_date DATE';

describe.skipIf(!url)('Shopsy orders are rated from the Shopsy channel (PostgreSQL)', () => {
  let pool, client, schema;
  const feeFor = `SELECT o.id, (
      SELECT rc.rate FROM rc_fixed_fee rc
      WHERE LOWER(rc.category) = ${ORDER_RATE_CATEGORY_SQL}
        AND rc.marketplace = ${ORDER_RATE_MARKETPLACE_SQL}
        AND rc.seller_account = COALESCE(o.seller_account, 'default')
        AND (rc.price_min IS NULL OR rc.price_min <= COALESCE(o.final_invoice_amount, 0))
        AND (rc.price_max IS NULL OR rc.price_max >= COALESCE(o.final_invoice_amount, 0))
        AND (rc.start_date IS NULL OR rc.start_date <= o.order_date)
        AND (rc.end_date IS NULL OR rc.end_date >= o.order_date)
      ORDER BY ${APPLICABLE_FIXED_FEE_ORDER_SQL}, rc.start_date DESC NULLS LAST LIMIT 1
    ) AS fee FROM orders o ORDER BY o.id`;

  beforeAll(async () => {
    const target = new URL(url);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) || target.pathname !== '/ratecard_fixture') {
      throw new Error('Integration tests require an isolated loopback ratecard_fixture database.');
    }
    pool = new Pool({ connectionString: url });
    schema = `shopsy_${randomUUID().replaceAll('-', '')}`;
    await pool.query(`CREATE SCHEMA ${schema}`);
    client = await pool.connect();
    await client.query(`SET search_path TO ${schema}`);
    for (const table of ['rc_commission', 'rc_fixed_fee', 'rc_collection_fee', 'rc_pick_pack', 'rc_reverse_shipping']) {
      await client.query(`CREATE TABLE ${table} (${RATE_COLUMNS})`);
    }
    await client.query(`CREATE TABLE orders (id SERIAL PRIMARY KEY, marketplace TEXT, seller_account TEXT, category TEXT,
      brand_name TEXT, order_date DATE, final_invoice_amount NUMERIC(12,2), qty INT)`);
    await client.query(`INSERT INTO rc_fixed_fee (marketplace, seller_account, category, fulfilment_type, price_min, price_max, rate, start_date, end_date) VALUES
      ('shopsy', 'default', 'shopsy_kurta', 'Gold', 0, 999999, 3, '2026-10-27', '2026-12-08'),
      ('shopsy', 'default', 'shopsy_kurta', 'Bronze', 0, 999999, 5, '2026-10-27', '2026-12-08'),
      ('flipkart', 'default', 'shopsy_kurta', 'All', 0, 999999, 8, '2026-06-17', NULL),
      ('flipkart', 'default', 'kurta', 'Gold', 0, 1500, 4, '2026-10-27', NULL),
      ('flipkart', 'default', 'kurta', 'Bronze', 0, 1500, 6, '2026-10-27', NULL),
      ('shopsy', 'default', 'shopsy_sari', 'Gold', 0, 999999, 3, '2026-10-27', '2026-12-08')`);
    await client.query(`INSERT INTO orders (marketplace, seller_account, category, order_date, final_invoice_amount, qty) VALUES
      ('flipkart', 'default', 'shopsy_kurta', '2026-11-15', 800, 1),
      ('shopsy', 'default', 'kurta', '2026-11-15', 800, 1),
      ('flipkart', 'default', 'shopsy_kurta', '2026-07-15', 800, 1),
      ('flipkart', 'default', 'kurta', '2026-11-15', 800, 1),
      ('flipkart', 'default', 'shopsy_saree', '2026-11-15', 800, 1)`);
  });

  afterAll(async () => {
    if (client) {
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      client.release();
    }
    if (pool) await pool.end();
  });

  it('moves the legacy flipkart-labelled Shopsy rows to the Shopsy channel, and only those', async () => {
    const runner = async (_pool, _version, migrate) => { await migrate(client); return true; };
    await runShopsyChannelMigration(pool, runner);
    await runShopsyChannelMigration(pool, runner);
    const rows = (await client.query('SELECT marketplace, category, rate FROM rc_fixed_fee ORDER BY id')).rows;
    expect(rows).toEqual([
      { marketplace: 'shopsy', category: 'shopsy_kurta', rate: '3.00' },
      { marketplace: 'shopsy', category: 'shopsy_kurta', rate: '5.00' },
      { marketplace: 'shopsy', category: 'shopsy_kurta', rate: '8.00' },
      { marketplace: 'flipkart', category: 'kurta', rate: '4.00' },
      { marketplace: 'flipkart', category: 'kurta', rate: '6.00' },
      { marketplace: 'shopsy', category: 'shopsy_sari', rate: '3.00' },
    ]);
  });

  it('prices each order from its channel, using the applicable Gold tier and keeping legacy history', async () => {
    const fees = (await client.query(feeFor)).rows.map(row => Number(row.fee));
    // Shopsy kurta on 15 Nov (Gold beats Bronze); Shopsy kurta on 15 Jul (legacy All row); flipkart kurta (Gold beats
    // Bronze); Shopsy saree on 15 Nov (saree is sari, so the Shopsy sari Gold row).
    expect(fees).toEqual([3, 3, 8, 4, 3]);
  });

  it('a Shopsy marketplace filter finds the Shopsy orders, and a Flipkart filter still includes them', async () => {
    const ids = async marketplace => (await client.query(
      `SELECT o.id FROM orders o WHERE ${orderMarketplaceFilterSql('$1')} ORDER BY o.id`, [marketplace])).rows.map(row => row.id);
    // Orders 1, 3 and 5 are Shopsy orders stored under flipkart; order 2 is labelled shopsy; order 4 is Flipkart kurta.
    expect(await ids('shopsy')).toEqual([1, 2, 3, 5]);
    expect(await ids('flipkart')).toEqual([1, 3, 4, 5]);
  });
});
