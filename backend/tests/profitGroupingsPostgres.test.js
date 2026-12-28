// Profit & Loss on real PostgreSQL: one query returns every grouping, so each must add up to the same money as the summary.
// Loopback ratecard_fixture only, isolated schema, synthetic data.
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { insertRow, openMeeshoScratch } from './helpers/meeshoPgSeed.js';

const url = process.env.RATECARD_TEST_DATABASE_URL;
const mocks = vi.hoisted(() => ({ pool: null }));
vi.mock('../db/index.js', async importOriginal => ({ ...(await importOriginal()), isDbConfigured: async () => true, getPool: () => mocks.pool }));

const FEES = ['commission', 'fixed_fee', 'collection_fee', 'pick_pack_fee', 'shipping_fee', 'reverse_shipping', 'franchise_fee', 'tcs', 'tds', 'gst_on_mp_fees', 'other_fee'];

describe.skipIf(!url)('Profit & Loss groupings (PostgreSQL)', () => {
  let db; let server; let base;
  const get = async path => { const res = await fetch(`${base}${path}`); const body = await res.json(); expect(res.status, body.error).toBe(200); return body; };
  const MONEY = ['revenue', 'bankReceived', 'refunds', 'netBank', 'fkTotalFees'];
  const total = (rows, key) => Math.round(rows.reduce((sum, row) => sum + Number(row[key]), 0) * 100) / 100;

  beforeAll(async () => {
    db = await openMeeshoScratch(url, 'pnl');
    await db.client.query(`
      ALTER TABLE orders ADD COLUMN fsn TEXT, ADD COLUMN shipping_zone TEXT;
      ALTER TABLE sku_master ADD COLUMN cogs NUMERIC, ADD COLUMN weight_slab TEXT;
      CREATE TABLE vb_sku_master (vb_export_sku TEXT PRIMARY KEY, category TEXT, cogs NUMERIC, weight_slab TEXT);
      CREATE TABLE catalog_cogs (catalog_id TEXT, marketplace TEXT, cogs NUMERIC);
      CREATE VIEW order_returns AS SELECT DISTINCT ON (marketplace, seller_account, order_item_id) * FROM returns;
      CREATE TABLE order_settlement_totals_by_seller (order_item_id TEXT, order_scope TEXT, net_bank NUMERIC, refund_amount NUMERIC, ${FEES.map(fee => `${fee} NUMERIC`).join(', ')});
      CREATE TABLE charges_config (id SERIAL, key TEXT, label TEXT, source TEXT, enabled BOOLEAN, custom_type TEXT, custom_value NUMERIC, sort_order INT)`);
    // Two listings of one VB SKU, one order without a SKU; a Myntra refund comes off Net Bank, a Flipkart one is already netted.
    // Both Myntra accounts sold an item with id C: each order keeps its own payment and return.
    const orders = [
      ['A', 'flipkart', 'default', 'L1', '2026-05-01', 'local', 100.10, 80.05, 10, 5.5],
      ['B', 'flipkart', 'default', 'L2', '2026-05-02', 'zonal', 200.20, 150.15, 0, 7.25],
      ['C', 'myntra', 'myntra_vb', 'L1', '2026-06-03', null, 300.30, 250.25, 40, 9],
      ['C', 'myntra', 'myntra_ej', null, '2026-06-04', 'local', 400.40, 300.35, 0, 0],
    ];
    for (const [id, marketplace, account, sku, date, zone, invoice, bank, refund, commission] of orders) {
      await insertRow(db.client, 'orders', { order_item_id: id, marketplace, seller_account: account, sku, order_date: date, shipping_zone: zone, final_invoice_amount: invoice, category: 'Kurtas' });
      await insertRow(db.client, 'order_settlement_totals_by_seller', { order_item_id: id, order_scope: marketplace === 'myntra' ? account : marketplace, net_bank: bank, refund_amount: refund, commission });
    }
    await insertRow(db.client, 'returns', { order_item_id: 'C', marketplace: 'myntra', seller_account: 'myntra_vb' });
    await insertRow(db.client, 'sku_master', { master_sku: 'VB-1', listing_sku: 'L1', marketplace: 'all', cogs: 30 });
    await insertRow(db.client, 'sku_master', { master_sku: 'VB-1', listing_sku: 'L2', marketplace: 'all', cogs: 30 });
    mocks.pool = db.scoped;
    const app = express();
    app.use((await import('../routes/data.js')).default);
    server = app.listen(0, '127.0.0.1');
    await new Promise(done => { server.once('listening', done); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => { await new Promise(done => (server ? server.close(done) : done())); if (db) await db.close(); });

  it('adds every grouping up to the summary', async () => {
    const report = await get('/profit-analysis');
    expect(report.summary).toMatchObject({
      totalOrders: 4, grossRevenue: 1001, bankReceived: 780.8, totalRefunds: 50, netBank: 740.8, totalCogs: 90, fkTotalFees: 21.75,
      grossProfit: 650.8, returnCount: 1,
    });
    const summary = { ...report.summary, revenue: report.summary.grossRevenue, refunds: report.summary.totalRefunds };
    for (const grouping of ['trend', 'byCategory', 'bySkuTop', 'byVbSku', 'byAccount', 'byZone']) {
      expect(total(report[grouping], 'orders'), grouping).toBe(4);
      for (const key of MONEY) expect(total(report[grouping], key), `${grouping} ${key}`).toBe(summary[key]);
    }
    expect(report.trend.map(row => row.period)).toEqual(['2026-05', '2026-06']);
    expect(report.byVbSku.find(row => row.vbExportSku === 'VB-1')).toMatchObject({ units: 3, listingCount: 2, listingSkus: ['L1', 'L2'] });
    expect(report.byVbSku.find(row => row.vbExportSku == null)).toMatchObject({ orders: 1, listingSkus: [] });
  });

  it('a seller account narrows every grouping except the account breakdown', async () => {
    const report = await get('/profit-analysis?sellerAccount=myntra_vb');
    expect(report.summary).toMatchObject({ totalOrders: 1, netBank: 210.25, returnCount: 1 });
    expect(report.byZone).toHaveLength(1);
    expect(report.byVbSku).toEqual([expect.objectContaining({ vbExportSku: 'VB-1', listingSkus: ['L1'] })]);
    expect(report.byAccount.map(row => row.sellerAccount).sort()).toEqual(['default', 'myntra_ej', 'myntra_vb']);
  });

  it('answers zeros and empty groupings when no order matches', async () => {
    const report = await get('/profit-analysis?startDate=2030-01-01');
    expect(report.summary).toMatchObject({ totalOrders: 0, grossRevenue: 0, netBank: 0, fkTotalFees: 0, returnCount: 0 });
    for (const grouping of ['trend', 'byCategory', 'bySkuTop', 'byVbSku', 'byAccount', 'byZone']) expect(report[grouping]).toEqual([]);
  });
});
