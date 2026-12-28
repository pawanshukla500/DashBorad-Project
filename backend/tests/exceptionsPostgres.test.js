// Exception Inbox on real PostgreSQL: one issue per marketplace and seller account, by the same rules as the pages it opens,
// and a resolved issue that comes back when it gains a case. Loopback ratecard_fixture only, isolated schema, synthetic data.
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { insertRow, openMeeshoScratch } from './helpers/meeshoPgSeed.js';

const url = process.env.RATECARD_TEST_DATABASE_URL;
const mocks = vi.hoisted(() => ({ pool: null }));
vi.mock('../db/index.js', async importOriginal => ({ ...(await importOriginal()), isDbConfigured: async () => true, getPool: () => mocks.pool }));
vi.mock('../services/feeAudit.js', async importOriginal => ({ ...(await importOriginal()), loadRateCards: async () => new Map() }));

const daysAgo = n => new Date(Date.now() + 5.5 * 3_600_000 - n * 86_400_000).toISOString().slice(0, 10); // India date

describe.skipIf(!url)('Exception Inbox (PostgreSQL)', () => {
  let db; let server; let base; let n = 0;
  const order = (marketplace, days, extra = {}) => insertRow(db.client, 'orders', {
    order_item_id: `EX-${n += 1}`, marketplace, order_date: daysAgo(days), final_invoice_amount: 100, ...extra,
  });
  const giveBack = (marketplace, days, extra = {}) => insertRow(db.client, 'returns', {
    order_item_id: `RT-${n += 1}`, marketplace, return_requested_date: daysAgo(days), return_status: 'Started', return_type: 'Customer Return', ...extra,
  });
  const inbox = async (query = '') => (await fetch(`${base}/${query}`)).json();
  const keys = async (type, query = '') => (await inbox(query)).items.filter(item => item.type === type).map(item => item.key);
  const resolve = (key, daysBack) => db.client.query(
    `INSERT INTO exception_resolutions (exception_key, status, resolved_at) VALUES ($1, 'resolved', NOW() - $2::int * INTERVAL '1 day')`, [key, daysBack]);

  beforeAll(async () => {
    db = await openMeeshoScratch(url, 'exceptions');
    await db.client.query(`
      ALTER TABLE returns ADD COLUMN return_completion_date DATE;
      CREATE VIEW order_returns AS SELECT DISTINCT ON (marketplace, seller_account, order_item_id) * FROM returns;
      CREATE TABLE order_settlement_totals_by_seller (order_item_id TEXT, order_scope TEXT, net_bank NUMERIC(14,2));
      CREATE TABLE exception_resolutions (exception_key TEXT PRIMARY KEY, status TEXT, note TEXT, resolved_at TIMESTAMPTZ);
      CREATE TABLE upload_log (id SERIAL PRIMARY KEY, data_type TEXT, filename TEXT, marketplace TEXT, error_msg TEXT, status TEXT, uploaded_at TIMESTAMPTZ)`);
    mocks.pool = db.scoped;
    const app = express();
    app.use((await import('../routes/exceptions.js')).default);
    server = app.listen(0, '127.0.0.1');
    await new Promise(done => { server.once('listening', done); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => { await new Promise(done => (server ? server.close(done) : done())); if (db) await db.close(); });

  it('lists unpaid orders per account from 31 days, as Outstanding Payments does', async () => {
    await order('flipkart', 30);
    await order('flipkart', 31);
    await order('shopsy', 61);
    await order('myntra', 70, { seller_account: 'myntra_vb', orders_status: 'SH' }); // in transit: not payable
    await order('myntra', 40, { seller_account: 'myntra_ej', orders_status: 'C' });
    await order('amazon', 90, { order_item_id: 'PAID' });
    await insertRow(db.client, 'order_settlement_totals_by_seller', { order_item_id: 'PAID', order_scope: 'amazon', net_bank: 80 });

    const items = (await inbox()).items.filter(item => item.type === 'unsettled_orders');
    expect(items.map(item => [item.key, item.severity, item.count])).toEqual([
      ['unsettled:flipkart:default', 'critical', 2], ['unsettled:myntra:myntra_ej', 'warning', 1],
    ]);
    expect(items[0].title).toBe('1 order over 60 days old without a payment');
    expect(items[0].detail).toContain('1 order more (₹100) 31 to 60 days old.');
    expect(items[1].title).toBe('1 order 31 to 60 days old without a payment');
    expect(items[1].route).toBe('/outstanding-payments?channel=myntra&account=myntra_ej');
    expect(await keys('unsettled_orders', '?marketplace=myntra_vb')).toEqual([]);
    expect(await keys('unsettled_orders', '?marketplace=myntra_ej')).toEqual(['unsettled:myntra:myntra_ej']);
  });

  it('counts a return as open only while neither its file nor the warehouse has finished it', async () => {
    await giveBack('meesho', 20, { return_status: 'Delivered' });
    await giveBack('flipkart', 20, { is_received: true });
    await giveBack('flipkart', 20, { return_completion_date: daysAgo(2) });
    await giveBack('flipkart', 14);
    expect(await keys('unresolved_returns')).toEqual([]);
    await giveBack('flipkart', 15);
    await giveBack('flipkart', 40, { return_status: null });
    await giveBack('meesho', 40, { return_status: null, seller_account: 'second' });
    const items = (await inbox()).items.filter(item => item.type === 'unresolved_returns');
    expect(items.map(item => [item.key, +item.count])).toEqual([['returns:flipkart:default', 2], ['returns:meesho:second', 1]]);
    expect(items[0].detail).toContain('1 of them have no status in the marketplace file.');
  });

  it('opens a resolved issue again once a newer case joins it, and not before', async () => {
    // The newest unpaid Flipkart order passed 30 days today; the EJ order did so nine days ago.
    await resolve('unsettled:flipkart:default', 1);
    await resolve('unsettled:myntra:myntra_ej', 1);
    const body = await inbox();
    const [again, ...rest] = body.items.filter(item => item.type === 'unsettled_orders');
    expect(rest).toEqual([]);
    expect(again).toMatchObject({ key: 'unsettled:flipkart:default', resolution: { status: 'open', reopened: true } });
    expect(body.summary.unsettled_orders).toBe(1);
    expect(await keys('unsettled_orders', '?includeResolved=true')).toHaveLength(2);

    // An order without a date joins on the day it is uploaded.
    await order('zepto', 0, { order_date: null });
    await resolve('unsettled:zepto:default', 1);
    expect(await keys('unsettled_orders', '?marketplace=zepto')).toEqual(['unsettled:zepto:default']);
  });

  it('raises a rate gap only where these rate cards are the ones that are checked', async () => {
    for (const marketplace of ['flipkart', 'amazon', 'ajio']) await order(marketplace, 3, { category: 'Kurta' });
    expect(await keys('missing_rate_card')).toEqual(['rate:flipkart:default:Kurta']);
  });

  it('shows 25 unmapped SKUs at a time, counts them all, and brings up the next when one is resolved', async () => {
    for (let i = 0; i < 27; i += 1) await order('ajio', 1, { sku: `NEW-${i}` });
    const first = await inbox('?marketplace=ajio');
    expect([first.items.length, first.summary.unmapped_sku, first.hidden]).toEqual([25, 27, { unmapped_sku: 2 }]);
    await resolve(first.items[0].key, 0);
    const next = await inbox('?marketplace=ajio');
    expect([next.items.length, next.summary.unmapped_sku, next.hidden]).toEqual([25, 26, { unmapped_sku: 1 }]);
    // With resolved issues shown, the open ones still fill the list first.
    const all = await inbox('?marketplace=ajio&includeResolved=true');
    expect(all.items.every(item => item.resolution.status === 'open')).toBe(true);
    expect(all.hidden).toEqual({ unmapped_sku: 2 });
    // Critical issues lead the list, however many warnings there are.
    const severities = (await inbox()).items.map(item => item.severity);
    expect(severities.lastIndexOf('critical')).toBeLessThan(severities.indexOf('warning'));
  });

  it('keeps a failed upload open, and says when a later file of the same type was imported', async () => {
    const log = (data_type, status, daysBack) => db.client.query(
      `INSERT INTO upload_log (data_type, filename, marketplace, status, error_msg, uploaded_at) VALUES ($1, 'file.xlsx', 'myntra', $2, 'No valid rows were found.', NOW() - $3::int * INTERVAL '1 day')`,
      [data_type, status, daysBack]);
    await log('myntra_vb_orders', 'error', 5);
    await log('myntra_vb_orders', 'ok', 2);
    await log('myntra_ej_orders', 'error', 1);
    const items = (await inbox('?marketplace=myntra_vb')).items.filter(item => item.type === 'failed_upload');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ severity: 'warning', sellerAccount: 'myntra_vb' });
    expect(items[0].detail).toContain(`A later file of this type was imported on ${daysAgo(2)}`);
    expect((await inbox('?marketplace=myntra_ej')).items.find(item => item.type === 'failed_upload').severity).toBe('critical');
  });
});
