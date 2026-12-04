// Estimated 30-day impact of fee changes on real orders, on an isolated PostgreSQL schema.
// The database part runs only when RATECARD_TEST_DATABASE_URL points at the loopback ratecard_fixture
// database (CI imports this file from rateCardPostgresIntegration.test.js).
import { afterAll, beforeAll, describe, it, expect, vi } from 'vitest';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { estimateFeeImpact } from '../services/rateCardImpact.js';
import { RATE_TABLES, normalizeObservationRow } from '../services/rateCardObservationPlan.js';

const descriptor = table => RATE_TABLES.find(t => t.table === table);
// newRow as the planner builds it (normalized scraped row); oldRow as PostgreSQL returns the active row (NUMERIC as text).
const scraped = (table, row, vertical = 'kurta') => normalizeObservationRow(descriptor(table), row, { marketplace: 'flipkart', vertical });
const shipping = { base_weight: 0, increment_weight: 0.5, local_additional_fee: 0, zonal_additional_fee: 0, national_additional_fee: 0 };
const diffs = [
  { table: 'rc_commission', category: 'kurta', slab: '₹0 - ₹500', changeType: 'MODIFIED',
    oldRow: { category: 'kurta', brand_name: null, price_min: '0.00', price_max: '500.00', rate: '0.120000' },
    newRow: scraped('rc_commission', { price_min: 0, price_max: 500, rate: 0.14 }) },
  { table: 'rc_fixed_fee', category: 'kurta', slab: '₹0 - ₹500', changeType: 'MODIFIED',
    oldRow: { category: 'kurta', fulfilment_type: 'FBF', price_min: '0.00', price_max: '500.00', rate: '15.00' },
    newRow: scraped('rc_fixed_fee', { fulfilment_type: 'FBF', price_min: 0, price_max: 500, rate: 20 }) },
  { table: 'rc_collection_fee', category: 'kurta', slab: '₹0 - ₹500', changeType: 'MODIFIED',
    oldRow: { category: 'kurta', fulfilment_type: 'ALL', price_min: '0.00', price_max: '500.00', prepaid: '0.020000', postpaid: '10.000000', prepaid_type: 'pct', postpaid_type: 'flat' },
    newRow: scraped('rc_collection_fee', { fulfilment_type: 'ALL', price_min: 0, price_max: 500, prepaid: 0.03, postpaid: 12, prepaid_type: 'pct', postpaid_type: 'flat' }) },
  { table: 'rc_pick_pack', category: 'kurta', slab: '₹0 - ₹999999', changeType: 'ADDED', oldRow: null,
    newRow: scraped('rc_pick_pack', { fulfilment_type: 'FBF', weight_min: 0, weight_max: 50000, price_min: 0, price_max: 999999, price_scope: 'all', local_fee: 7, zonal_fee: 8, national_fee: 9, ...shipping }) },
  { table: 'rc_reverse_shipping', category: 'kurta', slab: '0kg-0.5kg: ₹0 - ₹500', changeType: 'MODIFIED',
    oldRow: { category: 'kurta', weight_slab: '0kg-0.5kg', weight_min: '0', weight_max: '0.5', price_min: '0.00', price_max: '500.00', local_fee: '11.00', zonal_fee: '22.00', national_fee: '33.00' },
    newRow: scraped('rc_reverse_shipping', { weight_slab: '0kg-0.5kg', price_min: 0, price_max: 500, local_fee: 40, zonal_fee: 22, national_fee: 33, ...shipping }) },
  { table: 'rc_commission', category: 'saree', slab: '₹0 - ₹500', changeType: 'REMOVED', newRow: null,
    oldRow: { category: 'saree', brand_name: null, price_min: '0.00', price_max: '500.00', rate: '0.100000' } },
];

describe('fee impact estimate never blocks a run', () => {
  it('answers { available: false } instead of throwing when the orders cannot be read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(estimateFeeImpact({ query: async () => { throw new Error('relation "orders" does not exist'); } }, { marketplace: 'flipkart', diffs }))
      .resolves.toEqual({ available: false });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

const url = process.env.RATECARD_TEST_DATABASE_URL;
describe.skipIf(!url)('Fee impact estimate on real PostgreSQL orders', () => {
  let admin, pool, schema;

  beforeAll(async () => {
    const target = new URL(url);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) || target.pathname !== '/ratecard_fixture') throw new Error('Integration tests require an isolated loopback ratecard_fixture database.');
    schema = `impact_${randomUUID().replaceAll('-', '')}`;
    admin = new pg.Pool({ connectionString: url });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    // The orders columns the estimate reads, as initDb.js defines them.
    await pool.query(`CREATE TABLE orders (id SERIAL PRIMARY KEY, order_item_id TEXT NOT NULL UNIQUE, marketplace TEXT DEFAULT 'flipkart',
      seller_account TEXT NOT NULL DEFAULT 'default', category TEXT, brand TEXT, brand_name TEXT, fulfilment_type TEXT, order_type TEXT,
      order_date DATE, final_invoice_amount NUMERIC(14,2), weight_slab TEXT, orders_status TEXT, return_type TEXT)`);
    const order = (id, { category = 'Kurtas', price, fulfilment = 'FBF', payment = 'Prepaid', daysAgo = 5, status = 'Delivered', returnType = null, account = 'default', marketplace = 'flipkart', weight = '0.4' }) =>
      pool.query(`INSERT INTO orders (order_item_id, marketplace, seller_account, category, fulfilment_type, order_type, order_date, final_invoice_amount, weight_slab, orders_status, return_type)
        VALUES ($1, $2, $3, $4, $5, $6, CURRENT_DATE - $7::int, $8, $9, $10, $11)`, [id, marketplace, account, category, fulfilment, payment, daysAgo, price, weight, status, returnType]);
    await order('in-1', { price: 400 });
    await order('in-2', { category: 'kurta', price: 450, fulfilment: 'NON_FBF', payment: 'Postpaid', daysAgo: 10 });
    await order('in-3-above-slab', { price: 800, daysAgo: 3 });
    await order('in-4-returned', { price: 350, returnType: 'Customer Return', status: 'Returned' });
    await order('saree-1', { category: 'Saree', price: 400 });
    await order('old', { price: 300, daysAgo: 45 });
    await order('day-31', { price: 300, daysAgo: 30 }); // the window is 30 dates including today
    await order('cancelled', { price: 200, status: 'Cancelled' });
    await order('other-account', { price: 400, account: 'other' });
    await order('other-marketplace', { price: 400, marketplace: 'shopsy' });
    // Order weight labels as marketplaces export them.
    for (const [id, weight] of [['w-kg-range', '0.5-1.0 kg'], ['w-grams', '0-500 gm'], ['w-spaced', '1 - 1.5 kg']]) {
      await order(id, { price: 400, weight, account: 'weights', returnType: 'Customer Return', status: 'Returned' });
    }
    // Shopsy orders stored under Flipkart keep a shopsy_ category.
    await order('ch-shopsy-under-flipkart', { category: 'shopsy_kurta', price: 400, account: 'channels' });
    await order('ch-shopsy', { price: 400, account: 'channels', marketplace: 'shopsy' });
    await order('ch-flipkart', { price: 400, account: 'channels' });
    // ₹300 sits on the shared bound of the 0-300 and 300-500 slabs.
    await order('bound-300', { price: 300, account: 'bounds' });
    await order('bound-450', { price: 450, account: 'bounds' });
  });
  afterAll(async () => {
    if (pool) await pool.end();
    if (admin) { if (schema) await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); }
  });

  it("estimates each change on the account's last 30 days of orders in the same category and slab", async () => {
    const result = await estimateFeeImpact(pool, { marketplace: 'flipkart', sellerAccount: 'default', diffs });
    expect(result).toMatchObject({ available: true, windowDays: 30 });
    expect(result.items.map(i => [i.type, i.basis, i.ordersLast30Days, i.estimatedMonthlyImpact])).toEqual([
      ['commission', 'orders', 3, 24], //            (400 + 450 + 350) x +0.02
      ['fixed_fee', 'orders', 2, 10], //             two FBF orders x +₹5
      ['collection_fee', 'orders', 3, 9.5], //       400 x 0.01 + postpaid ₹2 + 350 x 0.01
      ['pick_pack', 'orders', 3, 21], //             every FBF order at any price x ₹7 (new fee)
      ['reverse_shipping', 'returns', 1, 29], //     one return in the slab x local +₹29
      ['commission', 'orders', 1, -40], //           saree slab removed: 400 x -0.10
    ]);
    expect(result.totalEstimatedMonthlyImpact).toBe(53.5);
  });

  it('weighs an order at the upper bound of its slab in kg', async () => {
    const rs = (from, to, oldLocal, newLocal) => ({ table: 'rc_reverse_shipping', category: 'kurta', slab: `${from}kg-${to}kg: ₹0 - ₹500`, changeType: 'MODIFIED',
      oldRow: { category: 'kurta', weight_slab: `${from}kg-${to}kg`, weight_min: String(from), weight_max: String(to), price_min: '0.00', price_max: '500.00', local_fee: String(oldLocal), zonal_fee: '22.00', national_fee: '33.00' },
      newRow: scraped('rc_reverse_shipping', { weight_slab: `${from}kg-${to}kg`, price_min: 0, price_max: 500, local_fee: newLocal, zonal_fee: 22, national_fee: 33, ...shipping }) });
    const result = await estimateFeeImpact(pool, { marketplace: 'flipkart', sellerAccount: 'weights', diffs: [rs(0, 0.5, 10, 20), rs(0.5, 1, 10, 30), rs(1, 1.5, 10, 50)] });
    // '0-500 gm' -> 0.5 kg, '0.5-1.0 kg' -> 1 kg, '1 - 1.5 kg' -> 1.5 kg: one return per slab.
    expect(result.items.map(i => [i.ordersLast30Days, i.estimatedMonthlyImpact])).toEqual([[1, 10], [1, 20], [1, 40]]);
  });

  it('counts Shopsy orders stored under Flipkart for a Shopsy change, never for a Flipkart change', async () => {
    const fixed = (marketplace, category) => ({ table: 'rc_fixed_fee', category, slab: '₹0 - ₹500', changeType: 'MODIFIED',
      oldRow: { category, fulfilment_type: 'FBF', price_min: '0.00', price_max: '500.00', rate: '15.00' },
      newRow: normalizeObservationRow(descriptor('rc_fixed_fee'), { fulfilment_type: 'FBF', price_min: 0, price_max: 500, rate: 20 }, { marketplace, vertical: 'kurta' }) });
    const shopsy = await estimateFeeImpact(pool, { marketplace: 'shopsy', sellerAccount: 'channels', diffs: [fixed('shopsy', 'shopsy_kurta')] });
    expect(shopsy.items[0]).toMatchObject({ ordersLast30Days: 2, estimatedMonthlyImpact: 10 });
    const flipkart = await estimateFeeImpact(pool, { marketplace: 'flipkart', sellerAccount: 'channels', diffs: [fixed('flipkart', 'kurta')] });
    expect(flipkart.items[0]).toMatchObject({ ordersLast30Days: 1, estimatedMonthlyImpact: 5 });
  });

  it('charges an order on a shared slab bound to one slab only', async () => {
    const commission = (min, max, oldRate, newRate) => ({ table: 'rc_commission', category: 'kurta', slab: `₹${min} - ₹${max}`, changeType: 'MODIFIED',
      oldRow: { category: 'kurta', brand_name: null, price_min: String(min), price_max: String(max), rate: String(oldRate) },
      newRow: scraped('rc_commission', { price_min: min, price_max: max, rate: newRate }) });
    const result = await estimateFeeImpact(pool, { marketplace: 'flipkart', sellerAccount: 'bounds', diffs: [commission(300, 500, 0.15, 0.18), commission(0, 300, 0.1, 0.12)] });
    // The ₹300 order goes to the lower slab (300 x +0.02); the ₹450 order to the upper one (450 x +0.03).
    expect(result.items.map(i => [i.ordersLast30Days, i.estimatedMonthlyImpact])).toEqual([[1, 13.5], [1, 6]]);
    expect(result.totalEstimatedMonthlyImpact).toBe(19.5);
  });

  it('reports no orders for an account without recent orders', async () => {
    const result = await estimateFeeImpact(pool, { marketplace: 'flipkart', sellerAccount: 'nobody', diffs: diffs.slice(0, 1) });
    expect(result).toMatchObject({ available: true, totalEstimatedMonthlyImpact: 0, items: [{ ordersLast30Days: 0, estimatedMonthlyImpact: 0 }] });
  });
});
