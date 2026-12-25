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
  `CREATE TABLE order_settlement_totals (order_item_id TEXT PRIMARY KEY, ${AMOUNTS.map(c => `${c} NUMERIC(14,2)`).join(', ')})`,
  'CREATE VIEW order_returns AS SELECT order_item_id, marketplace, seller_account, return_type, return_reason, return_status FROM returns',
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
});
