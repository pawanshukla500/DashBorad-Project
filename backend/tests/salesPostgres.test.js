// Sales Analysis on real PostgreSQL: every order item has one outcome, and the newest period is compared with the same days of the
// one before it. Loopback ratecard_fixture only, isolated schema, synthetic data.
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { insertRow, openMeeshoScratch } from './helpers/meeshoPgSeed.js';
import { meeshoSettlementUnifiedSelect } from '../services/meeshoSettlementReportingRollups.js';

const url = process.env.RATECARD_TEST_DATABASE_URL;
const mocks = vi.hoisted(() => ({ pool: null }));
vi.mock('../db/index.js', async importOriginal => ({ ...(await importOriginal()), isDbConfigured: async () => true, getPool: () => mocks.pool }));

const FEES = ['commission', 'fixed_fee', 'collection_fee', 'pick_pack_fee', 'shipping_fee', 'reverse_shipping', 'franchise_fee', 'tcs', 'tds', 'gst_on_mp_fees', 'other_fee'];

describe.skipIf(!url)('Sales Analysis (PostgreSQL)', () => {
  let db; let server; let base; let n = 0;
  const orders = async (count, { ret, paid, ...extra } = {}) => {
    for (let i = 0; i < count; i += 1) {
      const id = `S-${n += 1}`;
      await insertRow(db.client, 'orders', { order_item_id: id, marketplace: 'flipkart', order_date: '2026-05-10', final_invoice_amount: 100, ...extra });
      if (ret) await insertRow(db.client, 'returns', { order_item_id: id, marketplace: extra.marketplace || 'flipkart', return_type: 'Customer Return', ...ret });
      if (paid) await insertRow(db.client, 'order_settlement_totals_by_seller', { order_item_id: id, order_scope: extra.marketplace || 'flipkart', net_bank: 80 });
    }
  };
  const get = async path => { const res = await fetch(`${base}${path}`); const body = await res.json(); expect(res.status, body.error).toBe(200); return body; };
  const comparison = async query => (await get(`/sales-trend?${query}`)).at(-1).comparison;

  beforeAll(async () => {
    db = await openMeeshoScratch(url, 'sales');
    await db.client.query(`
      ALTER TABLE returns ADD COLUMN final_condition TEXT, ADD COLUMN primary_pv_output TEXT;
      ALTER TABLE orders ${FEES.slice(0, 5).map(fee => `ADD COLUMN IF NOT EXISTS ${fee} NUMERIC DEFAULT 2`).join(', ')};
      CREATE VIEW order_returns AS SELECT DISTINCT ON (marketplace, seller_account, order_item_id) * FROM returns;
      CREATE TABLE order_settlement_totals_by_seller (order_item_id TEXT, order_scope TEXT, net_bank NUMERIC, refund_amount NUMERIC, ${FEES.map(fee => `${fee} NUMERIC`).join(', ')});
      -- Read by the cash half of Statements, which these tests leave empty.
      CREATE VIEW unified_settlements AS ${meeshoSettlementUnifiedSelect()};
      ${['fk_ads', 'fk_google_ads', 'fk_storage_recall', 'fk_spf_claims'].map(table => `CREATE TABLE ${table} (payment_date DATE, settlement_value NUMERIC);`).join(' ')}
      CREATE TABLE mp_invoices (marketplace TEXT, seller_account TEXT, payment_date DATE, amount_received NUMERIC, order_type TEXT, order_release_id TEXT, order_line_id TEXT)`);
    mocks.pool = db.scoped;
    const app = express();
    app.use((await import('../routes/data.js')).default);
    server = app.listen(0, '127.0.0.1');
    await new Promise(done => { server.once('listening', done); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => { await new Promise(done => (server ? server.close(done) : done())); if (db) await db.close(); });

  it('100 orders, 30 returned, 70 kept: 65 paid and 5 awaiting payment', async () => {
    await orders(65, { paid: true });
    await orders(5);
    await orders(18, { ret: {}, paid: true });
    await orders(12, { ret: { return_type: 'Courier Return' } });

    const summary = await get('/summary?marketplace=flipkart');
    expect(summary.outcomes).toEqual({
      cancelled: { orders: 0, amount: 0 }, courier: { orders: 12, amount: 1200 }, customer: { orders: 18, amount: 1800 },
      other_return: { orders: 0, amount: 0 }, not_delivered: { orders: 0, amount: 0 }, kept: { orders: 70, amount: 7000 },
    });
    expect([+summary.totalOrders, +summary.returnCount, summary.unsettledCount, summary.unsettledAmount]).toEqual([100, 30, 5, 500]);
    expect(Object.keys(summary).filter(key => key.startsWith('outcome_'))).toEqual([]);
  });

  it('puts cancellations, parcels on the way and unrecorded returns in their own row, and the rows add up', async () => {
    const myntra = { marketplace: 'myntra', seller_account: 'myntra_vb' };
    await orders(2, { ...myntra, orders_status: 'Cancelled' });
    await orders(1, { ...myntra, orders_status: 'Cancelled', ret: { return_type: 'Courier Return', return_reason: 'Cancel Before Dispached' } });
    await orders(3, { ...myntra, orders_status: 'SH' });
    await orders(1, { ...myntra, orders_status: 'Return Initiated' });
    await orders(1, { ...myntra, orders_status: 'C', return_type: 'Customer Return' });
    await orders(1, { ...myntra, ret: { return_type: 'Exchange' } });
    await orders(4, { ...myntra, orders_status: 'C' });

    const summary = await get('/summary?marketplace=myntra_vb');
    expect(Object.fromEntries(Object.entries(summary.outcomes).map(([key, value]) => [key, value.orders])))
      .toEqual({ cancelled: 3, courier: 0, customer: 0, other_return: 3, not_delivered: 3, kept: 4 });
    expect(+summary.totalOrders).toBe(13);
    expect(summary.unsettledCount).toBe(4);
  });

  it('carries forward on Statements only the sales Sales Analysis shows as awaiting payment', async () => {
    const statement = async mp => (await get(`/settlement/sale-statement?marketplace=${mp}`)).saleData
      .map(({ monthKey, orderCount, settledCount, pendingCount, pendingInvoice, pendingExpectedNet }) => ({ monthKey, orderCount, settledCount, pendingCount, pendingInvoice, pendingExpectedNet }));
    // From the two tests above: 12 courier returns without a payment, and 9 cancelled, returned or in-transit Myntra items, are not awaited.
    expect(await statement('flipkart')).toEqual([{ monthKey: '2026-05', orderCount: 100, settledCount: 83, pendingCount: 5, pendingInvoice: 500, pendingExpectedNet: 450 }]);
    expect(await statement('myntra_vb')).toEqual([{ monthKey: '2026-05', orderCount: 13, settledCount: 0, pendingCount: 4, pendingInvoice: 400, pendingExpectedNet: 360 }]);
  });

  it('compares a running month with the same days of the month before, also when the filter starts later', async () => {
    const ajio = { marketplace: 'ajio' };
    await orders(4, { ...ajio, order_date: '2026-10-05' });
    await orders(3, { ...ajio, order_date: '2026-10-28' });
    await orders(2, { ...ajio, order_date: '2026-11-03' });
    await orders(1, { ...ajio, order_date: '2026-11-10' });
    const same = { from: '2026-11-01', to: '2026-11-10', previousFrom: '2026-10-01', previousTo: '2026-10-10', previousRevenue: '400.00' };
    expect(await comparison('marketplace=ajio')).toEqual(same);
    expect(await comparison('marketplace=ajio&startDate=2026-11-01&endDate=2026-11-30')).toEqual(same);
    expect(await comparison('marketplace=ajio&startDate=2026-11-05')).toEqual({ ...same, from: '2026-11-05', previousFrom: '2026-10-05' });
    // Tuesday 10 November: its week began on Monday the 9th.
    expect(await comparison('marketplace=ajio&groupBy=week')).toEqual({ from: '2026-11-09', to: '2026-11-10', previousFrom: '2026-11-02', previousTo: '2026-11-03', previousRevenue: '200.00' });
  });

  it('compares a finished month with the whole month before', async () => {
    await orders(1, { marketplace: 'zepto', order_date: '2026-01-31' });
    await orders(1, { marketplace: 'zepto', order_date: '2026-02-28' });
    expect(await comparison('marketplace=zepto')).toMatchObject({ to: '2026-02-28', previousFrom: '2026-01-01', previousTo: '2026-01-31', previousRevenue: '100.00' });
  });
});
