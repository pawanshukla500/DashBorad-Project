// Meesho native import against real PostgreSQL: set-based merge, revisions, atomicity, gates, jobs.
// Runs only against the loopback ratecard_fixture database (RATECARD_TEST_DATABASE_URL), in an isolated schema that is
// dropped afterwards. Every id and amount is synthetic; each test uses its own seller account so tests cannot touch each other.
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openMeeshoScratch } from './helpers/meeshoPgSeed.js';
import { ingestMeeshoFile, MeeshoImportError, MEESHO_MERGE_LOCK_KEY } from '../services/meesho/ingest.js';
import {
  createJob, getJobProgress, listJobs, recoverMeeshoJobs, rejectsCsv, retryJob, runMeeshoJob,
} from '../services/meesho/jobs.js';
import { toUnits, PARSER_VERSION } from '../services/meesho/index.js';
import { waitForBackgroundJobs } from '../utils/backgroundJobs.js';
import {
  adsRow, compensationRow, orderRow, orderRows, paymentRow, paymentSheets, referralRow, returnRow, returnRows, sub, workbookBuffer,
} from './fixtures/meesho/builders.js';

const url = process.env.RATECARD_TEST_DATABASE_URL;
const noTotals = async () => {};
const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const ordersFile = (...rows) => workbookBuffer({ Sheet1: orderRows(...rows) });
const returnsFile = (...rows) => workbookBuffer({ Sheet1: returnRows(...rows) });
const paymentFile = (opts = {}) => workbookBuffer(paymentSheets(opts));

const SOURCE_TABLES = [
  'meesho_order_events', 'meesho_return_events', 'meesho_payment_postings', 'meesho_transactions', 'meesho_ads_cost',
  'meesho_referral_payments', 'meesho_compensation_recovery', 'meesho_suborders', 'meesho_source_revisions',
];

describe.skipIf(!url)('Meesho import (PostgreSQL)', () => {
  let scratch;
  let n = 0;
  const account = () => `acct_${++n}`;

  const ingest = (acct, dataset, buffer, extra = {}) => ingestMeeshoFile(scratch.scoped, {
    account: acct, dataset, buffer, fileName: `${dataset}.xlsx`, refreshTotals: noTotals, ...extra,
  });
  const q = async (sql, params = []) => (await scratch.client.query(sql, params)).rows;
  const count = async (table, acct, where = '') => Number((await q(`SELECT count(*) AS n FROM ${table} WHERE seller_account = $1 ${where}`, [acct]))[0].n);
  const makeJob = async (acct, dataset, buffer) => (await q(
    `INSERT INTO meesho_import_jobs (seller_account, dataset, file_sha256, parser_version, status) VALUES ($1, $2, $3, $4, 'processing') RETURNING job_id`,
    [acct, dataset, sha256(buffer), PARSER_VERSION],
  ))[0].job_id;
  const finishJob = jobId => q(`UPDATE meesho_import_jobs SET status = 'done', finished_at = now() WHERE job_id = $1`, [jobId]);
  const sheetTotal = s => s.inserted + s.updated + s.unchanged + s.duplicate + s.rejected + s.conflict;

  beforeAll(async () => {
    scratch = await openMeeshoScratch(url, 'meesho_ing');
    await scratch.client.query(`
      CREATE TABLE marketplace_accounts (marketplace TEXT NOT NULL, account_id TEXT NOT NULL, is_active BOOLEAN NOT NULL DEFAULT TRUE, PRIMARY KEY (marketplace, account_id));
      CREATE TABLE upload_log (id SERIAL PRIMARY KEY, data_type TEXT, filename TEXT, marketplace TEXT, rows_inserted INT, rows_updated INT, rows_skipped INT, status TEXT, error_msg TEXT);
      CREATE TABLE upload_skipped_rows (id SERIAL PRIMARY KEY, upload_log_id INT, row_num INT, skip_reason TEXT, raw_json TEXT);
      INSERT INTO marketplace_accounts (marketplace, account_id) VALUES ('meesho', 'default'), ('meesho', 'brand_a');
      INSERT INTO marketplace_accounts (marketplace, account_id, is_active) VALUES ('meesho', 'retired', FALSE);`);
  });
  afterAll(() => scratch?.close());

  describe('merge', () => {
    it('imports orders, and an exact repeat is a no-op (all unchanged, nothing revised)', async () => {
      const acct = account();
      const file = ordersFile(orderRow({ suborder: sub(1) }), orderRow({ suborder: sub(2), status: 'CANCELLED' }), orderRow({ suborder: sub(3) }));
      const first = await ingest(acct, 'orders', file);
      expect(first).toMatchObject({ finalStatus: 'done', merged: true, dataset: 'orders', account: acct });
      expect(first.sheets.Sheet1).toMatchObject({ dataRows: 3, inserted: 3, updated: 0, unchanged: 0, duplicate: 0, rejected: 0, conflict: 0, uniqueEntities: 3 });
      expect(await count('meesho_order_events', acct)).toBe(3);
      expect(await count('meesho_suborders', acct, 'AND has_order')).toBe(3);

      const again = await ingest(acct, 'orders', file);
      expect(again.sheets.Sheet1).toMatchObject({ dataRows: 3, inserted: 0, updated: 0, unchanged: 3 });
      expect(await count('meesho_order_events', acct)).toBe(3);
      expect(await count('meesho_order_events', acct, 'AND revision > 0')).toBe(0);
      expect(await count('meesho_source_revisions', acct)).toBe(0);
    });

    it('keeps one revised row with its history when a value changes under the same key, and an older replay changes nothing', async () => {
      const acct = account();
      const v1 = ordersFile(orderRow({ suborder: sub(1), qty: 1 }));
      const v2 = ordersFile(orderRow({ suborder: sub(1), qty: 2 }));
      await ingest(acct, 'orders', v1);

      const revised = await ingest(acct, 'orders', v2);
      expect(revised.sheets.Sheet1).toMatchObject({ inserted: 0, updated: 1, unchanged: 0 });
      let [row] = await q(`SELECT quantity, revision FROM meesho_order_events WHERE seller_account = $1`, [acct]);
      expect(row).toEqual({ quantity: 2, revision: 1 });
      const history = await q(`SELECT previous->>'quantity' AS quantity, entity FROM meesho_source_revisions WHERE seller_account = $1`, [acct]);
      expect(history).toEqual([{ quantity: '1', entity: 'order_event' }]);

      const replay = await ingest(acct, 'orders', v1); // the older file uploaded again
      expect(replay.sheets.Sheet1).toMatchObject({ inserted: 0, updated: 0, unchanged: 1 });
      expect(replay.counts.staleRows).toBe(1);
      expect(replay.warnings.some(w => w.code === 'stale_replay')).toBe(true);
      [row] = await q(`SELECT quantity, revision FROM meesho_order_events WHERE seller_account = $1`, [acct]);
      expect(row).toEqual({ quantity: 2, revision: 1 });

      const v3 = await ingest(acct, 'orders', ordersFile(orderRow({ suborder: sub(1), qty: 3 })));
      expect(v3.sheets.Sheet1.updated).toBe(1);
      expect((await ingest(acct, 'orders', v2)).sheets.Sheet1.unchanged).toBe(1); // v2 is history now too
      expect(await q(`SELECT quantity, revision FROM meesho_order_events WHERE seller_account = $1`, [acct])).toEqual([{ quantity: 3, revision: 2 }]);
    });

    it('counts exact in-file duplicates once and quarantines every variant of a conflicting key', async () => {
      const acct = account();
      const file = ordersFile(
        orderRow({ suborder: sub(1), qty: 1 }), // physical row 2 \
        orderRow({ suborder: sub(1), qty: 2 }), // physical row 3 / same key, different values
        orderRow({ suborder: sub(2) }), // row 4
        orderRow({ suborder: sub(2) }), // row 5: exact copy
        orderRow({ suborder: sub(3) }), // row 6
      );
      const jobId = await makeJob(acct, 'orders', file);
      const result = await ingest(acct, 'orders', file, { jobId });
      expect(result.sheets.Sheet1).toMatchObject({ dataRows: 5, inserted: 2, updated: 0, unchanged: 0, duplicate: 1, rejected: 0, conflict: 2 });
      expect(sheetTotal(result.sheets.Sheet1)).toBe(result.sheets.Sheet1.dataRows);
      expect(result).toMatchObject({ finalStatus: 'partial', incomplete: true });
      expect(await count('meesho_order_events', acct, `AND suborder_no = '${sub(1)}'`)).toBe(0); // neither variant was merged
      expect(await count('meesho_suborders', acct)).toBe(2);
      const rejects = await q(`SELECT row_no, kind, reason, raw FROM meesho_import_rejects WHERE job_id = $1 ORDER BY row_no`, [jobId]);
      expect(rejects.map(r => [r.row_no, r.kind, r.reason])).toEqual([[2, 'conflict', 'conflicting_duplicate_key'], [3, 'conflict', 'conflicting_duplicate_key']]);
      expect(rejects[0].raw[1]).toBe(sub(1));
    });

    it('refuses a row with a character PostgreSQL cannot store without failing the import, and keeps a clean copy for download', async () => {
      const acct = account();
      const file = ordersFile(orderRow({ suborder: sub(1) }), orderRow({ suborder: sub(2), product: 'Kurti\u0000Set' }), orderRow({ suborder: sub(3), sku: 'S\u0000' }));
      const jobId = await makeJob(acct, 'orders', file);
      const result = await ingest(acct, 'orders', file, { jobId });
      expect(result.sheets.Sheet1).toMatchObject({ dataRows: 3, inserted: 1, rejected: 2 });
      expect(await q(`SELECT row_no, reason, raw->>6 AS product FROM meesho_import_rejects WHERE job_id = $1 ORDER BY row_no`, [jobId]))
        .toEqual([{ row_no: 3, reason: 'unsupported_character', product: 'KurtiSet' }, { row_no: 4, reason: 'unsupported_character', product: 'Test Kurti' }]);
    });

    it('reads physical row numbers from the sheet even when the data starts below row 1', async () => {
      const acct = account();
      const XLSX = (await import('node:module')).createRequire(import.meta.url)('xlsx');
      const book = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(orderRows(orderRow({ suborder: sub(1) }), orderRow({ suborder: 'oops' })), { origin: 'A3' }), 'Sheet1');
      const jobId = await makeJob(acct, 'orders', Buffer.from('x'));
      const result = await ingest(acct, 'orders', XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }), { jobId });
      expect(result.sheets.Sheet1).toMatchObject({ dataRows: 2, inserted: 1, rejected: 1 });
      expect((await q(`SELECT row_no, reason FROM meesho_import_rejects WHERE job_id = $1`, [jobId]))[0]).toEqual({ row_no: 5, reason: 'invalid_suborder' });
    });
  });

  describe('payment workbook', () => {
    it('upserts only the keys of a partially overlapping file with the same Transaction ID and keeps the rest', async () => {
      const acct = account();
      const a = paymentFile({ postings: [
        paymentRow({ suborder_no: sub(1), transaction_id: 'T1' }), paymentRow({ suborder_no: sub(2), transaction_id: 'T1' }),
        paymentRow({ suborder_no: sub(3), transaction_id: 'T2', payment_date: '2026-08-04' }),
      ] });
      const first = await ingest(acct, 'payment', a);
      expect(first.sheets['Order Payments']).toMatchObject({ dataRows: 3, inserted: 3 });
      expect(first.finalStatus).toBe('done');

      const b = paymentFile({ postings: [
        paymentRow({ suborder_no: sub(2), transaction_id: 'T1', commission_fee: '-25.0' }), // corrected value
        paymentRow({ suborder_no: sub(4), transaction_id: 'T1' }), // new line of the same transaction
      ] });
      const second = await ingest(acct, 'payment', b);
      expect(second.sheets['Order Payments']).toMatchObject({ dataRows: 2, inserted: 1, updated: 1, unchanged: 0 });
      expect(second.sheets['Ads Cost']).toMatchObject({ inserted: 0, unchanged: 1 }); // the same ads row again
      expect(await count('meesho_payment_postings', acct)).toBe(4);
      expect(await count('meesho_transactions', acct)).toBe(2);
      const rows = await q(`SELECT suborder_no, commission_fee::text AS fee, final_settlement_amount::text AS net, revision FROM meesho_payment_postings WHERE seller_account = $1 ORDER BY suborder_no`, [acct]);
      expect(rows.map(r => [r.suborder_no, Number(r.fee), Number(r.net), r.revision])).toEqual([
        [sub(1), -20, 370, 0], [sub(2), -25, 365, 1], [sub(3), -20, 370, 0], [sub(4), -20, 370, 0],
      ]);
      expect(await count('meesho_source_revisions', acct, `AND entity = 'payment_posting'`)).toBe(1);
    });

    it('stores signed amounts as exported (positive reversal rows kept), a blank Total Sale Amount as NULL, and the DB sums equal the file totals', async () => {
      const acct = account();
      const file = paymentFile({
        postings: [
          paymentRow({ suborder_no: sub(1), transaction_id: 'T1' }),
          paymentRow({ suborder_no: sub(2), transaction_id: 'T1', sale_amount: '0.0', sale_return_amount: '-400.0', return_premium_reversal: '12.5', commission_fee: '20.0', shipping_charge: '10.0', return_shipping_charge: '-60.0' }),
          paymentRow({ suborder_no: sub(3), transaction_id: 'T1', sale_amount: '', commission_fee: '-20.0' }), // blank P: valid, stays NULL
        ],
        ads: [adsRow({ campaign: '1', total: '-118.0' }), adsRow({ campaign: '2', total: '-59.0', cost: '50.0', incl: '-50.0', gst: '-9.0' })],
        referral: [referralRow({ id: 'RW1', net: '50.0', taxes: '-5.0' })],
        compensation: [compensationRow({ amount: '-1768.82' }), compensationRow({ program: 'OTHER', amount: '300.5' })],
      });
      const result = await ingest(acct, 'payment', file);
      expect(result.finalStatus).toBe('done');
      expect(result.warnings.map(w => w.code)).not.toContain('missing_sheet');
      expect(Object.values(result.parity).every(p => p.mismatches.length === 0)).toBe(true);

      const [db] = await q(
        `SELECT sum(final_settlement_amount)::text AS n, sum(sale_amount)::text AS p, sum(sale_return_amount)::text AS q,
                sum(return_premium_reversal)::text AS u, count(*) FILTER (WHERE sale_amount IS NULL) AS blank_p
         FROM meesho_payment_postings WHERE seller_account = $1`, [acct]);
      const totals = result.totals.orderPayments.totals;
      expect(toUnits(db.n)).toBe(toUnits(totals.final_settlement_amount));
      expect(toUnits(db.p)).toBe(toUnits(totals.sale_amount));
      expect(toUnits(db.q)).toBe(toUnits(totals.sale_return_amount));
      expect(totals.sale_return_amount).toBe('-400');
      expect(totals.return_premium_reversal).toBe('12.5');
      expect(Number(db.blank_p)).toBe(1);
      const [side] = await q(`SELECT (SELECT sum(total_ads_cost)::text FROM meesho_ads_cost WHERE seller_account = $1) AS ads,
                                     (SELECT sum(net_referral_amount)::text FROM meesho_referral_payments WHERE seller_account = $1) AS referral,
                                     (SELECT sum(amount_incl_gst)::text FROM meesho_compensation_recovery WHERE seller_account = $1) AS platform`, [acct]);
      expect(toUnits(side.ads)).toBe(toUnits(result.totals.ads.total_ads_cost));
      expect(side.ads).toMatch(/^-177/);
      expect(toUnits(side.referral)).toBe(toUnits(result.totals.referral.net_referral_amount));
      expect(toUnits(side.platform)).toBe(toUnits(result.totals.compensation.amount));
    });

    it('holds an incomplete Order Payments sheet for review: nothing is written unless the uploader accepts the valid rows', async () => {
      const acct = account();
      const file = paymentFile({ postings: [
        paymentRow({ suborder_no: sub(1), transaction_id: 'T1' }),
        paymentRow({ suborder_no: sub(2), transaction_id: 'T1', sale_amount: 'abc', final_settlement_amount: '370.0' }),
        paymentRow({ suborder_no: sub(3), transaction_id: 'T1' }),
      ] });
      const jobId = await makeJob(acct, 'payment', file);
      const held = await ingest(acct, 'payment', file, { jobId });
      expect(held).toMatchObject({ finalStatus: 'failed', needsReview: true, merged: false, incomplete: true });
      expect(held.error).toMatch(/1 row\(s\) that cannot be imported/);
      expect(held.rejects.byReason).toEqual({ 'rejected:invalid_money:sale_amount': 1 });
      for (const table of SOURCE_TABLES) expect(await count(table, acct), table).toBe(0);
      // The list of refused rows is job metadata and is kept so it can be downloaded.
      expect(await q(`SELECT row_no, kind FROM meesho_import_rejects WHERE job_id = $1`, [jobId])).toEqual([{ row_no: 5, kind: 'rejected' }]);

      const accepted = await ingest(acct, 'payment', file, { jobId, options: { acceptPartial: true } });
      expect(accepted).toMatchObject({ finalStatus: 'partial', merged: true, incomplete: true });
      expect(accepted.sheets['Order Payments']).toMatchObject({ dataRows: 3, inserted: 2, rejected: 1 });
      expect(sheetTotal(accepted.sheets['Order Payments'])).toBe(3);
      expect(await count('meesho_payment_postings', acct)).toBe(2);
      expect(await count('meesho_ads_cost', acct)).toBe(1);
      expect(await q(`SELECT count(*)::int AS n FROM meesho_import_rejects WHERE job_id = $1`, [jobId])).toEqual([{ n: 1 }]);
    });

    it('rejects a row whose Transaction ID is stored with another payment date (transaction_date_mismatch)', async () => {
      const acct = account();
      await ingest(acct, 'payment', paymentFile({ postings: [paymentRow({ suborder_no: sub(1), transaction_id: 'T1', payment_date: '2026-08-03' })] }));
      const next = paymentFile({ postings: [
        paymentRow({ suborder_no: sub(2), transaction_id: 'T1', payment_date: '2026-08-04' }), // same transaction, another date
        paymentRow({ suborder_no: sub(5), transaction_id: 'T9', payment_date: '2026-08-04' }),
      ] });
      const held = await ingest(acct, 'payment', next);
      expect(held).toMatchObject({ finalStatus: 'failed', needsReview: true });
      expect(held.rejects.byReason).toEqual({ 'rejected:transaction_date_mismatch': 1 });
      expect(await count('meesho_payment_postings', acct)).toBe(1);

      const accepted = await ingest(acct, 'payment', next, { options: { acceptPartial: true } });
      expect(accepted.sheets['Order Payments']).toMatchObject({ dataRows: 2, inserted: 1, rejected: 1 });
      expect(await q(`SELECT suborder_no, payment_date::text AS d FROM meesho_payment_postings WHERE seller_account = $1 ORDER BY suborder_no`, [acct]))
        .toEqual([{ suborder_no: sub(1), d: '2026-08-03' }, { suborder_no: sub(5), d: '2026-08-04' }]);
      expect(await q(`SELECT transaction_id, payment_date::text AS d FROM meesho_transactions WHERE seller_account = $1 ORDER BY 1`, [acct]))
        .toEqual([{ transaction_id: 'T1', d: '2026-08-03' }, { transaction_id: 'T9', d: '2026-08-04' }]);
    });
  });

  describe('linking', () => {
    const o = [orderRow({ suborder: sub(1) }), orderRow({ suborder: sub(2) })];
    const r = [returnRow({ suborder: sub(1) })];
    const p = { postings: [paymentRow({ suborder_no: sub(2), transaction_id: 'T1' }), paymentRow({ suborder_no: sub(3), transaction_id: 'T1' })] };
    const flags = async acct => q(`SELECT suborder_no, has_order, has_return, has_payment FROM meesho_suborders WHERE seller_account = $1 ORDER BY suborder_no`, [acct]);

    it('gives the same identities and flags whichever file arrives first, per account', async () => {
      const steps = { orders: () => ordersFile(...o), returns: () => returnsFile(...r), payment: () => paymentFile(p) };
      const results = {};
      for (const order of [['orders', 'returns', 'payment'], ['payment', 'returns', 'orders'], ['returns', 'payment', 'orders']]) {
        const acct = account();
        results[order.join('>')] = { acct, last: null };
        for (const dataset of order) results[order.join('>')].last = await ingest(acct, dataset, steps[dataset]());
      }
      const [first, ...others] = Object.values(results);
      const expected = [
        { suborder_no: sub(1), has_order: true, has_return: true, has_payment: false },
        { suborder_no: sub(2), has_order: true, has_return: false, has_payment: true },
        { suborder_no: sub(3), has_order: false, has_return: false, has_payment: true },
      ];
      expect(await flags(first.acct)).toEqual(expected);
      for (const other of others) expect(await flags(other.acct)).toEqual(expected);
      // The same suborder under two accounts stays two separate identities with their own events.
      expect(await count('meesho_order_events', first.acct)).toBe(2);
      expect(await count('meesho_order_events', others[0].acct)).toBe(2);
      // A payment line never creates a sale: only suborders with an order event are projected into the generic orders table.
      for (const { acct } of [first, ...others]) expect(await count('orders', acct, `AND marketplace = 'meesho'`)).toBe(2);
    });

    it('reports how many suborders the new file linked to another source', async () => {
      const acct = account();
      await ingest(acct, 'orders', ordersFile(...o));
      const linked = await ingest(acct, 'payment', paymentFile(p));
      expect(linked.counts).toMatchObject({ suborders: 2, newlyLinked: 1 }); // sub(2) now has an order and a payment; sub(3) has only a payment
    });
  });

  describe('atomicity and guards', () => {
    const everyTableEmpty = async acct => { for (const t of SOURCE_TABLES) expect(await count(t, acct), t).toBe(0); };

    it('rolls every payment sheet back together when a later sheet fails mid-import', async () => {
      const acct = account();
      await scratch.client.query(`
        CREATE FUNCTION meesho_test_fail() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'synthetic ads failure'; END $$ LANGUAGE plpgsql;
        CREATE TRIGGER meesho_test_fail_ads BEFORE INSERT ON meesho_ads_cost FOR EACH ROW EXECUTE FUNCTION meesho_test_fail();`);
      try {
        await expect(ingest(acct, 'payment', paymentFile())).rejects.toThrow('synthetic ads failure');
      } finally {
        await scratch.client.query('DROP TRIGGER meesho_test_fail_ads ON meesho_ads_cost; DROP FUNCTION meesho_test_fail()');
      }
      await everyTableEmpty(acct); // postings and transactions of the first sheet were rolled back with the ads sheet
      expect((await ingest(acct, 'payment', paymentFile())).finalStatus).toBe('done'); // the lock was released: a retry works
    });

    it('rolls everything back when the derived refresh or the settlement totals refresh fails', async () => {
      const acct = account();
      await expect(ingest(acct, 'orders', ordersFile(orderRow({ suborder: sub(1) })), { refreshDerived: async () => { throw new Error('derived refresh failed'); } }))
        .rejects.toThrow('derived refresh failed');
      await expect(ingest(acct, 'payment', paymentFile(), { refreshTotals: async () => { throw new Error('totals refresh failed'); } }))
        .rejects.toThrow('totals refresh failed');
      await everyTableEmpty(acct);
    });

    it('refuses to commit when the saved amounts differ from the file totals', async () => {
      const acct = account();
      await scratch.client.query(`
        CREATE FUNCTION meesho_test_skew() RETURNS trigger AS $$ BEGIN NEW.commission_fee := NEW.commission_fee + 1; RETURN NEW; END $$ LANGUAGE plpgsql;
        CREATE TRIGGER meesho_test_skew_postings BEFORE INSERT ON meesho_payment_postings FOR EACH ROW EXECUTE FUNCTION meesho_test_skew();`);
      try {
        const error = await ingest(acct, 'payment', paymentFile()).catch(e => e);
        expect(error).toBeInstanceOf(MeeshoImportError);
        expect(error).toMatchObject({ code: 'parity_mismatch', retryable: true });
        expect(error.message).toMatch(/Order Payments\.commission_fee/);
      } finally {
        await scratch.client.query('DROP TRIGGER meesho_test_skew_postings ON meesho_payment_postings; DROP FUNCTION meesho_test_skew()');
      }
      await everyTableEmpty(acct);
    });

    it('stops with an actionable message and writes nothing for a wrong, empty or unreadable file', async () => {
      const acct = account();
      const wrongSheets = workbookBuffer({ Sheet1: orderRows(orderRow()), Other: [['x']] });
      const noPayments = await ingest(acct, 'payment', wrongSheets).catch(e => e);
      expect(noPayments).toMatchObject({ code: 'blocking' });
      expect(noPayments.message).toMatch(/Order Payments/);

      const empty = await ingest(acct, 'orders', ordersFile()).catch(e => e);
      expect(empty).toMatchObject({ code: 'no_rows' });
      expect(empty.message).toMatch(/no data rows/);

      const garbage = await ingest(acct, 'returns', Buffer.from('this is not a workbook \u0000\u0001')).catch(e => e);
      expect(garbage).toBeInstanceOf(MeeshoImportError);
      await everyTableEmpty(acct);
    });

    it('serializes with every other Meesho merge through the advisory lock', async () => {
      const acct = account();
      const holder = await scratch.scoped.connect();
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock($1)', [MEESHO_MERGE_LOCK_KEY]);
      let finished = false;
      const pending = ingest(acct, 'orders', ordersFile(orderRow({ suborder: sub(1) }))).then(r => { finished = true; return r; });
      await new Promise(resolve => setTimeout(resolve, 600));
      expect(finished).toBe(false); // waiting for the lock, not importing
      expect(await count('meesho_order_events', acct)).toBe(0);
      await holder.query('COMMIT');
      holder.release();
      expect((await pending).finalStatus).toBe('done');
    });
  });

  describe('audit trail', () => {
    it('writes the upload log with the saved counts and Meesho wording for skipped rows', async () => {
      const acct = account();
      const result = await ingest(acct, 'orders', ordersFile(orderRow({ suborder: sub(1) }), orderRow({ suborder: sub(2), date: 'not a date' }), orderRow({ suborder: sub(3), qty: 0 })), { fileName: 'Orders-Aug.xlsx' });
      expect(result.finalStatus).toBe('partial');
      const [log] = await q(`SELECT data_type, filename, marketplace, rows_inserted, rows_updated, rows_skipped, status FROM upload_log WHERE id = $1`, [result.uploadLogId]);
      expect(log).toEqual({ data_type: 'meesho_orders', filename: 'Orders-Aug.xlsx', marketplace: 'meesho', rows_inserted: 1, rows_updated: 0, rows_skipped: 2, status: 'ok' });
      const skipped = await q(`SELECT row_num, skip_reason FROM upload_skipped_rows WHERE upload_log_id = $1 ORDER BY row_num`, [result.uploadLogId]);
      expect(skipped.map(s => s.row_num)).toEqual([3, 4]);
      // services/dataHealth.js nags about reasons that say invalid / empty; Meesho reasons are worded without those words.
      for (const s of skipped) expect(s.skip_reason).not.toMatch(/invalid|empty/i);
      expect(skipped[0].skip_reason).toBe('Sheet1: Order date is not a readable date');

      const payment = await ingest(acct, 'payment', paymentFile());
      expect((await q(`SELECT data_type FROM upload_log WHERE id = $1`, [payment.uploadLogId]))[0].data_type).toBe('meesho_settlements');
    });

    it('recognises the same file uploaded again (repeatUpload) with every row unchanged', async () => {
      const acct = account();
      const file = paymentFile();
      const j1 = await makeJob(acct, 'payment', file);
      const first = await ingest(acct, 'payment', file, { jobId: j1 });
      expect(first.repeatUpload).toBe(false);
      await finishJob(j1);
      const j2 = await makeJob(acct, 'payment', file);
      const again = await ingest(acct, 'payment', file, { jobId: j2 });
      expect(again).toMatchObject({ repeatUpload: true, replayOf: j1, finalStatus: 'done' });
      expect(again.sheets['Order Payments']).toMatchObject({ inserted: 0, updated: 0, unchanged: 1 });
      expect(again.totals.orderPayments.totals.final_settlement_amount).toBe(first.totals.orderPayments.totals.final_settlement_amount);
    });
  });

  describe('jobs', () => {
    const jobDeps = { ingestContext: { refreshTotals: noTotals } };
    const orders = ordersFile(orderRow({ suborder: sub(1) }), orderRow({ suborder: sub(2) }));

    it('queues once per file, runs to done, stores the result and deletes the stored bytes', async () => {
      const acct = 'default';
      const first = await createJob(scratch.scoped, { account: acct, dataset: 'orders', fileName: 'Orders.xlsx', buffer: orders, uploadedBy: 'ops@example.test', options: {} });
      expect(first).toMatchObject({ reused: false, status: 'queued' });
      const again = await createJob(scratch.scoped, { account: ' DEFAULT ', dataset: 'orders', fileName: 'Orders.xlsx', buffer: orders });
      expect(again).toEqual({ jobId: first.jobId, reused: true, status: 'queued' });
      expect(await getJobProgress(scratch.scoped, first.jobId)).toMatchObject({ status: 'processing', jobStatus: 'queued', stage: 'queued', percent: 0, marketplace: 'meesho', dataset: 'orders' });

      const outcome = await runMeeshoJob(scratch.scoped, first.jobId, jobDeps);
      expect(outcome).toMatchObject({ jobId: first.jobId, status: 'done' });
      const done = await getJobProgress(scratch.scoped, first.jobId);
      expect(done).toMatchObject({ status: 'done', jobStatus: 'done', outcome: 'success', stage: 'done', percent: 100, fileName: 'Orders.xlsx', attempts: 1 });
      expect(done.result.sheets.Sheet1).toMatchObject({ dataRows: 2, inserted: 2 });
      expect(done.sheets.Sheet1).toMatchObject({ inserted: 2 });
      expect(done.periodStart).toBe('2026-08-05');
      expect(String(done.uploadLogId)).toMatch(/^[1-9]\d*$/);
      expect(await q(`SELECT count(*)::int AS n FROM meesho_import_files WHERE job_id = $1`, [first.jobId])).toEqual([{ n: 0 }]);

      // Not queued any more: a second run is a no-op, and the same file may be uploaded again as a new job.
      await expect(runMeeshoJob(scratch.scoped, first.jobId, jobDeps)).resolves.toBeNull();
      const second = await createJob(scratch.scoped, { account: acct, dataset: 'orders', fileName: 'Orders.xlsx', buffer: orders });
      expect(second.reused).toBe(false);
      await runMeeshoJob(scratch.scoped, second.jobId, jobDeps);
      expect((await getJobProgress(scratch.scoped, second.jobId)).result).toMatchObject({ repeatUpload: true, replayOf: first.jobId });
      expect(await listJobs(scratch.scoped, { account: acct, dataset: 'orders', limit: 5 })).toHaveLength(2);
    });

    it('rejects an unknown or retired account', async () => {
      await expect(createJob(scratch.scoped, { account: 'nobody', dataset: 'orders', buffer: orders })).rejects.toThrow(/not set up/);
      await expect(createJob(scratch.scoped, { account: 'retired', dataset: 'orders', buffer: orders })).rejects.toThrow(/not set up/);
    });

    it('records a blocking problem as failed with the message, keeps the file and offers no retry', async () => {
      const bad = workbookBuffer({ Sheet1: [['not', 'the', 'right', 'headers']] });
      const { jobId } = await createJob(scratch.scoped, { account: 'default', dataset: 'returns', fileName: 'Wrong.xlsx', buffer: bad });
      expect(await runMeeshoJob(scratch.scoped, jobId, jobDeps)).toMatchObject({ status: 'failed' });
      const failed = await getJobProgress(scratch.scoped, jobId);
      expect(failed).toMatchObject({ status: 'error', jobStatus: 'failed', retryable: false, needsReview: false });
      expect(failed.error).toMatch(/not the expected export/);
      expect(failed.result.code).toBe('blocking');
      expect(await q(`SELECT count(*)::int AS n FROM meesho_import_files WHERE job_id = $1`, [jobId])).toEqual([{ n: 1 }]);
    });

    it('never puts internal error text in the job; an unexpected failure can be retried and then succeeds', async () => {
      const file = ordersFile(orderRow({ suborder: sub(7) }));
      const { jobId } = await createJob(scratch.scoped, { account: 'default', dataset: 'orders', fileName: 'Flaky.xlsx', buffer: file });
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await runMeeshoJob(scratch.scoped, jobId, { ingest: async () => { throw new Error('relation "secret_table" does not exist'); } });
      } finally {
        spy.mockRestore();
      }
      const failed = await getJobProgress(scratch.scoped, jobId);
      expect(failed).toMatchObject({ status: 'error', retryable: true });
      expect(JSON.stringify(failed)).not.toMatch(/secret_table/);
      expect(failed.error).toMatch(/nothing was saved/);

      await expect(retryJob(scratch.scoped, '00000000-0000-4000-8000-000000000000')).rejects.toMatchObject({ status: 404 });
      expect(await retryJob(scratch.scoped, jobId, { deps: jobDeps })).toEqual({ jobId, status: 'queued' });
      await waitForBackgroundJobs(20_000);
      expect(await getJobProgress(scratch.scoped, jobId)).toMatchObject({ status: 'done', attempts: 2, outcome: 'success' });
      await expect(retryJob(scratch.scoped, jobId)).rejects.toMatchObject({ status: 409 }); // done: nothing to retry
    });

    it('lets the uploader accept the valid rows of a held payment file from the stored copy, and serves the rejected rows as CSV', async () => {
      const file = paymentFile({ postings: [
        paymentRow({ suborder_no: sub(1), transaction_id: 'TJ1' }),
        paymentRow({ suborder_no: sub(2), transaction_id: 'TJ1', commission_fee: 'n/a', final_settlement_amount: '370.0' }),
      ] });
      const { jobId } = await createJob(scratch.scoped, { account: 'brand_a', dataset: 'payment', fileName: 'Payment.xlsx', buffer: file });
      await runMeeshoJob(scratch.scoped, jobId, jobDeps);
      const held = await getJobProgress(scratch.scoped, jobId);
      expect(held).toMatchObject({ status: 'error', needsReview: true, retryable: true });
      expect(held.result).toMatchObject({ needsReview: true, merged: false });
      expect(await count('meesho_payment_postings', 'brand_a')).toBe(0);

      const csv = await rejectsCsv(scratch.scoped, jobId, { account: 'brand_a' });
      const text = [];
      for await (const chunk of csv.chunks()) text.push(chunk);
      expect(text.join('')).toMatch(/^sheet,row,kind,reason,message,raw\nOrder Payments,5,rejected,invalid_money:commission_fee,Commission fee is not a readable number,/);
      expect(await rejectsCsv(scratch.scoped, jobId, { account: 'someone_else' })).toBeNull();

      await retryJob(scratch.scoped, jobId, { acceptPartial: true, deps: jobDeps });
      await waitForBackgroundJobs(20_000);
      const partial = await getJobProgress(scratch.scoped, jobId);
      expect(partial).toMatchObject({ status: 'done', jobStatus: 'partial', outcome: 'partial' });
      expect(await count('meesho_payment_postings', 'brand_a')).toBe(1);
    });

    it('marks a job cut off by a restart interrupted, resumes it from its stored file and purges what has expired', async () => {
      const file = ordersFile(orderRow({ suborder: sub(9) }));
      const { jobId } = await createJob(scratch.scoped, { account: 'default', dataset: 'orders', fileName: 'Cut.xlsx', buffer: file });
      await q(`UPDATE meesho_import_jobs SET status = 'processing', started_at = now(), attempts = 1 WHERE job_id = $1`, [jobId]);
      const expired = await createJob(scratch.scoped, { account: 'default', dataset: 'returns', fileName: 'Old.xlsx', buffer: returnsFile(returnRow({ suborder: sub(9) })) });
      await q(`UPDATE meesho_import_jobs SET status = 'failed' WHERE job_id = $1`, [expired.jobId]);
      await q(`UPDATE meesho_import_files SET expires_at = now() - interval '1 day' WHERE job_id = $1`, [expired.jobId]);

      const swept = await recoverMeeshoJobs(scratch.scoped, jobDeps);
      expect(swept).toMatchObject({ requeued: 1, purgedFiles: 1 }); // only this job still has its file
      expect(swept.interrupted).toBeGreaterThanOrEqual(1); // plus the file-less job rows other tests left 'processing'
      await waitForBackgroundJobs(20_000);
      expect(await getJobProgress(scratch.scoped, jobId)).toMatchObject({ status: 'done', attempts: 2 });
      expect(await q(`SELECT count(*)::int AS n FROM meesho_import_files WHERE job_id = $1`, [expired.jobId])).toEqual([{ n: 0 }]);
      await expect(retryJob(scratch.scoped, expired.jobId)).rejects.toMatchObject({ status: 410 });
    });
  });
});
