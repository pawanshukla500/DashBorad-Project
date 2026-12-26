// Order Linkup and settlement deductions on real PostgreSQL: one row per order whatever its returns and settlements,
// a count that uses the same filters, and Flipkart deductions that treat a reversal as a credit.
// Runs only against the loopback ratecard_fixture database, in an isolated schema that is dropped afterwards. Synthetic data.
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { insertRow, openMeeshoScratch } from './helpers/meeshoPgSeed.js';

const url = process.env.RATECARD_TEST_DATABASE_URL;
const mocks = vi.hoisted(() => ({ pool: null }));
vi.mock('../db/index.js', async (importOriginal) => ({ ...(await importOriginal()), isDbConfigured: async () => true, getPool: () => mocks.pool }));
vi.mock('../services/reportCache.js', async (importOriginal) => ({ ...(await importOriginal()), reportCacheMiddleware: () => (_req, _res, next) => next() }));

const FEES = ['marketplace_fee', 'commission', 'fixed_fee', 'collection_fee', 'pick_pack_fee', 'shipping_fee', 'reverse_shipping', 'no_cost_emi_fee',
  'installation_fee', 'tech_visit_fee', 'uninstallation_fee', 'customer_addon_recovery', 'franchise_fee', 'shopsy_marketing_fee', 'cancellation_fee',
  'tcs', 'tds', 'gst_on_mp_fees', 'mp_other_fee'];

describe.skipIf(!url)('Order Linkup (PostgreSQL)', () => {
  let db; let server; let base;
  const get = async path => { const res = await fetch(`${base}${path}`); return { status: res.status, body: await res.json() }; };
  const order = (order_item_id, marketplace, order_date, extra = {}) => insertRow(db.client, 'orders', {
    order_id: `O-${order_item_id}`, order_item_id, marketplace, order_date, final_invoice_amount: 500, ...extra,
  });
  const settle = (order_item_id, marketplace, neft_id, bank_settlement, extra = {}) => insertRow(db.client, 'unified_settlements', {
    order_item_id, marketplace, neft_id, bank_settlement, sale_amount: 500, refund: 0, payment_date: '2026-08-20', seller_account: 'default', ...extra,
  });

  beforeAll(async () => {
    db = await openMeeshoScratch(url, 'linkup');
    await db.client.query(`CREATE TABLE unified_settlements (order_item_id TEXT, marketplace TEXT, seller_account TEXT, neft_id TEXT, payment_date DATE,
      bank_settlement NUMERIC(14,2), sale_amount NUMERIC(14,2), total_offer_amount NUMERIC(14,2), refund NUMERIC(14,2), ${FEES.map(c => `${c} NUMERIC(14,2)`).join(', ')})`);
    await db.client.query('CREATE VIEW order_returns AS SELECT * FROM returns');
    await db.client.query('CREATE TABLE vb_sku_master (vb_export_sku TEXT, category TEXT)');
    for (const table of ['fk_spf_claims', 'fk_storage_recall', 'fk_ads', 'fk_google_ads']) await db.client.query(`CREATE TABLE ${table} (settlement_value NUMERIC(14,2))`);
    await db.client.query('CREATE TABLE order_settlement_totals_by_seller (order_item_id TEXT, order_scope TEXT)');
    mocks.pool = db.scoped;

    // The same item id in both Myntra accounts and in Flipkart: three orders, two returns, three settlements each on VB.
    await order('SAME', 'myntra', '2026-08-10', { seller_account: 'myntra_vb' });
    await order('SAME', 'myntra', '2026-08-09', { seller_account: 'myntra_ej' });
    await order('SAME', 'flipkart', '2026-08-08');
    for (const [marketplace, seller_account, return_status] of [['myntra', 'myntra_vb', 'VB return'], ['flipkart', 'default', 'FK return']]) {
      await insertRow(db.client, 'returns', { order_item_id: 'SAME', marketplace, seller_account, return_status, return_requested_date: '2026-08-15' });
    }
    for (const n of [1, 2, 3]) await settle('SAME', 'myntra', `VB-${n}`, 100, { seller_account: 'myntra_vb' });
    await settle('SAME', 'myntra', 'EJ-1', 40, { seller_account: 'myntra_ej' });
    // A Shopsy order settles as Flipkart; a reversal comes back as a positive fee row.
    await order('SHOPSY', 'shopsy', '2026-08-07');
    await settle('SHOPSY', 'flipkart', 'FK-1', 380, { marketplace_fee: -100, commission: -100, gst_on_mp_fees: -18, tcs: -2 });
    await settle('SHOPSY', 'flipkart', 'FK-2', 118, { marketplace_fee: 100, commission: 100, gst_on_mp_fees: 18 });
    await settle('SHOPSY', 'flipkart', 'FK-3', -30, { marketplace_fee: -25, reverse_shipping: -25, gst_on_mp_fees: -5 });
    await order('UNPAID', 'flipkart', null);

    const app = express();
    app.use((await import('../routes/reconcile.js')).default);
    server = app.listen(0);
    await new Promise(resolve => server.once('listening', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => { await new Promise(resolve => (server ? server.close(resolve) : resolve())); if (db) await db.close(); });

  it('gives each order one row with its own return and settlements', async () => {
    const { body } = await get('/unified-linkup');
    expect(body.total).toBe(5);
    expect(body.data.map(r => [r.order_item_id, r.marketplace, r.seller_account, r.return_status, Number(r.settlement_count), Number(r.total_bank_settlement)])).toEqual([
      ['SAME', 'myntra', 'myntra_vb', 'VB return', 3, 300],
      ['SAME', 'myntra', 'myntra_ej', null, 1, 40],
      ['SAME', 'flipkart', 'default', 'FK return', 0, 0],
      ['SHOPSY', 'shopsy', 'default', null, 3, 468],
      ['UNPAID', 'flipkart', 'default', null, 0, 0],
    ]);
  });

  it('pages without repeating or skipping, and counts what it lists for every filter', async () => {
    const pages = await Promise.all([1, 2, 3].map(page => get(`/unified-linkup?page=${page}&pageSize=2`)));
    expect(pages.flatMap(p => p.body.data.map(r => r.id))).toHaveLength(5);
    expect(new Set(pages.flatMap(p => p.body.data.map(r => r.id))).size).toBe(5);
    for (const [query, count] of [['neftId=VB-2', 1], ['suspiciousOnly=1', 1], ['marketplace=myntra_ej', 1], ['marketplace=myntra', 2], ['neftId=none', 0]]) {
      const { status, body } = await get(`/unified-linkup?${query}`);
      expect([query, status, body.total, body.data.length]).toEqual([query, 200, count, count]);
    }
  });

  it('does not let another account\'s return explain a negative settlement', async () => {
    await settle('SAME', 'myntra', 'EJ-2', -75, { seller_account: 'myntra_ej' }); // only the VB and Flipkart orders were returned
    const { body } = await get('/unified-linkup?suspiciousOnly=1');
    expect(body.data.map(r => [r.order_item_id, r.seller_account])).toEqual([['SAME', 'myntra_ej'], ['SHOPSY', 'default']]);
    await db.client.query("DELETE FROM unified_settlements WHERE neft_id = 'EJ-2'");
  });

  it('nets a Flipkart fee reversal instead of charging it twice', async () => {
    const { body: summary } = await get('/summary?marketplace=flipkart');
    expect(Number(summary.total_deductions)).toBe(32); // 120 charged − 118 reversed + 30 return shipping
  });
});
