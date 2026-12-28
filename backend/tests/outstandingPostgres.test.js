// The outstanding matrix on real PostgreSQL: what counts as owed, and that the page filters reach every source.
// Runs only against the loopback ratecard_fixture database (RATECARD_TEST_DATABASE_URL), in an isolated schema that is
// dropped afterwards. All ids and amounts are synthetic.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { computeOutstandingMatrix } from '../services/outstandingPaymentsService.js';
import { insertRow, openMeeshoScratch } from './helpers/meeshoPgSeed.js';

const url = process.env.RATECARD_TEST_DATABASE_URL;
const AMOUNTS = ['net_bank', 'refund_amount', 'commission', 'fixed_fee', 'collection_fee', 'pick_pack_fee', 'shipping_fee',
  'reverse_shipping', 'franchise_fee', 'tcs', 'tds', 'gst_on_mp_fees', 'other_fee'];
const TABLES = [
  `CREATE TABLE order_settlement_totals_by_seller (order_item_id TEXT, order_scope TEXT, ${AMOUNTS.map(c => `${c} NUMERIC(14,2)`).join(', ')})`,
  'CREATE VIEW order_returns AS SELECT id, order_item_id, marketplace, seller_account, return_requested_date, return_type, return_reason, return_status FROM returns',
  'CREATE TABLE mp_config (marketplace TEXT, is_active BOOLEAN)',
  'CREATE TABLE marketplace_accounts (marketplace TEXT, is_active BOOLEAN)',
  `CREATE TABLE mp_invoices (marketplace TEXT, seller_account TEXT, invoice_date DATE,
     net_payable NUMERIC(14,2), amount_received NUMERIC(14,2))`,
  'CREATE TABLE fk_spf_claims (payment_date DATE, settlement_value NUMERIC(14,2))',
  'CREATE TABLE fk_storage_recall (payment_date DATE, settlement_value NUMERIC(14,2))',
  'CREATE TABLE fk_ads (payment_date DATE, settlement_value NUMERIC(14,2))',
];

describe.skipIf(!url)('Outstanding matrix (PostgreSQL)', () => {
  let db;
  let id = 0;

  const order = (marketplace, amount, extra = {}) => insertRow(db.client, 'orders', {
    order_id: `O${++id}`, order_item_id: `I${id}`, marketplace, seller_account: 'default',
    order_date: '2026-08-10', final_invoice_amount: amount, ...extra,
  });
  const channel = (matrix, key) => matrix.b2c.channels.find(c => c.channel_key === key);

  beforeAll(async () => {
    db = await openMeeshoScratch(url, 'outstanding');
    for (const statement of TABLES) await db.client.query(statement);

    await order('flipkart', 100); // no status sent: stays owed
    await order('flipkart', 200, { order_date: '2026-01-05' });
    for (const [status, amount] of [['Delivered', 400], ['SH', 1], ['PK', 2], ['Lost', 4], ['Return Initiated', 8]]) {
      await order('myntra', amount, { orders_status: status, seller_account: 'myntra_ej' });
    }
    await order('myntra', 50, { orders_status: 'Delivered', seller_account: 'myntra_vb' });
    await insertRow(db.client, 'mp_invoices', {
      marketplace: 'myntra', seller_account: 'myntra_ej', invoice_date: '2026-03-01', net_payable: 30, amount_received: 10,
    });
  });
  afterAll(async () => { if (db) await db.close(); });

  it('counts only orders that can still be paid', async () => {
    const matrix = await computeOutstandingMatrix(db.scoped);
    expect(channel(matrix, 'flipkart').unsettled).toBe(300);
    expect(channel(matrix, 'myntra').unsettled).toBe(450);
    expect(channel(matrix, 'myntra').settled_not_paid).toBe(20);
  });

  it('applies marketplace, account and date filters to orders and invoices alike', async () => {
    const matrix = await computeOutstandingMatrix(db.scoped, {
      marketplace: 'myntra', sellerAccount: 'myntra_ej', startDate: '2026-08-01', endDate: '2026-08-31',
    });
    expect(matrix.b2c.channels.map(c => c.channel_key)).toEqual(['myntra']);
    expect(matrix.kpis.total_outstanding).toBe(400);
    expect(matrix.kpis.total_orders).toBe(415);
  });

  it('accounts for every order: the bridge and the ages both add up to the outstanding total', async () => {
    const daysAgo = n => new Date(Date.now() + 5.5 * 3_600_000 - n * 86_400_000).toISOString().slice(0, 10); // India date
    const settle = (order_item_id, amounts) => insertRow(db.client, 'order_settlement_totals_by_seller', { order_item_id, order_scope: 'zepto', ...amounts });
    const zepto = (order_item_id, amount, days, extra = {}) => order('zepto', amount, { order_item_id, order_date: days == null ? null : daysAgo(days), ...extra });
    for (const [n, days] of [15, 16, 30, 31, 60, 61, null].entries()) await zepto(`AGE-${n}`, 10 ** n, days);
    await zepto('PAID', 1000, 40);
    await settle('PAID', { net_bank: 850, commission: 100, tds: 10 }); // 40 funded elsewhere
    await zepto('REFUNDED', 500, 40);
    await settle('REFUNDED', { net_bank: -60, refund_amount: 500, reverse_shipping: 60 });
    await zepto('NOTHING', 700, 40);
    await settle('NOTHING', { net_bank: 0, commission: 0 });
    await zepto('SHIPPED', 300, 5, { orders_status: 'SH' });
    await zepto('RETURNED', 200, 5, { orders_status: 'RTO' });
    await insertRow(db.client, 'mp_invoices', { marketplace: 'zepto', seller_account: 'second', invoice_date: daysAgo(45), net_payable: 90, amount_received: 20 });

    const matrix = await computeOutstandingMatrix(db.scoped);
    const row = channel(matrix, 'zepto');
    expect(row).toMatchObject({
      aging_0_15: 1, aging_16_30: 110, aging_31_60: 11_000 + 70, aging_60_plus: 1_100_000,
      unsettled: 1_111_111, settled_not_paid: 70, total: 1_111_181,
      returns_amount: 700, marketplace_fees: 170, payment_received: 790, not_payable_amount: 300, not_payable_count: 1,
      settlement_difference: 740, no_payment_count: 1, no_payment_amount: 700, has_accounts: true,
    });
    expect(row.accounts.map(a => [a.account_name, a.total])).toEqual([['Zepto (default)', 1_111_111], ['Zepto (second)', 70]]);
    for (const part of [...matrix.b2c.channels, matrix.b2c.total]) {
      expect(part.aging_0_15 + part.aging_16_30 + part.aging_31_60 + part.aging_60_plus).toBeCloseTo(part.total, 2);
      expect(part.total_orders_amount - part.returns_amount - part.marketplace_fees - part.payment_received
        - part.not_payable_amount - part.settlement_difference + part.settled_not_paid).toBeCloseTo(part.total, 2);
    }
  });

  it('counts Shopsy inside Flipkart, and keeps Myntra orders of an unregistered account', async () => {
    await order('shopsy', 33);
    await order('myntra', 7, { seller_account: '10708' });
    await order('myntra', 5, { seller_account: 'default' });
    const matrix = await computeOutstandingMatrix(db.scoped);
    expect(channel(matrix, 'shopsy')).toBeUndefined();
    for (const marketplace of ['flipkart', 'shopsy']) {
      const filtered = await computeOutstandingMatrix(db.scoped, { marketplace });
      expect(filtered.b2c.channels.map(c => [c.channel_key, c.unsettled])).toEqual([['flipkart', 333]]);
    }
    expect(channel(matrix, 'myntra').accounts.map(a => [a.account_key, a.unsettled])).toEqual([['myntra_ej', 400], ['myntra_vb', 57], ['default', 5]]);
    expect(channel(matrix, 'myntra').unsettled).toBe(462);
    // An invoice stored without an account sits in the default row, and stays there when that row is selected.
    await insertRow(db.client, 'mp_invoices', { marketplace: 'myntra', seller_account: null, invoice_date: '2026-08-10', net_payable: 9, amount_received: 0 });
    expect((await computeOutstandingMatrix(db.scoped, { marketplace: 'myntra', sellerAccount: 'default' })).kpis).toMatchObject({ unsettled: 5, settled_not_paid: 9 });
    // Selecting VB also reads the rows stored under its seller id.
    expect((await computeOutstandingMatrix(db.scoped, { marketplace: 'myntra', sellerAccount: 'myntra_vb' })).kpis.unsettled).toBe(57);
  });
});
