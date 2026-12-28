// Meesho read models on real PostgreSQL: per-suborder rollup + projection into orders / returns, the unified_settlements
// Meesho branch and the per-order settlement totals built from it.
// Runs only against the loopback ratecard_fixture database (RATECARD_TEST_DATABASE_URL), in an isolated schema that is
// dropped afterwards. All ids and amounts are synthetic.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MEESHO_PAYMENT_AMOUNT_COLUMNS } from '../db/meeshoSchema.js';
import { MEESHO_ROLLUP_COLUMNS, refreshMeeshoDerived, rebuildMeeshoAccount } from '../services/meesho/rollup.js';
import { meeshoSettlementUnifiedSelect } from '../services/meeshoSettlementReportingRollups.js';
import { ORDER_SETTLEMENT_TOTALS_SELECT } from '../services/orderSettlementTotals.js';
import {
  ensureSuborder, inTransaction, insertRow, openMeeshoScratch, seedOrderEvent, seedPosting, seedReturnEvent, sub,
} from './helpers/meeshoPgSeed.js';

const url = process.env.RATECARD_TEST_DATABASE_URL;
const ACCOUNT = 'default';
const OTHER = 'meesho_b';
const n = value => (value === null || value === undefined ? value : Number(value));

describe.skipIf(!url)('Meesho rollup and projections (PostgreSQL)', () => {
  let db;
  let client;

  const refresh = (keys = null, account = ACCOUNT) => inTransaction(db.scoped, c => refreshMeeshoDerived(c, { account, keys }));
  const rollupOf = async (no, account = ACCOUNT) => (await client.query(
    `SELECT *, first_order_date::text AS first_order_date_text, first_payment_date::text AS first_payment_text, last_payment_date::text AS last_payment_text
     FROM meesho_suborder_rollup WHERE seller_account = $1 AND suborder_no = $2`, [account, no],
  )).rows[0];
  const count = async (table, where = 'true', params = []) => Number((await client.query(`SELECT count(*) AS c FROM ${table} WHERE ${where}`, params)).rows[0].c);

  beforeAll(async () => { db = await openMeeshoScratch(url); client = db.client; });
  afterAll(async () => { if (db) await db.close(); });

  it('turns the four example lifecycles into one exact rollup row each', async () => {
    // 1 RTO then claim
    const a = sub(11);
    await seedOrderEvent(client, { suborder_no: a, credit_status: 'RTO_COMPLETE', event_date: '2026-08-10' });
    await seedReturnEvent(client, { suborder_no: a, return_type: 'courier_return', subtype: 'FORWARD_RTO', return_created_date: '2026-08-09' });
    await seedPosting(client, { suborder_no: a, transaction_id: 'T1', payment_date: '2026-08-03', live_order_status: 'Shipped', sale_amount: '400', shipping_charge: '-10', tcs: '-4', tds: '-4' });
    await seedPosting(client, { suborder_no: a, transaction_id: 'T2', payment_date: '2026-08-12', live_order_status: 'RTO', sale_return_amount: '-400', return_shipping_charge: '-80' });
    await seedPosting(client, { suborder_no: a, transaction_id: 'T3', payment_date: '2026-08-19', live_order_status: 'RTO', claims: '100' });
    // 2 delivered then recovery
    const b = sub(12);
    await seedOrderEvent(client, { suborder_no: b, credit_status: 'DELIVERED', event_date: '2026-08-05' });
    await seedPosting(client, { suborder_no: b, transaction_id: 'T4', payment_date: '2026-08-03', sale_amount: '500', shipping_charge: '-10', tcs: '-5', tds: '-5' });
    await seedPosting(client, { suborder_no: b, transaction_id: 'T5', payment_date: '2026-08-24', recovery: '-50' });
    // 3 shipped then return
    const c3 = sub(13);
    await seedOrderEvent(client, { suborder_no: c3, credit_status: 'DELIVERED', event_date: '2026-08-05' });
    await seedReturnEvent(client, { suborder_no: c3, return_created_date: '2026-08-20' });
    await seedPosting(client, { suborder_no: c3, transaction_id: 'T6', payment_date: '2026-08-10', live_order_status: 'Shipped', sale_amount: '600', shipping_charge: '-12', tcs: '-6', tds: '-6' });
    await seedPosting(client, { suborder_no: c3, transaction_id: 'T7', payment_date: '2026-08-26', live_order_status: 'Return', sale_return_amount: '-600', return_shipping_charge: '-80' });
    // 4 refund then claim (the sale was credited before the first workbook)
    const d = sub(14);
    await seedOrderEvent(client, { suborder_no: d, credit_status: 'DELIVERED', event_date: '2026-08-05' });
    await seedPosting(client, { suborder_no: d, transaction_id: 'T8', payment_date: '2026-08-12', live_order_status: 'Return', sale_return_amount: '-300' });
    await seedPosting(client, { suborder_no: d, transaction_id: 'T9', payment_date: '2026-08-30', live_order_status: 'Return', claims: '300' });

    const result = await refresh([a, b, c3, d]);
    expect(result).toMatchObject({ suborders: 4, rollupRows: 4 });
    expect(await count('meesho_suborder_rollup', 'suborder_no = ANY($1)', [[a, b, c3, d]])).toBe(4);

    const r1 = await rollupOf(a);
    expect(r1).toMatchObject({
      lifecycle_status: 'RTO', status_conflict: false, linkage_status: 'complete', settlement_class: 'positive',
      posting_count: 3, transaction_count: 3, rto_events: 1, customer_return_events: 0, latest_live_status: 'RTO',
    });
    expect([n(r1.gross_credited_sale), n(r1.signed_return_sale), n(r1.net_credited_sale), n(r1.final_settlement)]).toEqual([400, -400, 0, 2]);
    expect([n(r1.claims), n(r1.return_shipping_charge), n(r1.shipping_charge), n(r1.tcs), n(r1.tds)]).toEqual([100, -80, -10, -4, -4]);
    expect([r1.first_payment_text, r1.last_payment_text]).toEqual(['2026-08-03', '2026-08-19']);

    const r2 = await rollupOf(b);
    expect(r2).toMatchObject({ lifecycle_status: 'Delivered', linkage_status: 'order_payment', settlement_class: 'positive', posting_count: 2 });
    expect([n(r2.gross_credited_sale), n(r2.final_settlement), n(r2.recovery), n(r2.claims)]).toEqual([500, 430, -50, null]);

    const r3 = await rollupOf(c3);
    expect(r3).toMatchObject({ settlement_class: 'negative', latest_live_status: 'Return', customer_return_events: 1, return_types: 'customer_return' });
    expect([n(r3.net_credited_sale), n(r3.final_settlement)]).toEqual([0, -104]);

    const r4 = await rollupOf(d);
    expect(r4).toMatchObject({ settlement_class: 'zero', posting_count: 2 });
    // No sale cell was ever exported for this suborder: absent stays NULL, the net still counts the refund.
    expect([n(r4.gross_credited_sale), n(r4.signed_return_sale), n(r4.net_credited_sale), n(r4.final_settlement), n(r4.claims)]).toEqual([null, -300, -300, 0, 300]);
  });

  it('keeps one order + two returns + three postings as one row with exact child sums', async () => {
    const s = sub(21);
    await seedOrderEvent(client, { suborder_no: s, quantity: 2, discounted_price: '100', listed_price: '120' });
    await seedReturnEvent(client, { suborder_no: s, return_created_date: '2026-08-20' });
    await seedReturnEvent(client, { suborder_no: s, return_created_date: '2026-08-25', return_type: 'courier_return', subtype: 'FORWARD_RTO' });
    await seedPosting(client, { suborder_no: s, transaction_id: 'T10', payment_date: '2026-08-03', sale_amount: '200', shipping_charge: '-10' });
    await seedPosting(client, { suborder_no: s, transaction_id: 'T11', payment_date: '2026-08-10', sale_return_amount: '-200' });
    await seedPosting(client, { suborder_no: s, transaction_id: 'T12', payment_date: '2026-08-17', claims: '5' });
    await refresh([s]);
    const r = await rollupOf(s);
    expect(await count('meesho_suborder_rollup', 'suborder_no = $1', [s])).toBe(1);
    expect(r).toMatchObject({
      order_event_count: 1, original_qty: 2, return_event_count: 2, customer_return_events: 1, rto_events: 1, return_event_qty: 2, returned_units: 2,
      return_types: 'courier_return,customer_return', return_subtypes: 'FIRST_RET,FORWARD_RTO', posting_count: 3, transaction_count: 3, residual_postings: 0,
    });
    expect(n(r.supplier_order_value)).toBe(200);
    expect([n(r.gross_credited_sale), n(r.signed_return_sale), n(r.final_settlement), n(r.shipping_charge), n(r.claims)]).toEqual([200, -200, -5, -10, 5]);
    expect(n(r.final_settlement)).toBe(n(r.calculated_settlement));
    // Every payment amount column of the posting table is carried (a new fee field cannot be dropped silently).
    for (const column of MEESHO_PAYMENT_AMOUNT_COLUMNS) expect(r).toHaveProperty(column);
  });

  it('caps returned units at the ordered quantity and flags a residual posting', async () => {
    const s = sub(22);
    await seedOrderEvent(client, { suborder_no: s, quantity: 1 });
    await seedReturnEvent(client, { suborder_no: s, returned_qty: 1, return_created_date: '2026-08-20' });
    await seedReturnEvent(client, { suborder_no: s, returned_qty: 1, return_created_date: '2026-08-22', subtype: 'SECOND_RET' });
    await seedPosting(client, { suborder_no: s, deduction_fixed_fee: '-3', sale_amount: '100' }); // outside the printed formula -> residual
    await refresh([s]);
    const r = await rollupOf(s);
    expect([r.return_event_qty, r.returned_units, r.residual_postings]).toEqual([2, 1, 0]);
    // final defaults to the formula, so the residual is 0; force a real one
    await client.query(`UPDATE meesho_payment_postings SET final_settlement_amount = final_settlement_amount + 0.5, settlement_residual = 0.5 WHERE suborder_no = $1`, [s]);
    await refresh([s]);
    expect((await rollupOf(s)).residual_postings).toBe(1);
  });

  it('breaks first-event ties by the lowest event key, flags conflicts and quantity disagreement, and never guesses', async () => {
    const t = sub(31);
    await seedOrderEvent(client, { suborder_no: t, event_key: 'bbbb', event_date: '2026-08-01', quantity: 3, discounted_price: '90', size: 'XL' });
    await seedOrderEvent(client, { suborder_no: t, event_key: 'aaaa', event_date: '2026-08-01', quantity: 2, discounted_price: '100', size: 'M' });
    await seedOrderEvent(client, { suborder_no: t, event_key: 'cccc', event_date: '2026-08-09', credit_status: 'CANCELLED' });
    await seedOrderEvent(client, { suborder_no: t, event_key: 'dddd', event_date: '2026-08-09', credit_status: 'EXCHANGE' });
    const cancelled = sub(32);
    await seedOrderEvent(client, { suborder_no: cancelled, event_date: '2026-08-05', credit_status: 'DELIVERED' });
    await seedOrderEvent(client, { suborder_no: cancelled, event_date: '2026-08-07', credit_status: 'CANCELLED' });
    const fallback = sub(33);
    await seedOrderEvent(client, { suborder_no: fallback, discounted_price: null, listed_price: '420', quantity: 2 });
    const unknown = sub(34);
    await seedOrderEvent(client, { suborder_no: unknown, credit_status: 'UNKNOWN' });
    await refresh([t, cancelled, fallback, unknown]);

    const conflict = await rollupOf(t);
    expect(conflict).toMatchObject({
      lifecycle_status: 'CONFLICT', status_conflict: true, latest_status: 'CANCELLED|EXCHANGE', order_event_count: 4,
      original_qty: 2, original_size: 'M', order_ambiguous: true, price_fallback: false,
    });
    expect(n(conflict.original_discounted_price)).toBe(100);
    expect(n(conflict.supplier_order_value)).toBe(200); // original discounted price x original quantity, not summed over events
    expect(conflict.first_order_date_text).toBe('2026-08-01');
    expect(conflict.latest_size).toBe('M'); // latest event's size (both latest events carry the default 'M')

    expect(await rollupOf(cancelled)).toMatchObject({ lifecycle_status: 'Cancelled', status_conflict: false, latest_status: 'CANCELLED' });
    const fb = await rollupOf(fallback);
    expect(fb).toMatchObject({ price_fallback: true, order_ambiguous: false });
    expect(n(fb.supplier_order_value)).toBe(840);
    expect((await rollupOf(unknown)).lifecycle_status).toBe('Unknown');
  });

  it('links payment-first and returns-first suborders without inventing an order', async () => {
    const paymentFirst = sub(41);
    const returnFirst = sub(42);
    await seedPosting(client, { suborder_no: paymentFirst, transaction_id: 'T20', sale_amount: '300', shipping_charge: '-5' });
    await seedReturnEvent(client, { suborder_no: returnFirst });
    await refresh([paymentFirst, returnFirst]);
    expect(await rollupOf(paymentFirst)).toMatchObject({ has_order: false, has_payment: true, linkage_status: 'payment_only', lifecycle_status: null, order_event_count: 0 });
    expect(await rollupOf(returnFirst)).toMatchObject({ has_return: true, linkage_status: 'return_only', return_event_count: 1 });
    expect(await count('orders', `order_item_id = ANY($1)`, [[paymentFirst, returnFirst]])).toBe(0);
    expect(await count('returns', `order_item_id = $1`, [returnFirst])).toBe(1);
    expect(await count('returns', `order_item_id = $1`, [paymentFirst])).toBe(0);
    // The order arrives later: same identity, flags flip, the order row appears.
    await seedOrderEvent(client, { suborder_no: paymentFirst, event_date: '2026-07-30' });
    await refresh([paymentFirst]);
    expect(await rollupOf(paymentFirst)).toMatchObject({ has_order: true, linkage_status: 'order_payment', lifecycle_status: 'Delivered' });
    expect(await count('orders', `order_item_id = $1`, [paymentFirst])).toBe(1);
    expect((await client.query(`SELECT has_order, has_payment, parent_order_id FROM meesho_suborders WHERE suborder_no = $1`, [paymentFirst])).rows[0])
      .toEqual({ has_order: true, has_payment: true, parent_order_id: paymentFirst.split('_')[0] });
  });

  it('drops an identity that no longer has any event or posting, with its rollup row', async () => {
    const gone = sub(51);
    await ensureSuborder(client, gone);
    await insertRow(client, 'meesho_suborder_rollup', { seller_account: ACCOUNT, suborder_no: gone });
    const result = await refresh([gone]);
    expect(result).toMatchObject({ removed: 1, suborders: 0, rollupRows: 0 });
    expect(await count('meesho_suborders', 'suborder_no = $1', [gone])).toBe(0);
    expect(await count('meesho_suborder_rollup', 'suborder_no = $1', [gone])).toBe(0);
  });

  it('recreates the orders identity index when only the legacy order_item_id unique remains', async () => {
    const s = sub(60);
    await seedOrderEvent(client, { suborder_no: s, quantity: 1, discounted_price: '100' });
    await client.query('DROP INDEX IF EXISTS uq_orders_market_account_item');
    await client.query('ALTER TABLE orders ADD CONSTRAINT uq_orders_item UNIQUE (order_item_id)');
    await expect(refresh([s])).resolves.toMatchObject({ ordersProjected: 1 });
    expect((await client.query(`SELECT qty FROM orders WHERE order_item_id = $1`, [s])).rows[0].qty).toBe(1);
    await client.query('ALTER TABLE orders DROP CONSTRAINT IF EXISTS uq_orders_item');
  });

  it('projects derived columns into orders and returns, never touches manual data, and is idempotent', async () => {
    const s = sub(61);
    await client.query(`INSERT INTO sku_master (master_sku, marketplace, listing_sku, category) VALUES ('VB-ALL', 'all', 'SKU-P', 'Shared'), ('VB-1', 'meesho', 'SKU-P', 'Kurtas')`);
    await seedOrderEvent(client, { suborder_no: s, sku: 'SKU-P', quantity: 2, discounted_price: '100', state_raw: 'DL', event_date: '2026-08-02' });
    await seedReturnEvent(client, { suborder_no: s, return_type: 'courier_return', subtype: 'FORWARD_RTO', return_created_date: '2026-08-12', awb_raw: '1234567890123456', awb_display: '1234567890123456', awb_confidence: 'imprecise_numeric' });
    // an order the generic importer already wrote, with data a person added
    const legacy = sub(62);
    await client.query(
      `INSERT INTO orders (order_item_id, marketplace, seller_account, qty, final_invoice_amount, spf_amount, weight_slab, vb_export_sku, return_received_amount)
       VALUES ($1, 'meesho', $2, 9, 999, 77, '0.5', 'MANUAL-SKU', 12)`, [legacy, ACCOUNT],
    );
    await seedOrderEvent(client, { suborder_no: legacy, sku: 'SKU-P', quantity: 1, discounted_price: '250' });
    await client.query(
      `INSERT INTO returns (order_item_id, marketplace, seller_account, return_id, return_requested_date, is_received, received_date, return_result)
       VALUES ($1, 'meesho', $2, 'LEGACY-RET', '2026-08-01', true, '2026-08-05', 'sellable')`, [legacy, ACCOUNT],
    );
    await seedReturnEvent(client, { suborder_no: legacy, return_created_date: '2026-08-20' });
    // a stored return that is NEWER than the native event must stay
    const newer = sub(63);
    await seedOrderEvent(client, { suborder_no: newer });
    await seedReturnEvent(client, { suborder_no: newer, return_created_date: '2026-08-10' });
    await client.query(`INSERT INTO returns (order_item_id, marketplace, seller_account, return_id, return_requested_date, return_status) VALUES ($1, 'meesho', $2, 'LEGACY-NEW', '2026-09-01', 'approved')`, [newer, ACCOUNT]);

    const first = await refresh([s, legacy, newer]);
    expect(first.ordersProjected).toBe(3);
    expect(first.returnsProjected).toBe(2); // `newer` keeps its later stored request

    const order = (await client.query(`SELECT *, order_date::text AS d FROM orders WHERE order_item_id = $1`, [s])).rows[0];
    expect(order).toMatchObject({
      marketplace: 'meesho', seller_account: ACCOUNT, order_id: s.split('_')[0], d: '2026-08-02', qty: 2, sku: 'SKU-P', delivery_state: 'Delhi',
      orders_status: 'Delivered', return_type: 'Courier Return', vb_export_sku: 'VB-1', vb_export_category: 'Kurtas', product_name: 'Test Kurti',
    });
    expect(n(order.final_invoice_amount)).toBe(200);
    const ret = (await client.query(`SELECT *, return_requested_date::text AS d FROM returns WHERE order_item_id = $1`, [s])).rows[0];
    expect(ret).toMatchObject({ marketplace: 'meesho', return_type: 'Courier Return', d: '2026-08-12', return_status: 'Delivered', quantity: 1, order_id: s.split('_')[0] });
    expect(ret.return_id).toMatch(/^mre_/);
    expect(ret.reverse_logistics_tracking_id).toBeNull(); // an imprecise numeric AWB is never projected as a tracking id

    const merged = (await client.query(`SELECT * FROM orders WHERE order_item_id = $1`, [legacy])).rows[0];
    expect(merged).toMatchObject({ qty: 1, spf_amount: '77.00', weight_slab: '0.5', vb_export_sku: 'MANUAL-SKU', vb_export_category: 'Kurtas' });
    expect(n(merged.final_invoice_amount)).toBe(250);
    expect(n(merged.return_received_amount)).toBe(12);
    const mergedReturn = (await client.query(`SELECT *, return_requested_date::text AS d FROM returns WHERE order_item_id = $1`, [legacy])).rows[0];
    expect(mergedReturn).toMatchObject({ d: '2026-08-20', is_received: true, return_result: 'sellable', reverse_logistics_tracking_id: 'AWB123456789' });
    expect(mergedReturn.return_id).toMatch(/^mre_/);
    expect((await client.query(`SELECT return_id, return_status FROM returns WHERE order_item_id = $1`, [newer])).rows[0]).toEqual({ return_id: 'LEGACY-NEW', return_status: 'approved' });

    // nothing changed -> nothing is written
    expect(await refresh([s, legacy, newer])).toMatchObject({ ordersProjected: 0, returnsProjected: 0 });
    // a later cancellation event changes only the status
    await seedOrderEvent(client, { suborder_no: s, credit_status: 'CANCELLED', event_date: '2026-08-14', sku: 'SKU-P' });
    expect(await refresh([s])).toMatchObject({ ordersProjected: 1, returnsProjected: 0 });
    expect((await client.query(`SELECT orders_status, qty FROM orders WHERE order_item_id = $1`, [s])).rows[0]).toEqual({ orders_status: 'Cancelled', qty: 2 });
  });

  it('keeps two accounts that share a suborder number apart', async () => {
    const s = sub(71);
    await seedOrderEvent(client, { suborder_no: s, seller_account: ACCOUNT, quantity: 1 });
    await seedPosting(client, { suborder_no: s, seller_account: ACCOUNT, transaction_id: 'TA', sale_amount: '100' });
    await seedOrderEvent(client, { suborder_no: s, seller_account: OTHER, quantity: 3, credit_status: 'CANCELLED' });
    await seedPosting(client, { suborder_no: s, seller_account: OTHER, transaction_id: 'TA', sale_amount: '900' });
    await refresh([s], ACCOUNT);
    await refresh([s], OTHER);
    const a = await rollupOf(s, ACCOUNT);
    const b = await rollupOf(s, OTHER);
    expect([n(a.gross_credited_sale), n(b.gross_credited_sale)]).toEqual([100, 900]);
    expect([a.lifecycle_status, b.lifecycle_status, a.original_qty, b.original_qty]).toEqual(['Delivered', 'Cancelled', 1, 3]);
    expect((await client.query(`SELECT seller_account, qty FROM orders WHERE order_item_id = $1 ORDER BY seller_account`, [s])).rows)
      .toEqual([{ seller_account: ACCOUNT, qty: 1 }, { seller_account: OTHER, qty: 3 }]);
    // refreshing one account never touches the other's rows
    const before = (await client.query(`SELECT updated_at FROM meesho_suborder_rollup WHERE seller_account = $1 AND suborder_no = $2`, [OTHER, s])).rows[0];
    await refresh([s], ACCOUNT);
    expect((await client.query(`SELECT updated_at FROM meesho_suborder_rollup WHERE seller_account = $1 AND suborder_no = $2`, [OTHER, s])).rows[0]).toEqual(before);
  });

  it('rebuilds the whole account to exactly what the keyed refreshes produced', async () => {
    const snapshot = async () => (await client.query(
      `SELECT to_jsonb(r) - 'updated_at' AS row FROM meesho_suborder_rollup r ORDER BY seller_account, suborder_no`,
    )).rows.map(row => row.row);
    await refresh(null, ACCOUNT);
    await refresh(null, OTHER);
    const keyed = await snapshot();
    expect(keyed.length).toBeGreaterThan(10);
    const result = await inTransaction(db.scoped, c => rebuildMeeshoAccount(c, ACCOUNT));
    expect(result.rollupRows).toBeGreaterThan(10);
    expect(await snapshot()).toEqual(keyed);
    expect(await inTransaction(db.scoped, c => refreshMeeshoDerived(c, { account: ACCOUNT, keys: [] }))).toMatchObject({ suborders: 0, rollupRows: 0 });
  });

  it('has one rollup column per table column, in table order', async () => {
    const { rows } = await client.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'meesho_suborder_rollup' ORDER BY ordinal_position`,
    );
    expect(MEESHO_ROLLUP_COLUMNS).toEqual(rows.map(row => row.column_name));
  });

  it('rejects a missing account and a non-array key list', async () => {
    await expect(refresh(null, '')).rejects.toThrow(/seller account/);
    await expect(inTransaction(db.scoped, c => refreshMeeshoDerived(c, { account: ACCOUNT, keys: 'x' }))).rejects.toThrow(/array/);
  });
});

// The frozen text of ORDER_SETTLEMENT_TOTALS_SELECT before fees were summed signed: kept to show what changed.
const LEGACY_TOTALS_SELECT = `
  SELECT
    order_item_id,
    SUM(bank_settlement)                                             AS net_bank,
    SUM(CASE WHEN bank_settlement < 0 THEN ABS(bank_settlement) ELSE 0 END) AS negative_bank_amount,
    SUM(CASE WHEN refund < 0 THEN ABS(refund) ELSE 0 END)           AS refund_amount,
    MIN(payment_date)                                               AS payment_date,
    COUNT(*)                                                        AS row_count,
    COUNT(CASE WHEN refund < 0 THEN 1 END)                          AS refund_count,
    COUNT(CASE WHEN bank_settlement > 0 THEN 1 END)                 AS settled_row_count,
    SUM(CASE WHEN bank_settlement > 0 THEN ABS(COALESCE(commission,0))       ELSE 0 END) AS commission,
    SUM(CASE WHEN bank_settlement > 0 THEN ABS(COALESCE(fixed_fee,0))        ELSE 0 END) AS fixed_fee,
    SUM(CASE WHEN bank_settlement > 0 THEN ABS(COALESCE(collection_fee,0))   ELSE 0 END) AS collection_fee,
    SUM(CASE WHEN bank_settlement > 0 THEN ABS(COALESCE(pick_pack_fee,0))    ELSE 0 END) AS pick_pack_fee,
    SUM(CASE WHEN bank_settlement > 0 THEN ABS(COALESCE(shipping_fee,0))     ELSE 0 END) AS shipping_fee,
    SUM(ABS(COALESCE(reverse_shipping,0)))                                               AS reverse_shipping,
    SUM(CASE WHEN bank_settlement > 0 THEN ABS(COALESCE(franchise_fee,0))    ELSE 0 END) AS franchise_fee,
    SUM(CASE WHEN bank_settlement > 0 THEN ABS(COALESCE(tcs,0))              ELSE 0 END) AS tcs,
    SUM(CASE WHEN bank_settlement > 0 THEN ABS(COALESCE(tds,0))              ELSE 0 END) AS tds,
    SUM(CASE WHEN bank_settlement > 0 THEN ABS(COALESCE(gst_on_mp_fees,0))   ELSE 0 END) AS gst_on_mp_fees,
    SUM(CASE WHEN bank_settlement > 0 THEN ABS(COALESCE(reverse_shipping,0)) ELSE 0 END) AS settled_reverse_shipping,
    SUM(CASE WHEN bank_settlement > 0 THEN ABS(COALESCE(protection_fund,0))  ELSE 0 END) AS settled_protection_fund,
    COALESCE(MAX(CASE WHEN bank_settlement > 0 THEN sale_amount + CASE WHEN marketplace = 'flipkart' THEN COALESCE(total_offer_amount,0) + COALESCE(my_share,0) ELSE 0 END END), 0) AS settled_sale_amount,
    MAX(CASE WHEN bank_settlement > 0 THEN quantity END)                 AS settled_quantity,
    0::numeric AS other_fee
  FROM unified_settlements
  WHERE order_item_id IS NOT NULL
  GROUP BY order_item_id
`;

// The 69 columns (and types) of unified_settlements that every marketplace branch must produce, in order. CREATE OR REPLACE VIEW
// cannot change a column type, so a drift here would silently keep the old view in production.
const VIEW_COLUMNS = `neft_id:text neft_type:text payment_date:date bank_settlement:numeric input_gst_tcs:numeric income_tax_credits:numeric order_id:text
order_item_id:text sale_amount:numeric total_offer_amount:numeric my_share:numeric customer_addons:numeric marketplace_fee:numeric taxes:numeric
offer_adjustments:numeric protection_fund:numeric refund:numeric tier:text commission_rate:numeric commission:numeric fixed_fee:numeric collection_fee:numeric
pick_pack_fee:numeric shipping_fee:numeric reverse_shipping:numeric no_cost_emi_fee:numeric installation_fee:numeric tech_visit_fee:numeric
uninstallation_fee:numeric customer_addon_recovery:numeric franchise_fee:numeric shopsy_marketing_fee:numeric cancellation_fee:numeric tcs:numeric tds:numeric
gst_on_mp_fees:numeric mp_other_fee:numeric offer_amount_discount_mp:text item_gst_rate:numeric discount_mp_fees:numeric gst_on_discount:numeric
total_discount_mp_fee:numeric offer_adjustment_detail:text dead_weight:numeric dimensions:text volumetric_weight:numeric chargeable_weight_source:text
chargeable_weight_type:text chargeable_weight_slab:text shipping_zone:text order_date:date dispatch_date:date fulfilment_type:text seller_sku:text
quantity:bigint product_sub_category:text additional_info:text return_type:text shopsy_order:text item_return_status:text invoice_id:text invoice_date:date
marketplace:text uploaded_at:timestamptz spf_received:boolean spf_received_date:date spf_received_amount:numeric spf_received_neft_id:text
seller_account:text`.split(/\s+/);

describe.skipIf(!url)('Meesho unified_settlements branch and settlement totals (PostgreSQL)', () => {
  let db;
  let client;
  const OTHER_ACCOUNT = 'meesho_b';

  const view = async where => (await client.query(
    `SELECT *, payment_date::text AS payment_text, order_date::text AS order_text FROM unified_settlements WHERE ${where} ORDER BY neft_id, order_item_id, seller_account`,
  )).rows;
  const totals = async (relation = 'unified_settlements', sql = ORDER_SETTLEMENT_TOTALS_SELECT) => (await client.query(
    `SELECT * FROM (${sql.replace('FROM unified_settlements', `FROM ${relation}`)}) t ORDER BY order_item_id`,
  )).rows;
  const byItem = rows => Object.fromEntries(rows.map(row => [row.order_item_id, row]));
  // numeric columns come back as strings with the source scale; compare their values
  const values = (row, ...names) => names.map(name => (row[name] === null ? null : Number(row[name])));
  // node-pg builds a DATE at local midnight; read it back with local getters
  const dayOf = date => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

  beforeAll(async () => {
    db = await openMeeshoScratch(url, 'meesho_view');
    client = db.client;
    await client.query(`CREATE VIEW unified_settlements AS ${meeshoSettlementUnifiedSelect()}`);
  });
  afterAll(async () => { if (db) await db.close(); });

  it('has the 69 unified_settlements columns and types', async () => {
    const { rows } = await client.query(
      `SELECT a.attname || ':' || replace(format_type(a.atttypid, a.atttypmod), 'timestamp with time zone', 'timestamptz') AS col FROM pg_attribute a
       WHERE a.attrelid = 'unified_settlements'::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
    );
    expect(rows.map(row => row.col)).toEqual(VIEW_COLUMNS);
    expect(VIEW_COLUMNS).toHaveLength(69);
  });

  it('emits one signed row per posting, so nothing nets away', async () => {
    const a = sub(81);
    await seedOrderEvent(client, { suborder_no: a, event_date: '2026-08-02' });
    // sale credited, then an RTO that refunds it and charges return shipping, then a claim
    await seedPosting(client, { suborder_no: a, transaction_id: 'V1', payment_date: '2026-08-05', dispatch_date: '2026-08-03', live_order_status: 'Shipped', quantity: 2,
      sale_amount: '400', commission_fee: '-40', gold_platform_fee: '-8', mall_platform_fee: '-2', revenue_fixed_fee: '-5', revenue_warehousing_fee: '-3', shipping_charge: '-10',
      net_other_support_service_charge: '-1', tcs: '-4', tds: '-4' });
    await seedPosting(client, { suborder_no: a, transaction_id: 'V2', payment_date: '2026-08-15', live_order_status: 'RTO', sale_return_amount: '-400', return_shipping_charge: '-80', return_premium: '-6', return_premium_reversal: '1' });
    await seedPosting(client, { suborder_no: a, transaction_id: 'V3', payment_date: '2026-08-25', live_order_status: 'RTO', claims: '100', compensation: '7', recovery: '-3' });
    await inTransaction(db.scoped, c => refreshMeeshoDerived(c, { account: ACCOUNT, keys: [a] }));

    const rows = await view(`order_item_id = '${a}'`);
    expect(rows.map(row => row.neft_id)).toEqual(['V1', 'V2', 'V3']);
    const [v1, v2, v3] = rows;
    expect(v1).toMatchObject({
      marketplace: 'meesho', seller_account: ACCOUNT, order_id: a.split('_')[0], payment_text: '2026-08-05', order_text: '2026-08-02', seller_sku: 'SKU-1', item_return_status: 'Shipped',
      return_type: null, spf_received: false,
    });
    expect(v1.quantity).toBe('2');
    expect(values(v1, 'bank_settlement', 'sale_amount', 'refund', 'spf_received_amount')).toEqual([323, 400, 0, 0]);
    // charges are positive, credits negative: commission = -(W+X+Y), fixed = -(R+Z), warehousing = -(S+AA), other = -(T+U+AC+AG+AE+AF)
    expect(values(v1, 'commission', 'fixed_fee', 'pick_pack_fee', 'shipping_fee', 'tcs', 'tds', 'mp_other_fee', 'reverse_shipping')).toEqual([50, 5, 3, 10, 4, 4, 1, 0]);
    expect(v2).toMatchObject({ return_type: 'RTO' });
    expect(values(v2, 'refund', 'reverse_shipping', 'mp_other_fee', 'bank_settlement')).toEqual([-400, 80, 5, -485]);
    expect(v3).toMatchObject({ spf_received: true, spf_received_neft_id: 'V3' });
    expect(values(v3, 'spf_received_amount', 'bank_settlement')).toEqual([100, 104]);
    expect(dayOf(v3.spf_received_date)).toBe('2026-08-25');
  });

  it('reconciles every posting: sale + refund - charges + claims + compensation + recovery = settlement (a formula residual shows in the row)', async () => {
    const a = sub(82);
    await seedOrderEvent(client, { suborder_no: a });
    // deduction_fixed_fee is outside the printed formula; the export's N already includes it, so the residual carries it
    await seedPosting(client, { suborder_no: a, transaction_id: 'V4', sale_amount: '100', shipping_charge: '-10', deduction_fixed_fee: '-3', final_settlement_amount: '87' });
    await seedPosting(client, { suborder_no: a, transaction_id: 'V5', payment_date: '2026-08-04', sale_amount: '50', commission_fee: '-5', tcs: '-1', claims: '2', compensation: '1', recovery: '-1' });
    const { rows } = await client.query(`
      SELECT u.neft_id, u.bank_settlement
             - (u.sale_amount + u.refund - (u.commission + u.fixed_fee + u.pick_pack_fee + u.shipping_fee + u.reverse_shipping + u.tcs + u.tds + u.gst_on_mp_fees + u.mp_other_fee
                + u.collection_fee + u.franchise_fee) + u.spf_received_amount + COALESCE(p.compensation, 0) + COALESCE(p.recovery, 0)) AS gap, p.settlement_residual
      FROM unified_settlements u
      JOIN meesho_payment_postings p ON p.seller_account = u.seller_account AND p.transaction_id = u.neft_id AND p.suborder_no = u.order_item_id
      WHERE u.order_item_id = $1 ORDER BY u.neft_id`, [a]);
    expect(rows.map(row => [row.neft_id, Number(row.gap), Number(row.settlement_residual)])).toEqual([['V4', 0, -3], ['V5', 0, 0]]);
  });

  it('keeps legacy rows until a native posting supersedes them, and scopes their order join to the default account', async () => {
    const live = sub(83);
    const superseded = sub(84);
    await client.query(
      `INSERT INTO meesho_settlement_items (settlement_id, payment_date, order_item_id, sku, transaction_type, bank_settlement, sale_amount, commission_fee, fixed_fee, claims)
       VALUES ('L1', '2026-07-05', $1, 'OLD-SKU', 'Order', 120, 150, -20, -5, 0), ('L2', '2026-07-06', $2, 'OLD-SKU', 'Return', -50, 80, 0, 0, 25)`, [live, superseded],
    );
    // two orders rows share the suborder number: only the default account's may be joined to the legacy row
    await client.query(`INSERT INTO orders (order_item_id, order_id, marketplace, seller_account, qty, order_date, sku) VALUES ($1, 'PO-DEFAULT', 'meesho', $2, 3, '2026-06-30', 'OLD-SKU'), ($1, 'PO-OTHER', 'meesho', $3, 9, '2026-06-01', 'X')`, [live, ACCOUNT, OTHER_ACCOUNT]);
    let rows = await view(`order_item_id IN ('${live}', '${superseded}')`);
    expect(rows).toHaveLength(2);
    const legacyLive = rows.find(row => row.order_item_id === live);
    expect(legacyLive).toMatchObject({ neft_id: 'L1', order_id: 'PO-DEFAULT', quantity: '3', seller_account: ACCOUNT, order_text: '2026-06-30' });
    expect(values(legacyLive, 'commission', 'fixed_fee')).toEqual([20, 5]); // legacy mapping: ABS of the stored value
    expect(rows.find(row => row.order_item_id === superseded)).toMatchObject({ return_type: 'Customer Return' });
    expect(values(rows.find(row => row.order_item_id === superseded), 'spf_received_amount')).toEqual([25]);

    // the matching native posting (same settlement id + suborder, default account) hides the legacy row; another account's does not
    await seedPosting(client, { suborder_no: superseded, transaction_id: 'L2', payment_date: '2026-07-06', sale_amount: '80', sale_return_amount: '-80' });
    await seedPosting(client, { seller_account: OTHER_ACCOUNT, suborder_no: live, transaction_id: 'L1', payment_date: '2026-07-05', sale_amount: '1' });
    rows = await view(`order_item_id IN ('${live}', '${superseded}')`);
    expect(rows.map(row => [row.neft_id, row.order_item_id === live ? 'live' : 'superseded', row.seller_account])).toEqual([
      ['L1', 'live', ACCOUNT], ['L1', 'live', OTHER_ACCOUNT], ['L2', 'superseded', ACCOUNT],
    ]);
    // the surviving L2 row is the native one (signed refund), not the legacy one
    expect(values(rows.find(row => row.neft_id === 'L2'), 'refund', 'spf_received_amount')).toEqual([-80, 0]);
  });

  it('sums Meesho totals signed, keeps the fees of a zero-bank row, takes the refund from the explicit return amount only', async () => {
    const s = sub(85);
    await seedOrderEvent(client, { suborder_no: s });
    // posting 1 nets to ZERO bank but carries 100 of charges; posting 2 is an RTO row (negative bank) with return shipping and a fee credit
    await seedPosting(client, { suborder_no: s, transaction_id: 'W1', payment_date: '2026-08-05', quantity: 2, sale_amount: '100', commission_fee: '-86', shipping_charge: '-10', tcs: '-2', tds: '-2' });
    await seedPosting(client, { suborder_no: s, transaction_id: 'W2', payment_date: '2026-08-12', sale_return_amount: '-100', return_shipping_charge: '-30', commission_fee: '4' });
    // a negative-bank row without any refund cell: the bank sign must not invent a refund
    await seedPosting(client, { suborder_no: s, transaction_id: 'W3', payment_date: '2026-08-20', recovery: '-9' });
    const row = byItem(await totals())[s];
    expect(row).toMatchObject({ row_count: '3', settled_row_count: '3', refund_count: '1' });
    expect(values(row, 'refund_amount', 'net_bank', 'negative_bank_amount')).toEqual([100, -135, 135]);
    // commission = 86 charged, then 4 credited; reverse shipping signed (30); tcs/tds charged even though the row's bank amount is zero
    expect(values(row, 'commission', 'shipping_fee', 'reverse_shipping', 'settled_reverse_shipping', 'tcs', 'tds', 'fixed_fee', 'gst_on_mp_fees'))
      .toEqual([82, 10, 30, 30, 2, 2, 0, 0]);
    expect(values(row, 'settled_sale_amount', 'settled_quantity')).toEqual([100, 2]); // MAX over rows with a positive sale, not SUM
    expect(dayOf(row.payment_date)).toBe('2026-08-05');
  });

  it('sums Flipkart, Myntra and Amazon signed, so a reversal takes off', async () => {
    await client.query(`
      CREATE TABLE us_mixed (
        order_item_id TEXT, marketplace TEXT, bank_settlement NUMERIC, refund NUMERIC, payment_date DATE, commission NUMERIC, fixed_fee NUMERIC,
        collection_fee NUMERIC, pick_pack_fee NUMERIC, shipping_fee NUMERIC, reverse_shipping NUMERIC, franchise_fee NUMERIC, tcs NUMERIC, tds NUMERIC,
        gst_on_mp_fees NUMERIC, protection_fund NUMERIC, sale_amount NUMERIC, quantity BIGINT,
        total_offer_amount NUMERIC, my_share NUMERIC, marketplace_fee NUMERIC, seller_account TEXT)`);
    const cols = '(order_item_id, marketplace, bank_settlement, refund, payment_date, commission, fixed_fee, collection_fee, pick_pack_fee, shipping_fee, reverse_shipping, franchise_fee, tcs, tds, gst_on_mp_fees, protection_fund, sale_amount, quantity)';
    await client.query(`INSERT INTO us_mixed ${cols} VALUES
      ('OD1', 'flipkart', 800, 0,    '2026-08-01', -100, -10, -5, 0, -20, 0,   -3, -8, -2, -18, 0, 1000, 1),
      ('OD1', 'flipkart', -200, -300, '2026-08-09', 30, 0, 0, 0, 0, -45, 0, 0, 0, 0, -12, 1000, 1),
      ('OD2', 'flipkart', 0, 0,       '2026-08-02', -50, -5, 0, 0, -9, -7, 0, -2, -1, -3, 0, 500, 1),
      ('MYN1', 'myntra', 640, 0,      '2026-08-03', 70, 0, 0, 4, 11, 0, 0, 6, 3, 0, 0, 900, 1),
      ('MYN1', 'myntra', -150, -900,  '2026-08-20', -70, 0, 0, 0, 0, 60, 0, -6, -3, 0, 0, 900, 1),
      ('AMZ1', 'amazon', 300, 0,      '2026-08-04', 25, 5, 0, 3, 0, 0, 0, 0, 0, 0, 0, 450, 2),
      ('AMZ1', 'amazon', -90, -90,    '2026-08-05', -15, 0, 0, 0, 0, 14, 0, 0, 0, 0, 0, NULL, NULL)`);
    // Marketplace Fee is the sum of the fee columns; OD1's sale also carries a ₹2 add-on recovery that no stored column holds.
    await client.query(`UPDATE us_mixed SET marketplace_fee = commission + fixed_fee + collection_fee + pick_pack_fee + shipping_fee + reverse_shipping
      + franchise_fee - CASE WHEN order_item_id = 'OD1' AND bank_settlement > 0 THEN 2 ELSE 0 END`);
    const old = byItem(await totals('us_mixed', LEGACY_TOTALS_SELECT));
    const now = byItem(await totals('us_mixed'));
    expect(Object.keys(now)).toEqual(Object.keys(old));
    expect(now.MYN1).toMatchObject({ order_scope: 'myntra_vb', commission: '0', tcs: '0', tds: '0', shipping_fee: '11', pick_pack_fee: '4', reverse_shipping: '60', other_fee: '0' });
    expect(now.AMZ1).toMatchObject({ order_scope: 'amazon', commission: '10', fixed_fee: '5', reverse_shipping: '14' });
    expect(old.OD1).toMatchObject({ commission: '100', refund_amount: '300', settled_row_count: '1', reverse_shipping: '45', settled_reverse_shipping: '0' });
    // Flipkart: the ₹30 commission reversal is a credit, not a second charge, and unpaid rows keep their fees.
    expect(now.OD1).toMatchObject({ commission: '70', reverse_shipping: '45', fixed_fee: '10', gst_on_mp_fees: '18', other_fee: '2', refund_amount: '300' });
    expect(now.OD2).toMatchObject({ commission: '50', shipping_fee: '9', gst_on_mp_fees: '3', settled_row_count: '0', other_fee: '0' });

    // adding Meesho rows to the same relation changes only Meesho's own order
    await client.query(`INSERT INTO us_mixed (seller_account, ${cols.slice(1)} VALUES ('default', 'MS1', 'meesho', 0, 0, '2026-08-06', 86, 0, 0, 0, 10, 0, 0, 2, 2, 0, 0, 100, 1)`);
    const mixed = byItem(await totals('us_mixed'));
    expect({ ...mixed, MS1: undefined }).toEqual({ ...now, MS1: undefined });
    expect(mixed.MS1).toMatchObject({ commission: '86', shipping_fee: '10', tcs: '2', settled_row_count: '1', settled_sale_amount: '100' });
    expect(byItem(await totals('us_mixed', LEGACY_TOTALS_SELECT)).MS1).toMatchObject({ commission: '0', settled_row_count: '0', settled_sale_amount: '0' });
  });
});
