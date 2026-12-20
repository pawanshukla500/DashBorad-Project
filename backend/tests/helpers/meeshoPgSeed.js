// Shared set-up for the Meesho read-model PostgreSQL tests (rollup, reports). Synthetic ids only.
// Everything lives in one throw-away schema of the loopback ratecard_fixture database and is dropped afterwards.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { ensureMeeshoSchemaOn } from '../../db/meeshoSchema.js';

/** Synthetic suborder: n -> '3160000000000000NN_1'. */
export const sub = (n, suffix = 1) => `31600000000000${String(n).padStart(4, '0')}_${suffix}`;

// Stand-ins for the generic tables, with the columns the projections read and the unique keys the real DDL has
// (initDb.js: uq_orders_market_account_item, uq_returns_market_account_item), plus manual columns the projections must never touch.
const GENERIC_TABLES = [
  `CREATE TABLE orders (
     id SERIAL PRIMARY KEY, order_id TEXT, order_item_id TEXT NOT NULL, sku TEXT, product_name TEXT, category TEXT,
     fulfilment_type TEXT, order_date DATE, qty INT, final_invoice_amount NUMERIC(14,2), delivery_state TEXT,
     vb_export_sku TEXT, vb_export_category TEXT, orders_status TEXT, return_type TEXT, settlement_amount NUMERIC(14,2),
     return_received_amount NUMERIC(14,2), spf_amount NUMERIC(14,2), weight_slab TEXT,
     marketplace TEXT DEFAULT 'flipkart', seller_account TEXT NOT NULL DEFAULT 'default', uploaded_at TIMESTAMPTZ DEFAULT NOW())`,
  'CREATE UNIQUE INDEX uq_orders_market_account_item ON orders (marketplace, seller_account, order_item_id)',
  `CREATE TABLE returns (
     id SERIAL PRIMARY KEY, return_id TEXT, order_item_id TEXT NOT NULL, order_id TEXT, return_requested_date DATE,
     return_status TEXT, return_reason TEXT, return_sub_reason TEXT, return_type TEXT, reverse_logistics_tracking_id TEXT,
     sku TEXT, product_title TEXT, quantity INT, is_received BOOLEAN DEFAULT FALSE, received_date DATE, return_result TEXT,
     marketplace TEXT DEFAULT 'flipkart', seller_account TEXT NOT NULL DEFAULT 'default', uploaded_at TIMESTAMPTZ DEFAULT NOW())`,
  'CREATE UNIQUE INDEX uq_returns_market_account_item ON returns (marketplace, seller_account, order_item_id)',
  `CREATE TABLE sku_master (
     id SERIAL PRIMARY KEY, master_sku TEXT NOT NULL, marketplace TEXT NOT NULL DEFAULT 'all', listing_sku TEXT NOT NULL,
     category TEXT, UNIQUE (marketplace, listing_sku))`,
  `CREATE TABLE meesho_settlement_items (
     id SERIAL PRIMARY KEY, settlement_id TEXT, payment_date DATE, order_item_id TEXT, sku TEXT, transaction_type TEXT,
     bank_settlement NUMERIC(14,2), sale_amount NUMERIC(14,2), commission_fee NUMERIC(10,2), fixed_fee NUMERIC(10,2),
     shipping_fee NUMERIC(10,2), reverse_shipping NUMERIC(10,2), other_fee NUMERIC(10,2), tcs NUMERIC(10,2), tds NUMERIC(10,2),
     claims NUMERIC(14,2), uploaded_at TIMESTAMPTZ DEFAULT NOW())`,
];

/** Open an isolated schema holding the Meesho tables and the generic stand-ins. */
export async function openMeeshoScratch(url, prefix = 'meesho_rm') {
  const target = new URL(url);
  if (!['localhost', '127.0.0.1'].includes(target.hostname) || target.pathname !== '/ratecard_fixture') {
    throw new Error('Integration tests require an isolated loopback ratecard_fixture database.');
  }
  const pool = new pg.Pool({ connectionString: url });
  const schema = `${prefix}_${randomUUID().replaceAll('-', '')}`;
  await pool.query(`CREATE SCHEMA ${schema}`);
  const withPath = async () => {
    const c = await pool.connect();
    await c.query(`SET search_path TO ${schema}`);
    return c;
  };
  // Same shape as the app pool: query() on any connection, connect() for a long transaction.
  const scoped = {
    connect: withPath,
    query: async (...args) => {
      const c = await withPath();
      try { return await c.query(...args); } finally { c.release(); }
    },
  };
  const client = await withPath();
  await ensureMeeshoSchemaOn(client);
  for (const statement of GENERIC_TABLES) await client.query(statement);
  return {
    pool, scoped, client, schema,
    async close() {
      client.release();
      await pool.query(`DROP SCHEMA ${schema} CASCADE`).catch(() => {});
      await pool.end().catch(() => {});
    },
  };
}

/** Run `fn(client)` in one transaction on its own connection, like the importer does. */
export async function inTransaction(scoped, fn) {
  const c = await scoped.connect();
  try {
    await c.query('BEGIN');
    const result = await fn(c);
    await c.query('COMMIT');
    return result;
  } catch (error) {
    await c.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    c.release();
  }
}

export async function insertRow(c, table, row) {
  const cols = Object.keys(row);
  await c.query(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row));
}

export const ensureSuborder = (c, no, account = 'default') => c.query(
  `INSERT INTO meesho_suborders (seller_account, suborder_no) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [account, no],
);

let eventCounter = 0;
const nextKey = prefix => `${prefix}${String(++eventCounter).padStart(6, '0')}`;

export async function seedOrderEvent(c, over = {}) {
  const v = {
    seller_account: 'default', suborder_no: sub(1), credit_status: 'DELIVERED', event_date: '2026-08-05', quantity: 1,
    listed_price: '420', discounted_price: '408', sku: 'SKU-1', product_name: 'Test Kurti', size: 'M', catalog_id: '270120248',
    state_raw: 'Delhi', is_ad_order: false, ...over,
  };
  await ensureSuborder(c, v.suborder_no, v.seller_account);
  await insertRow(c, 'meesho_order_events', {
    event_key: nextKey('ek'), credit_status_raw: v.credit_status, row_fingerprint: 'fp', ...v,
  });
}

export async function seedReturnEvent(c, over = {}) {
  const v = {
    seller_account: 'default', suborder_no: sub(1), return_created_date: '2026-08-20', return_type: 'customer_return', subtype: 'FIRST_RET',
    returned_qty: 1, sku: 'SKU-1', product_title: 'Test Kurti', status_raw: 'Delivered', status: 'delivered_portal',
    return_reason: 'Did not like', return_sub_reason: 'Size too small', awb_raw: 'AWB123456789', awb_display: 'AWB123456789',
    awb_confidence: 'exact', ...over,
  };
  await ensureSuborder(c, v.suborder_no, v.seller_account);
  await insertRow(c, 'meesho_return_events', { return_event_id: nextKey('mre_'), row_fingerprint: 'fp', ...v });
}

// Printed formula of the Order Payments workbook, as field names (independent copy of the one in the parser tests).
export const FORMULA_FIELDS = [
  'sale_amount', 'sale_return_amount', 'commission_fee', 'return_shipping_charge', 'shipping_charge', 'net_other_support_service_charge',
  'tcs', 'compensation', 'recovery', 'tds', 'return_premium', 'return_premium_reversal', 'gst_compensation_prp_shipping', 'claims',
  'mall_platform_fee', 'revenue_fixed_fee', 'revenue_warehousing_fee', 'gold_platform_fee',
];
const cents = text => Math.round(Number(text) * 100);
const asText = c => (c / 100).toFixed(2);

/**
 * One Order Payments posting (signed as exported: a charge is negative). `over` is keyed by column name; unset money cells stay NULL
 * (absent). final_settlement_amount defaults to the printed formula, so a posting balances unless a test says otherwise.
 */
export async function seedPosting(c, over = {}) {
  const v = {
    seller_account: 'default', transaction_id: 'T1', suborder_no: sub(1), payment_date: '2026-08-03', live_order_status: 'Delivered',
    supplier_sku: 'SKU-1', product_name: 'Test Kurti', quantity: 1, order_datetime: '2026-07-30 01:19:29', dispatch_date: '2026-08-01', ...over,
  };
  const calculated = FORMULA_FIELDS.reduce((total, field) => total + (v[field] == null ? 0 : cents(v[field])), 0);
  if (v.final_settlement_amount == null) v.final_settlement_amount = asText(calculated);
  v.calculated_settlement = asText(calculated);
  v.settlement_residual = asText(cents(v.final_settlement_amount) - calculated);
  await ensureSuborder(c, v.suborder_no, v.seller_account);
  await c.query(
    `INSERT INTO meesho_transactions (seller_account, transaction_id, payment_date) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
    [v.seller_account, v.transaction_id, v.payment_date],
  );
  await insertRow(c, 'meesho_payment_postings', { row_fingerprint: `fp-${nextKey('')}`, ...v });
}
