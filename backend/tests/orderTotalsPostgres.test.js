// Settlement totals per seller: two sellers with the same item id keep their own money, in the table and in the reports.
// Needs the loopback ratecard_fixture database (isolated schema, synthetic data).
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ensureOrderSettlementTotals, refreshOrderSettlementTotals } from '../services/orderSettlementTotals.js';
import { computeOutstandingMatrix } from '../services/outstandingPaymentsService.js';
import { buildMonthlyDetailedSql, parseMonthlyDetailedQuery } from '../routes/export.js';
import { SETTLEMENT_SCOPE_CHECK_SQL } from '../scripts/settlement-scope-check.js';
import { insertRow, openMeeshoScratch } from './helpers/meeshoPgSeed.js';

const url = process.env.RATECARD_TEST_DATABASE_URL;
const mocks = vi.hoisted(() => ({ pool: null }));
vi.mock('../db/index.js', async importOriginal => ({ ...(await importOriginal()), isDbConfigured: async () => true, getPool: () => mocks.pool }));

const MONEY = ['bank_settlement', 'refund', 'commission', 'fixed_fee', 'collection_fee', 'pick_pack_fee', 'shipping_fee', 'reverse_shipping', 'franchise_fee',
  'tcs', 'tds', 'gst_on_mp_fees', 'protection_fund', 'sale_amount', 'total_offer_amount', 'my_share', 'marketplace_fee'];

describe.skipIf(!url)('settlement totals per seller (PostgreSQL)', () => {
  let db; let server; let base;
  const pay = (order_item_id, marketplace, seller_account, bank_settlement) => insertRow(db.client, 'unified_settlements', {
    order_item_id, marketplace, seller_account, bank_settlement, sale_amount: 100, quantity: 1, payment_date: '2026-06-20',
  });
  const order = (order_item_id, marketplace, seller_account) => insertRow(db.client, 'orders', {
    order_item_id, order_id: `${marketplace}/${seller_account}`, marketplace, seller_account, order_date: '2026-06-01', final_invoice_amount: 100, orders_status: 'Delivered',
  });
  const totals = async () => (await db.client.query(
    'SELECT order_item_id, order_scope, net_bank::float AS net FROM order_settlement_totals_by_seller ORDER BY 1, 2')).rows.map(row => Object.values(row));

  beforeAll(async () => {
    db = await openMeeshoScratch(url, 'totals');
    await db.client.query(`
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS brand_name TEXT;
      ALTER TABLE returns ADD COLUMN IF NOT EXISTS final_condition TEXT, ADD COLUMN IF NOT EXISTS primary_pv_output TEXT;
      CREATE VIEW order_returns AS SELECT * FROM returns;
      CREATE TABLE order_settlement_totals (order_item_id TEXT PRIMARY KEY, net_bank NUMERIC);
      INSERT INTO order_settlement_totals VALUES ('SAME', 240);
      CREATE TABLE unified_settlements (order_item_id TEXT, marketplace TEXT, seller_account TEXT, payment_date DATE, quantity INT, ${MONEY.map(column => `${column} NUMERIC DEFAULT 0`).join(', ')});
      CREATE TABLE fee_disputes (order_item_id TEXT, fee_type TEXT, dispute_status TEXT);
      CREATE TABLE vb_sku_master (vb_export_sku TEXT, category TEXT);
      CREATE TABLE mp_config (marketplace TEXT, is_active BOOLEAN);
      CREATE TABLE marketplace_accounts (marketplace TEXT, is_active BOOLEAN);
      CREATE TABLE mp_invoices (marketplace TEXT, seller_account TEXT, invoice_date DATE, net_payable NUMERIC, amount_received NUMERIC);
      CREATE TABLE fk_spf_claims (payment_date DATE, settlement_value NUMERIC);
      CREATE TABLE fk_storage_recall (payment_date DATE, settlement_value NUMERIC);
      CREATE TABLE fk_ads (payment_date DATE, settlement_value NUMERIC)`);
    mocks.pool = db.scoped;
    // One id, four sellers. Flipkart and Myntra VB were paid; Myntra EJ and Zepto were not.
    for (const seller of [['flipkart', 'default'], ['myntra', 'myntra_vb'], ['myntra', 'myntra_ej'], ['zepto', 'default']]) await order('SAME', ...seller);
    await pay('SAME', 'flipkart', 'default', 90);
    await pay('SAME', 'flipkart', 'default', -10);
    await pay('SAME', 'myntra', 'myntra_vb', 70);
    await order('SHOPSY', 'shopsy', 'default');
    await pay('SHOPSY', 'flipkart', 'default', 50);
    await ensureOrderSettlementTotals(db.scoped);

    const app = express();
    app.use((await import('../routes/data.js')).default);
    server = app.listen(0, '127.0.0.1');
    await new Promise(done => { server.once('listening', done); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => { await new Promise(done => (server ? server.close(done) : done())); if (db) await db.close(); });

  it('start-up builds the new table on its own and leaves the old one for a rollback', async () => {
    expect(await totals()).toEqual([['SAME', 'flipkart', 80], ['SAME', 'myntra_vb', 70], ['SHOPSY', 'flipkart', 50]]);
    expect((await db.client.query('SELECT net_bank::int AS net FROM order_settlement_totals')).rows).toEqual([{ net: 240 }]);
  });

  it('a refresh writes only the seller that changed', async () => {
    expect(await refreshOrderSettlementTotals(db.scoped)).toEqual({ rowsRefreshed: 3, rowsChanged: 0 });
    await db.client.query("UPDATE unified_settlements SET bank_settlement = 75 WHERE marketplace = 'myntra'");
    expect(await refreshOrderSettlementTotals(db.scoped)).toEqual({ rowsRefreshed: 3, rowsChanged: 1 });
    expect(await totals()).toEqual([['SAME', 'flipkart', 80], ['SAME', 'myntra_vb', 75], ['SHOPSY', 'flipkart', 50]]);
  });

  it('the pre-release check counts shared ids and the orders that only had another seller\'s payment', async () => {
    expect((await db.client.query(SETTLEMENT_SCOPE_CHECK_SQL)).rows).toEqual([{
      ids_paid_by_several_sellers: 1, ids_ordered_from_several_sellers: 1, orders_with_a_payment_today: 5, orders_losing_their_payment: 2, // Myntra EJ and Zepto
    }]);
  });

  it('gives every order its own seller\'s payment, in Sales, Outstanding Payments and the monthly export', async () => {
    const summary = async query => (await fetch(`${base}/summary${query}`)).json();
    const all = await summary('');
    expect([+all.totalOrders, +all.bankReceived, +all.unsettledCount]).toEqual([5, 205, 2]);
    const ej = await summary('?marketplace=myntra_ej');
    expect([+ej.bankReceived, +ej.unsettledCount]).toEqual([0, 1]);

    const { kpis } = await computeOutstandingMatrix(db.scoped, {});
    expect([kpis.total_orders, kpis.payment_received, kpis.total_outstanding]).toEqual([500, 205, 200]);

    const { text, values } = buildMonthlyDetailedSql(parseMonthlyDetailedQuery({ month: '2026-06' }));
    const { rows } = await db.client.query(text, values);
    expect(rows).toHaveLength(5);
    expect(rows.map(row => Number(row.bank_settlement || 0)).sort((a, b) => a - b)).toEqual([0, 0, 50, 75, 80]);
  });
});
