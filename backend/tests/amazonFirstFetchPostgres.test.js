// Real-PostgreSQL checks of the Amazon first fetch and order-wise links, in an isolated schema on the loopback
// ratecard_fixture database (RATECARD_TEST_DATABASE_URL), like the other PostgreSQL tests:
//  - the orders-report upsert keeps the zone and fulfilment type the shipments stream placed;
//  - the order trail joins lines, returns (FBA and Flex), reimbursements and settlements on the Amazon order id;
//  - the first-fetch progress SQL runs on the real sync tables;
//  - the FBA return-date data fix only touches FBA rows and is idempotent.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { orderReportUpdateSet } from '../routes/amazonUpload.js';
import { applyAmazonReturnsRequestedDate, applyAmazonSpApiSchema } from '../db/amazonSpApiMigration.js';
import { buildOrderTrail } from '../services/amazonSpApi/orderTrail.js';
import { catchUpStreams, firstFetchProgress, reapInterruptedRuns, SYNC_LOCK_KEY } from '../services/amazonSpApi/sync.js';

const url = process.env.RATECARD_TEST_DATABASE_URL;
const NOW = new Date('2026-12-16T12:00:00Z');

describe.skipIf(!url)('Amazon first fetch and order links (PostgreSQL)', () => {
  let admin, pool, schema;

  beforeAll(async () => {
    const target = new URL(url);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) || target.pathname !== '/ratecard_fixture') {
      throw new Error('Integration tests require an isolated loopback ratecard_fixture database.');
    }
    admin = new Pool({ connectionString: url });
    schema = `amz_ff_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await pool.query(`
      CREATE TABLE orders (
        id BIGSERIAL PRIMARY KEY, order_id TEXT, sku TEXT, marketplace TEXT, order_item_id TEXT, fnsku TEXT, product_name TEXT, qty INT,
        order_date DATE, purchase_date_time TIMESTAMPTZ, last_updated_date TIMESTAMPTZ, order_status TEXT, item_status TEXT, orders_status TEXT,
        return_type TEXT, fulfilment_type TEXT, warehouse_id TEXT, shipping_zone TEXT, payment_method TEXT, final_invoice_amount NUMERIC(14,2),
        shipping_fee NUMERIC(14,2), delivery_city TEXT, delivery_state TEXT, delivery_pincode TEXT, selling_channel TEXT, ship_service_level TEXT,
        is_replacement_order BOOLEAN, original_order_id TEXT, vb_export_sku TEXT, uploaded_at TIMESTAMPTZ DEFAULT NOW());
      CREATE UNIQUE INDEX uq_orders_amazon_item ON orders (order_item_id) WHERE marketplace = 'amazon' AND order_item_id IS NOT NULL AND order_item_id NOT LIKE 'AMZ:%';
      CREATE TABLE returns (
        id SERIAL PRIMARY KEY, order_item_id TEXT NOT NULL, return_id TEXT, license_plate_number TEXT, order_id TEXT, sku TEXT, marketplace TEXT,
        quantity INT, warehouse_id TEXT, disposition TEXT, return_reason TEXT, return_type TEXT, fulfilment_type TEXT, return_status TEXT,
        return_result TEXT, return_date DATE, return_date_time TIMESTAMPTZ, return_requested_date DATE, return_approval_date DATE, is_received BOOLEAN, received_date DATE);
      CREATE TABLE amazon_settlements (settlement_id TEXT PRIMARY KEY, settlement_start_date DATE, settlement_end_date DATE, deposit_date DATE, total_amount NUMERIC(14,2));
      CREATE TABLE amazon_settlement_lines (
        id SERIAL PRIMARY KEY, settlement_id TEXT, posted_date DATE, transaction_type TEXT, amount_type TEXT, amount_description TEXT,
        amount NUMERIC(14,2), order_id TEXT, sku TEXT);
    `);
    await applyAmazonSpApiSchema(pool); // the real sync tables (runs, chunks, cursors, reimbursements)
  });

  afterAll(async () => {
    if (admin) await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    if (pool) await pool.end().catch(() => {});
    if (admin) await admin.end().catch(() => {});
  });

  describe('orders-report upsert', () => {
    const FIELDS = ['order_id', 'sku', 'marketplace', 'order_item_id', 'qty', 'shipping_zone', 'fulfilment_type'];
    const upsert = (row) => pool.query(
      `INSERT INTO orders (${FIELDS.join(',')}) VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (order_item_id) WHERE marketplace = 'amazon' AND order_item_id IS NOT NULL AND order_item_id NOT LIKE 'AMZ:%' DO UPDATE SET ${orderReportUpdateSet(FIELDS)}`,
      FIELDS.map(f => row[f] ?? null));

    it('keeps the zone and fulfilment type of a line the shipments stream placed, and still updates the rest', async () => {
      const base = { order_id: '171-0000001-0000001', sku: 'A', marketplace: 'amazon', order_item_id: '111', qty: 1, shipping_zone: 'National', fulfilment_type: 'FBA' };
      await upsert(base);
      await pool.query(`UPDATE orders SET warehouse_id = 'QWHF', shipping_zone = 'Zone B', fulfilment_type = 'Flex' WHERE order_id = $1`, [base.order_id]);
      await upsert({ ...base, qty: 2 }); // the orders report arrives again with the channel default
      const { rows: [r] } = await pool.query('SELECT qty, shipping_zone, fulfilment_type, warehouse_id FROM orders WHERE order_id = $1', [base.order_id]);
      expect(r).toEqual({ qty: 2, shipping_zone: 'Zone B', fulfilment_type: 'Flex', warehouse_id: 'QWHF' });
    });

    it('a line with no centre yet still takes the report values, and a new line gets the defaults', async () => {
      const base = { order_id: '171-0000002-0000002', sku: 'B', marketplace: 'amazon', order_item_id: '222', qty: 1, shipping_zone: 'National', fulfilment_type: 'FBA' };
      await upsert(base);
      await upsert({ ...base, shipping_zone: 'Zone C', fulfilment_type: 'Flex' }); // e.g. a manual report that does carry a centre
      const { rows: [r] } = await pool.query('SELECT shipping_zone, fulfilment_type FROM orders WHERE order_id = $1', [base.order_id]);
      expect(r).toEqual({ shipping_zone: 'Zone C', fulfilment_type: 'Flex' });
    });
  });

  describe('order trail', () => {
    const ORDER = '171-1111111-2222222';

    beforeAll(async () => {
      await pool.query(`
        INSERT INTO orders (order_id, sku, marketplace, order_item_id, qty, order_date, purchase_date_time, item_status, order_status, fulfilment_type, warehouse_id, payment_method, final_invoice_amount)
        VALUES ('${ORDER}', 'SKU-A', 'amazon', '9001', 1, '2026-10-01', '2026-10-01T04:00:00Z', 'Shipped', 'Shipped', 'Flex', 'QWHF', 'COD', 999.00),
               ('${ORDER}', 'SKU-B', 'amazon', '9002', 2, '2026-10-01', '2026-10-01T04:00:00Z', 'Shipped', 'Shipped', 'FBA', NULL, NULL, 500.00);
        INSERT INTO returns (order_item_id, return_id, order_id, sku, marketplace, quantity, return_type, fulfilment_type, return_date, return_date_time, return_requested_date)
        VALUES ('RMA1-SKU-A', 'RMA1', '${ORDER}', 'SKU-A', 'amazon', 1, 'CUSTOMER_RETURN', 'Flex', NULL, NULL, '2026-10-09'),
               ('LPN7-${ORDER}', 'LPN7', '${ORDER}', 'SKU-B', 'amazon', 1, 'CUSTOMER_RETURN', 'FBA', '2026-10-12', '2026-10-12T05:00:00Z', '2026-10-12'),
               ('LPN8-${ORDER}', 'LPN8', '${ORDER}', 'SKU-Z', 'amazon', 1, 'RTO', 'FBA', '2026-10-13', '2026-10-13T05:00:00Z', '2026-10-13');
        INSERT INTO amazon_reimbursements (reimbursement_id, amazon_order_id, sku, reason, amount_total, quantity_total, approval_date)
        VALUES ('R1', '${ORDER}', 'SKU-B', 'CUSTOMER_RETURN_NOT_RECEIVED', 250.50, 1, '2026-11-01T00:00:00Z');
        INSERT INTO amazon_settlements (settlement_id, settlement_start_date, settlement_end_date, deposit_date, total_amount)
        VALUES ('S1', '2026-10-01', '2026-10-14', '2026-10-16', 1000), ('S2', '2026-10-15', '2026-10-28', '2026-10-30', 500);
        INSERT INTO amazon_settlement_lines (settlement_id, posted_date, transaction_type, amount_type, amount_description, amount, order_id, sku) VALUES
          ('S1', '2026-10-04', 'Order', 'ItemPrice', 'Principal', 999.00, '${ORDER}', 'SKU-A'),
          ('S1', '2026-10-04', 'Order', 'ItemFees', 'Commission', -150.00, '${ORDER}', 'SKU-A'),
          ('S1', '2026-10-05', 'Order', 'ItemPrice', 'Principal', 500.00, '${ORDER}', 'SKU-B'),
          ('S2', '2026-10-20', 'Refund', 'ItemPrice', 'Principal', -999.00, '${ORDER}', 'SKU-A'),
          ('S2', '2026-10-20', 'Refund', 'ItemFees', 'RefundCommission', -30.00, '${ORDER}', 'SKU-A');
        INSERT INTO amazon_sync_cursors (stream, synced_through) VALUES ('orders', '2026-12-16T09:00:00Z');`);
    });

    it('links lines, both kinds of return, the reimbursement and the settlements by the Amazon order id', async () => {
      const t = await buildOrderTrail(pool, ORDER, { now: NOW });
      expect(t.found).toBe(true);
      expect(t.lines.map(l => [l.sku, l.qty, l.payment_method, l.warehouse_id])).toEqual([['SKU-A', 1, 'COD', 'QWHF'], ['SKU-B', 2, null, null]]);
      expect(t.returns.map(r => [r.fulfilment_type, r.sku, r.quantity])).toEqual([['Flex', 'SKU-A', 1], ['FBA', 'SKU-B', 1], ['FBA', 'SKU-Z', 1]]);
      expect(t.reimbursements).toMatchObject([{ reimbursement_id: 'R1', amount_total: 250.5 }]);
      expect(t.reimbursementTotal).toBe(250.5);
      expect(t.settlements.map(s => [s.settlementId, s.depositDate, s.net])).toEqual([['S1', '2026-10-16', 1349], ['S2', '2026-10-30', -1029]]);
      // a refund's commission is a fee, not refunded money
      expect(t.settlementTotals).toEqual({ sale: 1499, refunds: -999, fees: -180, other: 0, net: 320 });
      expect(t.syncedThrough.orders).toBe('2026-12-16T09:00:00.000Z');
    });

    it('builds one dated timeline and names what is not linked', async () => {
      const t = await buildOrderTrail(pool, ORDER, { now: NOW });
      expect(t.timeline.map(e => e.type)).toEqual(['ordered', 'sale', 'returned', 'returned', 'returned', 'deposit', 'refund', 'deposit', 'reimbursed']);
      expect([...t.timeline.map(e => e.at)].sort()).toEqual(t.timeline.map(e => e.at)); // chronological
      expect(t.flags.map(f => f.code).sort()).toEqual(['payment_method_missing', 'return_sku_not_in_order', 'warehouse_missing']);
      expect(t.flags.find(f => f.code === 'return_sku_not_in_order').message).toContain('SKU-Z');
    });

    it('dates a Flex return by its pick-up date (the RMA file has no return date) and waits for settlement only on shipped lines', async () => {
      const t = await buildOrderTrail(pool, ORDER, { now: NOW });
      expect(t.timeline.find(e => e.ref === 'RMA1')).toMatchObject({ type: 'returned', at: '2026-10-09T00:00:00.000Z' });
      await pool.query(`INSERT INTO orders (order_id, sku, marketplace, order_item_id, qty, order_date, purchase_date_time, item_status, order_status, warehouse_id, payment_method)
        VALUES ('171-3333333-4444444', 'U', 'amazon', '7001', 1, '2026-09-01', '2026-09-01T04:00:00Z', 'Unshipped', 'Pending', 'DEL2', 'COD'),
               ('171-4444444-5555555', 'S', 'amazon', '7002', 1, '2026-09-01', '2026-09-01T04:00:00Z', 'Shipped', 'Shipped', 'DEL2', 'COD')`);
      expect((await buildOrderTrail(pool, '171-3333333-4444444', { now: NOW })).flags.map(f => f.code)).not.toContain('settlement_pending');
      expect((await buildOrderTrail(pool, '171-4444444-5555555', { now: NOW })).flags.map(f => f.code)).toContain('settlement_pending');
    });

    it('answers found=false for an unknown order and reports settlement data stored without an order line', async () => {
      expect((await buildOrderTrail(pool, '171-9999999-9999999', { now: NOW })).found).toBe(false);
      await pool.query(`INSERT INTO amazon_settlement_lines (settlement_id, posted_date, transaction_type, amount_type, amount_description, amount, order_id, sku)
                        VALUES ('S1', '2026-10-04', 'Order', 'ItemPrice', 'Principal', 10, '171-5555555-5555555', 'X')`);
      const t = await buildOrderTrail(pool, '171-5555555-5555555', { now: NOW });
      expect(t.found).toBe(true);
      expect(t.lines).toEqual([]);
      expect(t.flags.map(f => f.code)).toContain('order_missing');
    });
  });

  describe('first fetch progress on the real sync tables', () => {
    it('reads cursors, chunk errors and running runs, and asks catch-up for the streams that are behind', async () => {
      await pool.query(`DELETE FROM amazon_sync_cursors`);
      await pool.query(`INSERT INTO amazon_sync_cursors (stream, synced_through) VALUES
        ('orders', '2026-12-16T09:00:00Z'), ('shipments', '2026-12-16T09:00:00Z'), ('returns_fba', '2026-11-01T00:00:00Z'),
        ('reimbursements', '2026-12-16T09:00:00Z'), ('settlements', '2026-12-10T00:00:00Z'), ('settlements_history', '2026-12-16T09:00:00Z'), ('payments', '2026-08-01T00:00:00Z')`);
      await pool.query(`INSERT INTO amazon_sync_chunks (stream, window_start, window_end, status, last_error) VALUES
        ('returns_fba', '2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z', 'error', 'quota'),
        ('returns_fba', '2026-10-01T00:00:00Z', '2026-11-01T00:00:00Z', 'done', NULL),
        ('payments', '2026-07-01T00:00:00Z', '2026-07-04T00:00:00Z', 'error', 'old failure')`);
      const env = { AMAZON_SYNC_FLOOR: '2026-04-01' };
      const p = await firstFetchProgress(pool, NOW, env);
      const by = Object.fromEntries(p.streams.map(s => [s.stream, s]));
      expect(by.returns_fba).toMatchObject({ state: 'failing', lastError: 'quota', chunksDone: 1, chunksFailing: 1 });
      // a failed window the cursor has already passed is history, not a failure (windows end at "now minus 3 h", so each run uses new keys)
      expect(by.payments).toMatchObject({ state: 'behind', chunksFailing: 0, lastError: null });
      expect(by.orders.state).toBe('complete');
      expect(p.state).toBe('in_progress');
      expect(await catchUpStreams(pool, NOW, env)).toEqual(['orders', 'returns_fba', 'payments']);
      await pool.query(`INSERT INTO amazon_sync_runs (trigger, status, started_at) VALUES ('backfill', 'running', $1)`, [new Date(+NOW - 60_000)]);
      expect((await firstFetchProgress(pool, NOW, env)).running).toBe(true);
      expect(await catchUpStreams(pool, NOW, env)).toEqual([]); // a run is in progress
    });
  });

  describe('failing windows and interrupted runs', () => {
    it('counts a failing window once however many error rows it has, and drops one the cursor has passed (history included)', async () => {
      await pool.query(`DELETE FROM amazon_sync_chunks; DELETE FROM amazon_sync_runs; DELETE FROM amazon_sync_cursors`);
      await pool.query(`INSERT INTO amazon_sync_cursors (stream, synced_through) VALUES
        ('orders', '2026-12-16T09:00:00Z'), ('settlements_history', '2026-12-16T09:00:00Z'), ('payments', '2026-12-16T09:00:00Z')`);
      await pool.query(`INSERT INTO amazon_sync_chunks (stream, window_start, window_end, status, last_error) VALUES
        ('orders', '2026-12-10T00:00:00Z', '2026-12-17T00:00:00Z', 'error', 'quota'),
        ('orders', '2026-12-10T00:00:00Z', '2026-12-17T02:00:00Z', 'error', 'quota again'),
        ('orders', '2026-12-10T00:00:00Z', '2026-12-17T04:00:00Z', 'error', 'quota third'),
        ('settlements_history', '2026-05-01T00:00:00Z', '2026-05-15T00:00:00Z', 'error', 'unbalanced group, fixed by a later pass')`);
      const p = await firstFetchProgress(pool, NOW, { AMAZON_SYNC_FLOOR: '2026-04-01' });
      const by = Object.fromEntries(p.streams.map(s => [s.stream, s]));
      expect(by.orders).toMatchObject({ state: 'failing', chunksFailing: 1 });
      expect(by.settlements_history).toMatchObject({ state: 'complete', chunksFailing: 0, lastError: null });
    });

    it('marks runs a dead process left running, but only while nobody holds the sync lock', async () => {
      await pool.query(`DELETE FROM amazon_sync_runs`);
      await pool.query(`INSERT INTO amazon_sync_runs (trigger, status, started_at) VALUES ('schedule', 'running', NOW()), ('backfill', 'ok', NOW())`);
      const holder = await pool.connect(); // a live run keeps the advisory lock on its own connection
      try {
        await holder.query('SELECT pg_advisory_lock($1)', [SYNC_LOCK_KEY]);
        expect(await reapInterruptedRuns(pool)).toBe(0);
        expect((await pool.query(`SELECT status FROM amazon_sync_runs WHERE trigger = 'schedule'`)).rows[0].status).toBe('running');
      } finally {
        await holder.query('SELECT pg_advisory_unlock($1)', [SYNC_LOCK_KEY]).catch(() => {});
        holder.release();
      }
      expect(await reapInterruptedRuns(pool)).toBe(1);
      const { rows } = await pool.query(`SELECT trigger, status, error_msg FROM amazon_sync_runs ORDER BY trigger`);
      expect(rows[0]).toMatchObject({ trigger: 'backfill', status: 'ok' });
      expect(rows[1]).toMatchObject({ trigger: 'schedule', status: 'error' });
      expect(rows[1].error_msg).toMatch(/interrupted/);
      expect(await reapInterruptedRuns(pool)).toBe(0);
    });
  });

  describe('FBA return-date data fix', () => {
    it('copies the return date into return_requested_date for FBA returns only, and is idempotent', async () => {
      await pool.query(`INSERT INTO returns (order_item_id, order_id, sku, marketplace, fulfilment_type, return_date) VALUES
        ('fix-fba', 'o1', 's', 'amazon', 'FBA', '2026-05-05'), ('fix-flex', 'o2', 's', 'amazon', 'Flex', '2026-05-06'), ('fix-fk', 'o3', 's', 'flipkart', 'FBA', '2026-05-07')`);
      await applyAmazonReturnsRequestedDate(pool);
      await applyAmazonReturnsRequestedDate(pool);
      const { rows } = await pool.query(`SELECT order_item_id, to_char(return_requested_date, 'YYYY-MM-DD') AS d FROM returns WHERE order_item_id LIKE 'fix-%' ORDER BY 1`);
      expect(rows).toEqual([{ order_item_id: 'fix-fba', d: '2026-05-05' }, { order_item_id: 'fix-fk', d: null }, { order_item_id: 'fix-flex', d: null }]);
    });
  });
});
