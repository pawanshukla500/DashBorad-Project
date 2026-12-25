// Real-PostgreSQL check of the fee waiver migration, the refund fee backfill and the waiver import, in an isolated schema on the
// loopback ratecard_fixture database (RATECARD_TEST_DATABASE_URL), like the other PostgreSQL tests.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { applyAmazonFeeWaiverSchema, applyAmazonRefundFeeBackfill } from '../db/amazonSpApiMigration.js';
import { importFeeWaivers } from '../routes/amazonUpload.js';
import { ensureAmazonSettlementRollups } from '../services/amazonSettlementRollups.js';

const url = process.env.RATECARD_TEST_DATABASE_URL;

describe.skipIf(!url)('Amazon fee waiver migration (PostgreSQL)', () => {
  let admin, pool, schema;

  beforeAll(async () => {
    const target = new URL(url);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) || target.pathname !== '/ratecard_fixture') {
      throw new Error('Integration tests require an isolated loopback ratecard_fixture database.');
    }
    admin = new Pool({ connectionString: url });
    schema = `amz_fw_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await pool.query(`
      CREATE TABLE orders (id BIGSERIAL PRIMARY KEY, marketplace TEXT, warehouse_id TEXT, fulfilment_type TEXT);
      CREATE TABLE amazon_fc_master (fc_code TEXT PRIMARY KEY, fc_type TEXT);
      CREATE TABLE amazon_settlement_lines (
        id SERIAL PRIMARY KEY, settlement_id TEXT, posted_date DATE, transaction_type TEXT, amount_type TEXT, amount_description TEXT,
        amount NUMERIC(14,2), quantity INT, order_id TEXT, sku TEXT);
      INSERT INTO amazon_fc_master VALUES ('QWHF', 'FBA');
      INSERT INTO orders (marketplace, warehouse_id, fulfilment_type) VALUES ('amazon', 'QWHF', 'FBA'), ('amazon', 'BOM5', 'FBA');
      INSERT INTO amazon_settlement_lines (settlement_id, posted_date, transaction_type, amount_type, amount_description, amount, order_id, sku) VALUES
        ('S1', '2026-05-02', 'Order', 'ItemFees', 'Commission', -10, 'O1', 'K1'),
        ('S1', '2026-05-09', 'Refund', 'ItemFees', 'Commission', 10, 'O1', 'K1'),
        ('S1', '2026-05-09', 'Refund', 'ItemFees', 'Refund commission', -42, 'O1', 'K1'),
        ('S1', '2026-05-09', 'Refund', 'ItemFees', 'Refund commission IGST', -7.56, 'O1', 'K1');
    `);
    await ensureAmazonSettlementRollups(pool);
    // The table as it was before this migration.
    await pool.query('ALTER TABLE amazon_order_settlement_rollups DROP COLUMN refund_fee_base, DROP COLUMN refund_fee_tax, DROP COLUMN refund_fee_credit');
  });

  afterAll(async () => {
    if (admin) await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    if (pool) await pool.end().catch(() => {});
    if (admin) await admin.end().catch(() => {});
  });

  it('adds the refund fee columns, types QWHF as Seller Flex, then backfills the stored rollups, twice over', async () => {
    await applyAmazonFeeWaiverSchema(pool);
    await applyAmazonFeeWaiverSchema(pool);
    // Startup only adds the columns; the ledger is read afterwards.
    expect((await pool.query('SELECT refund_fee_base FROM amazon_order_settlement_rollups')).rows).toEqual([{ refund_fee_base: '0.00' }]);
    await applyAmazonRefundFeeBackfill(pool);
    await applyAmazonRefundFeeBackfill(pool);
    const { rows: [rollup] } = await pool.query('SELECT commission_base, commission_credit, refund_fee_base, refund_fee_tax FROM amazon_order_settlement_rollups');
    expect(rollup).toEqual({ commission_base: '-10.00', commission_credit: '10.00', refund_fee_base: '-42.00', refund_fee_tax: '-7.56' });
    const { rows: orders } = await pool.query('SELECT fulfilment_type FROM orders ORDER BY id');
    expect(orders.map(order => order.fulfilment_type)).toEqual(['Flex', 'FBA']);
  });

  it('imports a pasted waiver once', async () => {
    const mail = 'Apparel - Ethnic Wear (Item Price: 0 to 1000)\nWeight Handling Fee\n50% of std WHF\nDEMOBRAND\n1st May 2026 till 31st May 2026';
    expect(await importFeeWaivers(pool, 'default', mail)).toEqual({ found: 1, added: 1, rejected: [] });
    expect(await importFeeWaivers(pool, 'default', mail)).toEqual({ found: 1, added: 0, rejected: [] });
  });
});
