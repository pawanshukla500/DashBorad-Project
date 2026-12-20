// /api/meesho reporting API on real PostgreSQL: summary, suborders, transactions, non-order, linkage, export.
// Runs only against the loopback ratecard_fixture database (RATECARD_TEST_DATABASE_URL), in an isolated schema that is dropped
// afterwards. All ids and amounts are synthetic. The generic tables are stand-ins; the Meesho tables are the real DDL.
import express from 'express';
import XLSX from 'xlsx';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ pool: null }));
vi.mock('../db/index.js', async importOriginal => ({
  ...(await importOriginal()),
  isDbConfigured: async () => true,
  getPool: () => state.pool,
}));

const { default: router } = await import('../routes/meeshoReconcile.js');
const { refreshMeeshoDerived } = await import('../services/meesho/rollup.js');
const { invalidateReportCache } = await import('../services/reportCache.js');
const { MEESHO_ROLLUP_COLUMNS } = await import('../services/meesho/rollup.js');
const { inTransaction, insertRow, openMeeshoScratch, seedOrderEvent, seedPosting, seedReturnEvent, sub } = await import('./helpers/meeshoPgSeed.js');

const url = process.env.RATECARD_TEST_DATABASE_URL;
const OTHER = 'meesho_b';

describe.skipIf(!url)('/api/meesho reports (PostgreSQL)', () => {
  let db;
  let server;
  let base;

  const get = async (path, { role = 'viewer', raw = false } = {}) => {
    invalidateReportCache();
    const response = await fetch(`${base}/api/meesho${path}`, { headers: { 'x-role': role } });
    return raw ? response : { status: response.status, body: await response.json(), headers: response.headers };
  };
  const ok = async (path, options) => {
    const result = await get(path, options);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    return result.body;
  };

  beforeAll(async () => {
    db = await openMeeshoScratch(url, 'meesho_rep');
    state.pool = db.scoped;
    const c = db.client;

    // S1: delivered x2, two customer returns, three postings over three transactions (sale, refund + return shipping, claim)
    await seedOrderEvent(c, { suborder_no: sub(1), event_date: '2026-08-02', quantity: 2, discounted_price: '100', sku: 'SKU-1' });
    await seedReturnEvent(c, { suborder_no: sub(1), return_created_date: '2026-08-20', subtype: 'FIRST_RET', returned_qty: 1 });
    await seedReturnEvent(c, { suborder_no: sub(1), return_created_date: '2026-08-22', subtype: 'SECOND_RET', returned_qty: 1 });
    await seedPosting(c, { suborder_no: sub(1), transaction_id: 'T1', payment_date: '2026-08-05', sale_amount: '200', shipping_charge: '-10', tcs: '-2', tds: '-2' });
    await seedPosting(c, { suborder_no: sub(1), transaction_id: 'T2', payment_date: '2026-08-25', live_order_status: 'Return', sale_return_amount: '-200', return_shipping_charge: '-50' });
    await seedPosting(c, { suborder_no: sub(1), transaction_id: 'T3', payment_date: '2026-09-02', live_order_status: 'Return', claims: '40' });
    // S2: delivered, one positive posting
    await seedOrderEvent(c, { suborder_no: sub(2), event_date: '2026-08-03', discounted_price: '400', sku: 'SKU-2' });
    await seedPosting(c, { suborder_no: sub(2), transaction_id: 'T1', payment_date: '2026-08-05', sale_amount: '400', commission_fee: '-40', shipping_charge: '-10', tcs: '-4', tds: '-4', supplier_sku: 'SKU-2' });
    // S3: cancelled, nothing else
    await seedOrderEvent(c, { suborder_no: sub(3), event_date: '2026-08-04', credit_status: 'CANCELLED', discounted_price: '50', sku: 'SKU-3' });
    // S4: RTO with a courier return and two postings
    await seedOrderEvent(c, { suborder_no: sub(4), event_date: '2026-08-10', credit_status: 'RTO_COMPLETE', discounted_price: '300', sku: 'SKU-4' });
    await seedReturnEvent(c, { suborder_no: sub(4), return_type: 'courier_return', subtype: 'FORWARD_RTO', return_created_date: '2026-08-12', awb_raw: 'AWB-S4', awb_display: 'AWB-S4', sku: 'SKU-4' });
    await seedPosting(c, { suborder_no: sub(4), transaction_id: 'T2', payment_date: '2026-08-25', sale_amount: '300', shipping_charge: '-10', supplier_sku: 'SKU-4' });
    await seedPosting(c, { suborder_no: sub(4), transaction_id: 'T3', payment_date: '2026-09-02', live_order_status: 'RTO', sale_return_amount: '-300', return_shipping_charge: '-80', supplier_sku: 'SKU-4' });
    // S5: payment only
    await seedPosting(c, { suborder_no: sub(5), transaction_id: 'T3', payment_date: '2026-09-02', sale_amount: '500', shipping_charge: '-10', supplier_sku: 'SKU-5' });
    // S6: return only
    await seedReturnEvent(c, { suborder_no: sub(6), return_created_date: '2026-08-28', sku: 'SKU-6' });
    // S7: delivered x3, both return types
    await seedOrderEvent(c, { suborder_no: sub(7), event_date: '2026-08-15', quantity: 3, discounted_price: '50', sku: 'SKU-7' });
    await seedReturnEvent(c, { suborder_no: sub(7), return_created_date: '2026-08-25', returned_qty: 1, sku: 'SKU-7' });
    await seedReturnEvent(c, { suborder_no: sub(7), return_type: 'courier_return', subtype: 'FORWARD_RTO', return_created_date: '2026-08-26', returned_qty: 2, sku: 'SKU-7' });
    // S8: a posting that nets to zero but carries 100.00 of fees
    await seedOrderEvent(c, { suborder_no: sub(8), event_date: '2026-08-16', discounted_price: '100', sku: 'SKU-8' });
    await seedPosting(c, { suborder_no: sub(8), transaction_id: 'T4', payment_date: '2026-09-10', sale_amount: '100', commission_fee: '-86', shipping_charge: '-10', tcs: '-2', tds: '-2', supplier_sku: 'SKU-8' });
    // Same suborder number under a second account must stay apart.
    await seedOrderEvent(c, { seller_account: OTHER, suborder_no: sub(2), event_date: '2026-08-03', credit_status: 'CANCELLED', quantity: 5, discounted_price: '10' });
    await seedPosting(c, { seller_account: OTHER, suborder_no: sub(2), transaction_id: 'T1', payment_date: '2026-08-05', sale_amount: '999' });

    // Non-order lines
    const fp = { row_fingerprint: 'fp' };
    await insertRow(c, 'meesho_ads_cost', { ...fp, deduction_duration: '2026-08', deduction_date: '2026-08-31', campaign_id: 'C1', ad_cost: '-85.17', gst: '-15.33', total_ads_cost: '-100.5' });
    await insertRow(c, 'meesho_ads_cost', { ...fp, deduction_duration: '2026-09', deduction_date: '2026-09-30', campaign_id: 'C2', ad_cost: '-42.58', gst: '-7.67', total_ads_cost: '-50.25' });
    await insertRow(c, 'meesho_referral_payments', { ...fp, reward_id: 'R1', payment_date: '2026-09-05', net_referral_amount: '20', taxes: '-2' });
    await insertRow(c, 'meesho_compensation_recovery', { ...fp, entry_date: '2026-08-20', program_name: 'Recovery', reason_hash: 'h1', reason: 'lost parcel', amount_incl_gst: '-30.5' });
    await insertRow(c, 'meesho_compensation_recovery', { ...fp, entry_date: '2026-09-15', program_name: 'Compensation', reason_hash: 'h2', reason: 'damaged', amount_incl_gst: '10' });

    // Import bookkeeping: two runs of one file count once; rejects of the account
    const job = async (sha, status, result) => (await c.query(
      `INSERT INTO meesho_import_jobs (seller_account, dataset, file_sha256, status, result, finished_at) VALUES ('default', 'orders', $1, $2, $3::jsonb, now() - ($4 || ' minutes')::interval) RETURNING job_id`,
      [sha, status, JSON.stringify(result), status === 'done' ? '5' : '10'],
    )).rows[0].job_id;
    const jobId = await job('sha-a', 'done', { sheets: { Sheet1: { dataRows: 7 } } });
    await job('sha-a', 'done', { sheets: { Sheet1: { dataRows: 7 } } });
    for (const kind of ['rejected', 'rejected', 'conflict']) await insertRow(c, 'meesho_import_rejects', { job_id: jobId, kind, reason: 'x' });

    // Legacy settlement rows: one superseded by the native posting T1/S2, one still live
    await insertRow(c, 'meesho_settlement_items', { settlement_id: 'T1', order_item_id: sub(2), bank_settlement: '342' });
    await insertRow(c, 'meesho_settlement_items', { settlement_id: 'OLD1', order_item_id: sub(9), bank_settlement: '10' });
    // Earlier versions of rows of S1 (revision count)
    await insertRow(c, 'meesho_source_revisions', { seller_account: 'default', entity: 'order_event', entity_key: `${sub(1)}|ek-old`, fingerprint: 'old' });
    await insertRow(c, 'meesho_source_revisions', { seller_account: 'default', entity: 'payment_posting', entity_key: `T1|${sub(1)}`, fingerprint: 'old' });

    for (const account of ['default', OTHER]) await inTransaction(db.scoped, client => refreshMeeshoDerived(client, { account, keys: null }));

    const app = express();
    app.use((req, res, next) => { req.user = { role: req.headers['x-role'] ?? 'viewer' }; next(); });
    app.use('/api/meesho', router);
    await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    if (db) await db.close();
  });

  it('summarises the account with exact counts and money strings, without multiplying children', async () => {
    const s = await ok('/summary');
    expect(s).toMatchObject({ account: 'default', basis: 'order', from: null, to: null, bankConfirmation: 'not_verified' });
    expect(s.cohort.suborders).toBe(8);
    expect(s.orders).toMatchObject({
      rawOrderRows: 7, orderEvents: 6, suborders: 6, parentOrders: 6, orderedUnits: 9, supplierOrderValue: '1200.00',
      lifecycle: { Delivered: 4, Cancelled: 1, RTO: 1, Exchange: 0, Lost: 0, Disposed: 0, CONFLICT: 0, Unknown: 0 },
    });
    expect(s.returns).toMatchObject({
      events: 6, customerReturnEvents: 4, courierReturnEvents: 2, returnedSuborders: 4, customerReturnSuborders: 3, courierReturnSuborders: 2,
      bothTypesSuborders: 1, returnEventQty: 7, returnedUnits: 7, returnedWithoutOrder: 1, eligibleSaleSuborders: 5, returnedEligibleSuborders: 3, returnRatePct: 60,
    });
    expect(s.payments).toMatchObject({
      postingCount: 8, transactionCount: 4, suborders: 5, paidPositive: 2, paidNegative: 2, paidZero: 1,
      grossSale: '1500.00', refundSigned: '-500.00', refundMagnitude: '500.00', netCredited: '1000.00', reportedSettlement: '718.00',
      calculatedSettlement: '718.00', settlementResidual: '0.00', residualPostings: 0,
      adjustments: { claims: '40.00', compensation: '0.00', recovery: '0.00' },
    });
    expect(s.payments.components).toMatchObject({ commission_fee: '-126.00', shipping_charge: '-50.00', return_shipping_charge: '-130.00', tcs: '-8.00', tds: '-8.00' });
    // Net charges: positive = charged. sale + refund - charges + claims = settlement.
    expect(s.payments.charges).toMatchObject({ commission: '126.00', shipping: '50.00', reverseShipping: '130.00', tcs: '8.00', tds: '8.00', fixedFee: '0.00', warehousing: '0.00', other: '0.00' });
    expect(s.nonOrder).toMatchObject({
      ads: { rows: 2, totalAdsCost: '-150.75' }, referral: { rows: 1, netReferralAmount: '20.00' }, platform: { rows: 2, net: '-20.50', compensation: '10.00', recovery: '-30.50' },
    });
    expect(s.bridge).toMatchObject({ provisional: true, orderSettlement: '718.00', ads: '-150.75', referralNet: '20.00', platformNet: '-20.50', total: '566.75', bankConfirmation: 'not_verified' });
  });

  it('applies the date range to the matching basis only', async () => {
    const order = await ok('/summary?basis=order&from=2026-08-01&to=2026-08-05');
    expect(order.cohort.suborders).toBe(3); // S1 (08-02), S2 (08-03), S3 (08-04)
    expect(order.orders).toMatchObject({ suborders: 3, orderedUnits: 4, rawOrderRows: null, lifecycle: { Delivered: 2, Cancelled: 1 } });
    expect(order.returns).toMatchObject({ events: 2, returnedSuborders: 1, eligibleSaleSuborders: 2, returnedEligibleSuborders: 1, returnRatePct: 50 });
    expect(order.payments).toMatchObject({ postingCount: 4, reportedSettlement: '318.00', grossSale: '600.00' });
    // Cash-dated account-level lines do not belong to an order cohort.
    expect(order.nonOrder).toBeNull();
    expect(order.bridge).toBeNull();

    const returns = await ok('/summary?basis=return&from=2026-08-24&to=2026-08-31');
    expect(returns.cohort.suborders).toBe(2); // S6 (08-28) and S7 (08-25, 08-26); S1's returns (08-20, 08-22) fall outside
    expect(returns.returns).toMatchObject({ events: 3, returnedSuborders: 2, customerReturnSuborders: 2, courierReturnSuborders: 1, bothTypesSuborders: 1 });

    const cash = await ok('/summary?basis=payment&from=2026-09-01&to=2026-09-30');
    expect(cash.payments).toMatchObject({
      postingCount: 4, transactionCount: 2, suborders: 4, paidPositive: 2, paidNegative: 1, paidZero: 1,
      grossSale: '600.00', refundSigned: '-300.00', reportedSettlement: '150.00',
    });
    expect(cash.nonOrder).toMatchObject({ ads: { totalAdsCost: '-50.25' }, referral: { netReferralAmount: '20.00' }, platform: { net: '10.00' } });
    expect(cash.bridge).toMatchObject({ orderSettlement: '150.00', total: '129.75' });
  });

  it('keeps accounts apart', async () => {
    const other = await ok(`/summary?seller_account=${OTHER}`);
    expect(other.cohort.suborders).toBe(1);
    expect(other.orders.lifecycle.Cancelled).toBe(1);
    expect(other.payments).toMatchObject({ postingCount: 1, grossSale: '999.00' });
    const detail = await ok(`/suborders/${sub(2)}?seller_account=${OTHER}`);
    expect(detail.rollup).toMatchObject({ seller_account: OTHER, original_qty: 5, lifecycle_status: 'Cancelled' });
    expect((await ok(`/suborders/${sub(2)}`)).rollup).toMatchObject({ seller_account: 'default', original_qty: 1, lifecycle_status: 'Delivered' });
  });

  it('lists suborders with pagination, sort, filters and a totals row', async () => {
    const all = await ok('/suborders?sort=suborder_no&dir=asc&pageSize=3&page=2');
    expect(all).toMatchObject({ total: 8, page: 2, pageSize: 3, sort: 'suborder_no' });
    expect(all.data.map(row => row.suborder_no)).toEqual([sub(4), sub(5), sub(6)]);
    expect(all.totals).toMatchObject({
      suborders: 8, ordered_units: 9, returned_units: 7, postings: 8, supplier_order_value: '1200.00', gross_credited_sale: '1500.00',
      signed_return_sale: '-500.00', net_credited_sale: '1000.00', final_settlement: '718.00',
    });
    // Dates are text, money is an exact string, one row per rollup key.
    const [first] = (await ok('/suborders?sort=suborder_no&dir=asc&pageSize=1')).data;
    expect(first).toMatchObject({ suborder_no: sub(1), first_order_date: '2026-08-02', first_payment_date: '2026-08-05', last_payment_date: '2026-09-02', gross_credited_sale: '200.00', final_settlement: '-24.00' });
    expect(Object.keys(first)).toEqual(MEESHO_ROLLUP_COLUMNS);

    const ids = async query => (await ok(`/suborders?sort=suborder_no&dir=asc&${query}`)).data.map(row => row.suborder_no);
    expect(await ids('lifecycle=Delivered')).toEqual([sub(1), sub(2), sub(7), sub(8)]);
    expect(await ids('lifecycle=none')).toEqual([sub(5), sub(6)]);
    expect(await ids('settlementClass=zero')).toEqual([sub(8)]);
    expect(await ids('settlementClass=positive,none')).toEqual([sub(2), sub(3), sub(5), sub(6), sub(7)]);
    expect(await ids('linkage=payment_only')).toEqual([sub(5)]);
    expect(await ids('returnType=both')).toEqual([sub(7)]);
    expect(await ids('returnType=courier_return')).toEqual([sub(4), sub(7)]);
    expect(await ids('returnType=none')).toEqual([sub(2), sub(3), sub(5), sub(8)]);
    expect(await ids(`q=${sub(4)}`)).toEqual([sub(4)]);
    expect(await ids(`q=${sub(4).split('_')[0]}`)).toEqual([sub(4)]);
    expect(await ids('q=AWB-S4')).toEqual([sub(4)]);
    expect(await ids('sku=SKU-2')).toEqual([sub(2)]);
    expect(await ids('transactionId=T2')).toEqual([sub(1), sub(4)]);
    expect(await ids('basis=payment&from=2026-09-10&to=2026-09-10')).toEqual([sub(8)]);
    expect(await ids('basis=return&from=2026-08-12&to=2026-08-12')).toEqual([sub(4)]);
    expect(await ids('basis=order&from=2026-08-15')).toEqual([sub(7), sub(8)]);
    const sorted = (await ok('/suborders?sort=final_settlement&dir=desc&pageSize=2')).data.map(row => row.suborder_no);
    expect(sorted).toEqual([sub(5), sub(2)]);
  });

  it('drills down into one suborder: rollup, events, postings with every component, revisions', async () => {
    const d = await ok(`/suborders/${sub(1)}`);
    expect(d.rollup).toMatchObject({ posting_count: 3, return_event_count: 2, order_event_count: 1, final_settlement: '-24.00' });
    expect(d.orderEvents).toHaveLength(1);
    expect(d.orderEvents[0]).toMatchObject({ event_date: '2026-08-02', quantity: 2, discounted_price: '100.00' });
    expect(d.returnEvents.map(event => event.return_created_date)).toEqual(['2026-08-20', '2026-08-22']);
    expect(d.postings.map(posting => [posting.transaction_id, posting.payment_date, posting.final_settlement_amount])).toEqual([
      ['T1', '2026-08-05', '186.00'], ['T2', '2026-08-25', '-250.00'], ['T3', '2026-09-02', '40.00'],
    ]);
    expect(d.postings[0]).toMatchObject({ order_datetime: '2026-07-30 01:19:29', shipping_charge: '-10.00', tcs: '-2.00', settlement_residual: '0.00', calculated_settlement: '186.00' });
    expect(d.revisions).toEqual({ total: 2, events: 1, postings: 1 });
    expect((await get(`/suborders/${sub(40)}`)).status).toBe(404);
    expect((await get('/suborders/bad%20id')).status).toBe(400);
  });

  it('lists transactions and one transaction with its postings', async () => {
    const list = await ok('/transactions');
    expect(list.data.map(row => [row.transaction_id, row.payment_date, row.posting_count, row.settlement])).toEqual([
      ['T4', '2026-09-10', 1, '0.00'], ['T3', '2026-09-02', 3, '150.00'], ['T2', '2026-08-25', 2, '40.00'], ['T1', '2026-08-05', 2, '528.00'],
    ]);
    expect(list.totals).toMatchObject({ transactions: 4, postings: 8, settlement: '718.00', gross_sale: '1500.00', refund: '-500.00' });
    expect((await ok('/transactions?from=2026-08-25&to=2026-09-02&sort=transaction_id&dir=asc')).data.map(row => row.transaction_id)).toEqual(['T2', 'T3']);
    expect((await ok('/transactions?q=T1')).total).toBe(1);

    const detail = await ok('/transactions/T3?pageSize=2&page=1');
    expect(detail).toMatchObject({ transactionId: 'T3', total: 3, page: 1, pageSize: 2 });
    expect(detail.transaction).toMatchObject({ payment_date: '2026-09-02', settlement: '150.00', gross_sale: '500.00', refund: '-300.00', claims: '40.00', return_shipping_charge: '-80.00' });
    expect(detail.postings.map(posting => posting.suborder_no)).toEqual([sub(1), sub(4)]);
    expect((await get('/transactions/NOPE')).status).toBe(404);
  });

  it('reports non-order lines with their own dates and the provisional bridge', async () => {
    const all = await ok('/non-order');
    expect(all.ads.map(row => [row.deduction_date, row.campaign_id, row.total_ads_cost])).toEqual([['2026-08-31', 'C1', '-100.50'], ['2026-09-30', 'C2', '-50.25']]);
    expect(all.referral[0]).toMatchObject({ reward_id: 'R1', payment_date: '2026-09-05', net_referral_amount: '20.00' });
    expect(all.platform.map(row => [row.entry_date, row.amount_incl_gst])).toEqual([['2026-08-20', '-30.50'], ['2026-09-15', '10.00']]);
    expect(all.totals.ads.totalAdsCost).toBe('-150.75');
    expect(all.bridge).toMatchObject({ provisional: true, total: '566.75', bankConfirmation: 'not_verified' });
    const september = await ok('/non-order?from=2026-09-01&to=2026-09-30');
    expect(september.bridge).toMatchObject({ orderSettlement: '150.00', total: '129.75' });
    expect(september.ads).toHaveLength(1);
  });

  it('reports exact linkage between the three sources', async () => {
    const l = await ok('/linkage');
    expect(l.sets).toEqual({ orders: 6, returns: 4, payment: 5, union: 8 });
    expect(l.intersections).toEqual({
      orderAndReturn: 3, orderAndPayment: 4, returnAndPayment: 2, allThree: 2, orderOnly: 1, returnOnly: 1, paymentOnly: 1,
      orderReturnOnly: 1, orderPaymentOnly: 2, returnPaymentOnly: 0,
    });
    expect(l.pending).toEqual({ ordersAwaitingPayment: 1, paymentsAwaitingOrder: 1, returnsAwaitingOrder: 1, returnsWithoutPayment: 2 });
    expect(l.periods).toEqual({
      orders: { from: '2026-08-02', to: '2026-08-16' }, returns: { from: '2026-08-12', to: '2026-08-28' }, payment: { from: '2026-08-05', to: '2026-09-10' },
      commonWindow: { from: '2026-08-12', to: '2026-08-16' },
    });
    expect(l.rejects.total).toEqual({ rejected: 2, conflict: 1, quarantine: 0 });
    expect(l.rejects.byDataset.orders).toEqual({ rejected: 2, conflict: 1, quarantine: 0 });
    expect(l.conflicts).toEqual({ statusConflicts: 0, ambiguousQuantity: 0, conflictingSourceRows: 1 });
    expect(l.legacy).toEqual({ unsupersededRows: 1 });
    expect(l.paymentFormula).toEqual({ postings: 8, residualPostings: 0, residualTotal: '0.00' });
    expect(l.crossAccountSuborders).toBe(1);
    expect((await ok(`/linkage?seller_account=${OTHER}`)).legacy).toEqual({ unsupersededRows: 0 });
  });

  it('exports a workbook with text ids, numeric money and a control-totals sheet, for analysts and above only', async () => {
    expect((await get('/export?sheet=postings', { role: 'viewer' })).status).toBe(403);
    const response = await get('/export?sheet=postings&from=2026-08-25&to=2026-09-02', { role: 'analyst', raw: true });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('spreadsheetml');
    expect(response.headers.get('content-disposition')).toMatch(/^attachment; filename="meesho_postings_default_\d{4}-\d{2}-\d{2}\.xlsx"$/);
    const book = XLSX.read(Buffer.from(await response.arrayBuffer()), { type: 'buffer' });
    expect(book.SheetNames).toEqual(['postings', 'Control totals']);
    const data = XLSX.utils.sheet_to_json(book.Sheets.postings, { header: 1, raw: true });
    const header = data[0];
    const rows = data.slice(1);
    expect(rows).toHaveLength(5); // T2 x2, T3 x3
    const cell = (row, name) => row[header.indexOf(name)];
    // identifiers stay text cells, money is numeric
    const sheet = book.Sheets.postings;
    const at = (rowIndex, name) => sheet[XLSX.utils.encode_cell({ r: rowIndex, c: header.indexOf(name) })];
    expect(at(1, 'suborder_no').t).toBe('s');
    expect(at(1, 'transaction_id').t).toBe('s');
    expect(at(1, 'final_settlement_amount').t).toBe('n');
    expect(typeof cell(rows[0], 'suborder_no')).toBe('string');
    expect(rows.map(row => cell(row, 'transaction_id')).sort()).toEqual(['T2', 'T2', 'T3', 'T3', 'T3']);
    expect(rows.reduce((total, row) => total + cell(row, 'final_settlement_amount'), 0)).toBeCloseTo(190, 8);

    const control = XLSX.utils.sheet_to_json(book.Sheets['Control totals'], { header: 1, raw: true });
    const lookup = Object.fromEntries(control.filter(row => row.length >= 2).map(row => [row[0], row[1]]));
    expect(lookup).toMatchObject({ Sheet: 'postings', 'Seller account': 'default', 'Date basis': 'payment_date', From: '2026-08-25', To: '2026-09-02', Rows: 5, final_settlement_amount: '190.00' });

    const suborders = XLSX.read(Buffer.from(await (await get('/export?sheet=suborders&lifecycle=Delivered', { role: 'operator', raw: true })).arrayBuffer()), { type: 'buffer' });
    const ids = XLSX.utils.sheet_to_json(suborders.Sheets.suborders, { header: 1, raw: true }).slice(1).map(row => row[1]);
    expect(ids).toEqual([sub(1), sub(2), sub(7), sub(8)]);
    expect(suborders.Sheets.suborders[XLSX.utils.encode_cell({ r: 1, c: 1 })].t).toBe('s');
    const suborderControl = Object.fromEntries(XLSX.utils.sheet_to_json(suborders.Sheets['Control totals'], { header: 1, raw: true }).filter(row => row.length >= 2).map(row => [row[0], row[1]]));
    expect(suborderControl).toMatchObject({ 'Date basis': 'order', Rows: 4, 'Filter lifecycle': 'Delivered' });

    for (const sheet of ['order_events', 'returns', 'ads', 'referral', 'platform']) {
      const book2 = XLSX.read(Buffer.from(await (await get(`/export?sheet=${sheet}`, { role: 'admin', raw: true })).arrayBuffer()), { type: 'buffer' });
      expect(book2.SheetNames).toEqual([sheet, 'Control totals']);
      expect(XLSX.utils.sheet_to_json(book2.Sheets[sheet], { header: 1 }).length).toBeGreaterThan(1);
    }
  });

  it('exports every row through more than one keyset batch', async () => {
    // 5,001 extra postings (EXPORT_BATCH = 5,000) for the other account, so the loop needs a second batch.
    const c = db.client;
    await c.query(`INSERT INTO meesho_suborders (seller_account, suborder_no) SELECT 'bulk', 'B' || g || '_1' FROM generate_series(1, 5001) g`);
    await c.query(`INSERT INTO meesho_transactions (seller_account, transaction_id, payment_date) VALUES ('bulk', 'BT', '2026-08-01')`);
    await c.query(`
      INSERT INTO meesho_payment_postings (seller_account, transaction_id, suborder_no, payment_date, final_settlement_amount, sale_amount, row_fingerprint)
      SELECT 'bulk', 'BT', 'B' || g || '_1', '2026-08-01', 1, 1, 'fp' FROM generate_series(1, 5001) g`);
    const response = await get('/export?sheet=postings&seller_account=bulk', { role: 'analyst', raw: true });
    expect(response.headers.get('x-row-count')).toBe('5001');
    const book = XLSX.read(Buffer.from(await response.arrayBuffer()), { type: 'buffer' });
    const data = XLSX.utils.sheet_to_json(book.Sheets.postings, { header: 1, raw: true });
    expect(data).toHaveLength(5002);
    expect(new Set(data.slice(1).map(row => row[data[0].indexOf('suborder_no')])).size).toBe(5001);
  });

  it('rejects malformed input with 400 and never a stack', async () => {
    for (const bad of [
      '/summary?seller_account=bad%20acct', '/summary?basis=weekly', '/summary?from=2026-13-01', '/summary?from=2026-09-02&to=2026-09-01',
      '/suborders?lifecycle=Nope', '/suborders?sort=drop_table', '/suborders?page=0', '/suborders?pageSize=abc', '/suborders?transactionId=a%27b',
      '/transactions?q=a%27b',
    ]) {
      const result = await get(bad);
      expect(result.status, bad).toBe(400);
      expect(Object.keys(result.body)).toEqual(['error']);
    }
    expect((await get('/export?sheet=nope', { role: 'analyst' })).status).toBe(400);
    expect((await get('/export?sheet=ads&lifecycle=Delivered', { role: 'analyst' })).status).toBe(400);
  });

  it('serves a repeat of an aggregate from the report cache', async () => {
    invalidateReportCache();
    const first = await fetch(`${base}/api/meesho/summary`);
    const second = await fetch(`${base}/api/meesho/summary`);
    expect(first.headers.get('x-report-cache')).toBe('MISS');
    expect(second.headers.get('x-report-cache')).toBe('HIT');
    expect(await second.json()).toEqual(await first.json());
  });
});
