// One item id used by several sellers: every order keeps its own return, in the reports and in the Myntra status write.
// The source guard always runs; the rest needs the loopback ratecard_fixture database (isolated schema, synthetic data).
import { readdirSync, readFileSync } from 'node:fs';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { insertRow, openMeeshoScratch } from './helpers/meeshoPgSeed.js';
import { orderScopeSql, orderTotalsSql, sameOrderSql } from '../services/orderScopeSql.js';

const url = process.env.RATECARD_TEST_DATABASE_URL;
const mocks = vi.hoisted(() => ({ pool: null }));
vi.mock('../db/index.js', async importOriginal => ({ ...(await importOriginal()), isDbConfigured: async () => true, getPool: () => mocks.pool }));

const FEES = ['commission', 'fixed_fee', 'collection_fee', 'pick_pack_fee', 'shipping_fee', 'reverse_shipping', 'franchise_fee', 'tcs', 'tds', 'gst_on_mp_fees', 'other_fee'];

// What the pattern finds in the backend sources, as "file: text".
const inSources = pattern => ['db', 'routes', 'services'].flatMap(dir => {
  const base = new URL(`../${dir}/`, import.meta.url);
  return readdirSync(base, { recursive: true }).filter(name => name.endsWith('.js')).flatMap(name =>
    (readFileSync(new URL(name.replaceAll('\\', '/'), base), 'utf8').match(pattern) || []).map(found => `${name}: ${found}`));
});

it('no report joins returns or settlement totals to orders on the item id alone', () => {
  expect(inSources(/JOIN\s+(order_returns|returns|sett|order_settlement_totals_by_seller|\$\{ORDER_SETTLEMENT_TOTALS_TABLE\})\s+\w+\s+ON\s+\w+\.order_item_id\s*=\s*\w+\.order_item_id(?!\s+AND\s+\w+\.marketplace\b)/g)).toEqual([]);
  // The joins above go through these helpers, so the helpers must compare the seller.
  for (const join of [sameOrderSql('s'), orderTotalsSql('s')]) expect(join).toContain(`= ${orderScopeSql('o')}`);
});

it('nothing reads the former totals table, which no import refreshes any more', () => {
  expect(inSources(/(FROM|JOIN|INTO|UPDATE)\s+order_settlement_totals\b/g)).toEqual([]);
});

describe.skipIf(!url)('one item id, several sellers (PostgreSQL)', () => {
  let db; let server; let base;
  const get = async path => { const res = await fetch(`${base}${path}`); const body = await res.json(); expect(res.status, body.error).toBe(200); return body; };
  const SELLERS = [['flipkart', 'default'], ['myntra', 'myntra_vb'], ['myntra', 'myntra_ej'], ['meesho', 'shop_a'], ['meesho', 'shop_b'], ['ajio', 'default']];
  const order = (order_item_id, marketplace, seller_account) => insertRow(db.client, 'orders', {
    order_item_id, order_id: `${marketplace}/${seller_account}/${order_item_id}`, marketplace, seller_account, order_date: '2026-06-01', final_invoice_amount: 100, orders_status: 'Delivered',
  });
  const giveBack = (order_item_id, marketplace, seller_account) => insertRow(db.client, 'returns', {
    order_item_id, marketplace, seller_account, return_type: 'Customer Return', return_requested_date: '2026-06-05',
  });

  beforeAll(async () => {
    db = await openMeeshoScratch(url, 'scope');
    await db.client.query(`
      ALTER TABLE returns ADD COLUMN IF NOT EXISTS final_condition TEXT, ADD COLUMN IF NOT EXISTS primary_pv_output TEXT;
      CREATE VIEW order_returns AS SELECT * FROM returns;
      CREATE TABLE order_settlement_totals_by_seller (order_item_id TEXT, order_scope TEXT, net_bank NUMERIC, refund_amount NUMERIC, ${FEES.map(fee => `${fee} NUMERIC`).join(', ')})`);
    mocks.pool = db.scoped;
    for (const seller of SELLERS) await order('SAME', ...seller);
    await order('SHOPSY', 'shopsy', 'default');
    await order('LEGACY', 'myntra', 'default');
    // Two of the six sellers got theirs back. Flipkart returns Shopsy orders as its own; an old Myntra order belongs to VB.
    await giveBack('SAME', 'myntra', 'myntra_ej');
    await giveBack('SAME', 'meesho', 'shop_b');
    await giveBack('SHOPSY', 'flipkart', 'default');
    await giveBack('LEGACY', 'myntra', 'default'); // so does a return stored before the account column

    const app = express();
    app.use((await import('../routes/data.js')).default);
    app.use('/returns', (await import('../routes/returnTracking.js')).default);
    server = app.listen(0, '127.0.0.1');
    await new Promise(done => { server.once('listening', done); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => { await new Promise(done => (server ? server.close(done) : done())); if (db) await db.close(); });

  it('counts each order once, returned only by its own return', async () => {
    const summary = await get('/summary');
    expect([+summary.totalOrders, +summary.totalRevenue, +summary.returnCount, +summary.unsettledCount]).toEqual([8, 800, 4, 4]);
    const vb = await get('/summary?marketplace=myntra_vb');
    expect([+vb.returnCount, +vb.unsettledCount]).toEqual([0, 1]);
    const ej = await get('/summary?marketplace=myntra_ej');
    expect([+ej.returnCount, +ej.unsettledCount]).toEqual([1, 0]);
  });

  it('lists each return with its own order', async () => {
    const { RETURN_ORDER_JOIN } = await import('../routes/data.js');
    const { rows } = await db.client.query(`SELECT o.order_id FROM order_returns ret ${RETURN_ORDER_JOIN}`);
    expect(rows.map(row => row.order_id).sort()).toEqual(['meesho/shop_b/SAME', 'myntra/default/LEGACY', 'myntra/myntra_ej/SAME', 'shopsy/default/SHOPSY']);
  });

  it('the tracking list shows every return it counts, one without an order included', async () => {
    await db.client.query(`
      CREATE TABLE return_tracking (order_item_id TEXT, marketplace TEXT, physical_condition TEXT, spf_status TEXT);
      CREATE TABLE fk_spf_claims (order_item_id TEXT, claim_id TEXT, status TEXT, settlement_value NUMERIC)`);
    await giveBack('NO_ORDER', 'flipkart', 'default');
    const { data, total } = await get('/returns/tracking?marketplace=flipkart');
    expect(data.map(row => [row.order_item_id, row.order_id])).toEqual([['SHOPSY', 'shopsy/default/SHOPSY'], ['NO_ORDER', null]]);
    expect(total).toBe(2);
  });

  it('a Myntra returns upload changes the orders of its own account only, older VB returns included', async () => {
    const { applyReturnStatuses } = await import('../routes/myntraUpload.js');
    const returned = async () => (await db.client.query(`SELECT order_id FROM orders WHERE orders_status = 'Return Orders' ORDER BY order_id`)).rows.map(row => row.order_id);
    await applyReturnStatuses(db.client, 'myntra_ej');
    expect(await returned()).toEqual(['myntra/myntra_ej/SAME']);
    await applyReturnStatuses(db.client, 'myntra_vb');
    expect(await returned()).toEqual(['myntra/default/LEGACY', 'myntra/myntra_ej/SAME']);
  });
});
