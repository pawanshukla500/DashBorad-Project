// GET /api/orders and /api/returns on real PostgreSQL: the page is picked before the joins, so paging, the
// category filter and the one-row-per-order rule are checked against the SQL the routes really send.
// Runs only against the loopback ratecard_fixture database (RATECARD_TEST_DATABASE_URL), in an isolated schema that is
// dropped afterwards. All ids and amounts are synthetic.
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { insertRow, openMeeshoScratch } from './helpers/meeshoPgSeed.js';

const mocks = vi.hoisted(() => ({ pool: null }));
vi.mock('../db/index.js', async (importOriginal) => ({
  ...(await importOriginal()),
  isDbConfigured: async () => true,
  getPool: () => mocks.pool,
}));

const { default: dataRouter } = await import('../routes/data.js');
const url = process.env.RATECARD_TEST_DATABASE_URL;
const FEES = ['net_bank', 'commission', 'fixed_fee', 'collection_fee', 'pick_pack_fee', 'shipping_fee', 'reverse_shipping', 'franchise_fee'];
const SETUP = [
  `ALTER TABLE orders ADD fsn TEXT, ADD brand TEXT, ADD brand_name TEXT, ADD shipping_zone TEXT, ADD order_type TEXT,
     ADD total_share_amount NUMERIC, ADD my_share NUMERIC, ADD commission NUMERIC, ADD fixed_fee NUMERIC, ADD collection_fee NUMERIC,
     ADD pick_pack_fee NUMERIC, ADD shipping_fee NUMERIC, ADD reverse_shipping NUMERIC, ADD franchise NUMERIC`,
  `ALTER TABLE returns ADD return_approval_date DATE, ADD return_expectation TEXT, ADD return_completion_type TEXT, ADD final_condition TEXT`,
  'ALTER TABLE sku_master ADD cogs NUMERIC, ADD weight_slab TEXT',
  'CREATE TABLE vb_sku_master (vb_export_sku TEXT PRIMARY KEY, category TEXT, cogs NUMERIC, weight_slab TEXT)',
  'CREATE TABLE catalog_cogs (catalog_id TEXT, marketplace TEXT, cogs NUMERIC)',
  `CREATE TABLE order_settlement_totals_by_seller (order_item_id TEXT, order_scope TEXT, payment_date DATE, settled_sale_amount NUMERIC,
     settled_quantity INT, ${FEES.map(column => `${column} NUMERIC`).join(', ')})`,
  'CREATE VIEW order_returns AS SELECT * FROM returns',
  `CREATE TABLE unified_settlements (payment_date DATE, marketplace TEXT, seller_account TEXT, order_item_id TEXT,
     bank_settlement NUMERIC, sale_amount NUMERIC, total_offer_amount NUMERIC, my_share NUMERIC, tcs NUMERIC, tds NUMERIC,
     gst_on_mp_fees NUMERIC, ${FEES.slice(1).map(column => `${column} NUMERIC`).join(', ')})`,
  'CREATE TABLE fk_spf_claims (payment_date DATE, settlement_value NUMERIC)',
  'CREATE TABLE fk_storage_recall (payment_date DATE, service_name TEXT, settlement_value NUMERIC)',
  'CREATE TABLE fk_ads (payment_date DATE, settlement_value NUMERIC)',
  'CREATE TABLE fk_google_ads (payment_date DATE, settlement_value NUMERIC)',
];

describe.skipIf(!url)('Order and return lists (PostgreSQL)', () => {
  let db;
  let server;
  let base;
  const get = async path => (await fetch(`${base}/api${path}`)).json();
  const ids = body => body.data.map(row => row.orderItemId);

  beforeAll(async () => {
    db = await openMeeshoScratch(url, 'listpaging');
    mocks.pool = db.scoped;
    for (const statement of SETUP) await db.client.query(statement);
    await insertRow(db.client, 'vb_sku_master', { vb_export_sku: 'VB-1', category: 'kurta' });
    await insertRow(db.client, 'sku_master', { master_sku: 'VB-1', marketplace: 'flipkart', listing_sku: 'SKU-K' });
    for (let i = 1; i <= 5; i += 1) {
      await insertRow(db.client, 'orders', {
        order_id: `O${i}`, order_item_id: `I${i}`, marketplace: 'flipkart', order_date: `2026-08-0${i}`,
        sku: i % 2 ? 'SKU-K' : 'SKU-X', category: i % 2 ? 'Women Kurtas' : 'saree', final_invoice_amount: 100 * i, qty: 1,
      });
    }
    // Two marketplaces can hold a return for the same item id; the order must still be listed once.
    for (const [marketplace, status] of [['flipkart', 'Completed'], ['myntra', 'Open']]) {
      await insertRow(db.client, 'returns', {
        order_item_id: 'I5', marketplace, return_status: status, return_type: 'Customer Return',
        return_requested_date: marketplace === 'flipkart' ? '2026-08-20' : '2026-08-10',
      });
    }
    // A return with no order at all.
    await insertRow(db.client, 'returns', { order_item_id: 'LPN-9', marketplace: 'amazon', return_requested_date: '2026-08-25' });

    const app = express();
    app.use('/api', dataRouter);
    await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    server?.close();
    if (db) await db.close();
  });

  it('pages newest first with one row per order and the full total', async () => {
    const first = await get('/orders?pageSize=2&includeRc=false');
    expect(first.total).toBe(5);
    expect(ids(first)).toEqual(['I5', 'I4']);
    expect(first.data[0].returnStatus).toBe('Completed');
    expect(ids(await get('/orders?pageSize=2&page=3&includeRc=false'))).toEqual(['I1']);
  });

  it('filters by master category, not the marketplace one', async () => {
    const page = await get('/orders?category=kurta&includeRc=false');
    expect(page.total).toBe(3);
    expect(ids(page)).toEqual(['I5', 'I3', 'I1']);
    expect((await get('/orders?category=nothing&includeRc=false')).total).toBe(0);
  });

  it('counts an order once in the monthly statement however many payments it has', async () => {
    // I1 is paid twice and clawed back once in August; I2 once.
    for (const [id, day, bank, sale, commission] of [['I1', 3, 80, 100, -10], ['I1', 9, 5, 0, -1], ['I1', 20, -50, -60, 4], ['I2', 4, 150, 200, -20]]) {
      await insertRow(db.client, 'unified_settlements', {
        payment_date: `2026-08-${String(day).padStart(2, '0')}`, marketplace: 'flipkart', order_item_id: id,
        bank_settlement: bank, sale_amount: sale, commission,
      });
    }
    const { months, data } = await get('/settlement/monthly-statement?marketplace=flipkart');
    expect(months).toEqual(['2026-08']);
    const net = name => data.find(row => row.description === name).net;
    expect([net('Sale Amount'), net('Returns Reversal'), net('Commission'), net('NET SETTLED')]).toEqual([300, -60, -27, 185]);
    expect(data[0].period).toBe('2026-08-03 — 2026-08-20');
  });

  it('takes a fee reversal off the monthly statement instead of charging it again', async () => {
    for (const [id, commission] of [['AZ-SALE', 40], ['AZ-SALE', -15]]) {
      await insertRow(db.client, 'unified_settlements', {
        payment_date: '2026-07-05', marketplace: 'amazon', order_item_id: id, bank_settlement: commission < 0 ? -5 : 10, commission,
      });
    }
    const { data } = await get('/settlement/monthly-statement?marketplace=amazon');
    expect(data.find(row => row.description === 'Commission').net).toBe(-25);
  });

  it('lists every return, counts it, and keeps unmatched ones under Uncategorized', async () => {
    expect((await get('/returns')).total).toBe(3);
    const kurta = await get('/returns?category=kurta');
    // The Myntra return for I5 is another seller's: it does not take the Flipkart order's category.
    expect([kurta.total, kurta.data.length]).toEqual([1, 1]);
    const unmatched = await get('/returns?category=Uncategorized');
    expect([unmatched.total, ids(unmatched)]).toEqual([2, ['LPN-9', 'I5']]);
  });

  it('counts matched orders and unmatched returns the same with and without a filter', async () => {
    // One Amazon order line stored twice, two returns for it, and a synthetic return that must not match by id.
    for (const id of ['AZ-1', 'AZ-2']) {
      await insertRow(db.client, 'orders', { order_id: '403-1', order_item_id: id, sku: 'SKU-A', marketplace: 'amazon', order_date: '2026-08-02', qty: 1 });
    }
    for (const id of ['LPN-1', 'LPN-2']) {
      await insertRow(db.client, 'returns', { order_item_id: id, order_id: '403-1', sku: 'SKU-A', marketplace: 'amazon', return_requested_date: '2026-08-12' });
    }
    await insertRow(db.client, 'returns', { order_item_id: 'RET_I1', marketplace: 'flipkart', return_requested_date: '2026-08-12' });
    const counts = ({ total, orders, unmatched }) => ({ total, orders, unmatched });
    const all = counts(await get('/returns'));
    expect(all).toEqual({ total: 6, orders: 2, unmatched: 3 });
    expect(counts(await get('/returns?startDate=2000-01-01&endDate=2100-01-01'))).toEqual(all);
  });

});
