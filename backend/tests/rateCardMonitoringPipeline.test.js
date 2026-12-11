// End-to-end fee-monitoring chain on a real, isolated PostgreSQL schema:
// extraction -> normalization -> comparison -> anomaly -> approval -> version -> alerts -> audit.
// Runs only when RATECARD_TEST_DATABASE_URL points at the loopback ratecard_fixture database (CI service).
import { afterAll, afterEach, beforeAll, describe, it, expect, vi } from 'vitest';
import pg from 'pg';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { approveRateCardExtraction, listExtractionRuns, processRateCardExtraction, rejectRateCardExtraction } from '../services/rateCardExtractionPipeline.js';
import { rollbackPublishedVersion } from '../services/rateCardRollback.js';
import { dispatchRateCardAlerts, enqueueAdminRateCardAlert, sweepExtractionAlerts } from '../services/rateCardAlerts.js';
import { extractionContentHash, getLastValidatedExtraction } from '../services/rateCardDailyValidation.js';
import { applyRateCardMonitoringSchema } from '../db/rateCardMonitoringMigration.js';
import { applyFeeSignalsSchema } from '../db/feeSignalsMigration.js';
import { parsePortalRateSnapshot } from '../../desktop/portalRates.js';
import { normalizeScrapedCards } from '../../desktop/scrapeResults.js';
import { rateFixture } from '../../desktop/tests/fixtures/portalRateFixture.js';

pg.types.setTypeParser(1082, value => value); // DATE as 'YYYY-MM-DD', as the app pool does

const url = process.env.RATECARD_TEST_DATABASE_URL;
describe.skipIf(!url)('Fee monitoring pipeline on real PostgreSQL', () => {
  let admin, pool, schema;
  const q = (sql, params) => pool.query(sql, params);
  const buildCards = (verticals = ['kurta', 'saree']) => normalizeScrapedCards(verticals.flatMap(vertical => ['FBF', 'NON_FBF'].map(fulfilment =>
    parsePortalRateSnapshot(rateFixture(fulfilment), { vertical, marketplace: 'flipkart', fulfilment, effectiveDate: '2026-10-30', portalVertical: vertical }))));
  const run = (cards, extractionDate, extra = {}) => processRateCardExtraction(pool, { marketplace: 'flipkart', cards, extractionDate, actor: 'test-pipeline', ...extra });
  const activeReverse = async date => (await q(`SELECT category, local_fee::float AS local_fee, start_date, end_date FROM rc_reverse_shipping
    WHERE category = 'kurta' AND start_date <= $1 AND (end_date IS NULL OR end_date >= $1) ORDER BY start_date`, [date])).rows;
  const versions = async () => (await q('SELECT id, status, effective_from, effective_to FROM rate_card_versions ORDER BY id')).rows;
  const alerts = async () => (await q('SELECT event_type, status, attempts, dedupe_key FROM rate_card_notification_log ORDER BY id')).rows;
  const runRow = async id => (await q('SELECT * FROM rate_card_extractions WHERE id = $1', [id])).rows[0];

  beforeAll(async () => {
    const target = new URL(url);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) || target.pathname !== '/ratecard_fixture') throw new Error('Integration tests require an isolated loopback ratecard_fixture database.');
    schema = `monitor_${randomUUID().replaceAll('-', '')}`;
    admin = new pg.Pool({ connectionString: url });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    for (const [table, extra] of [
      ['rc_commission', 'brand_name TEXT, rate NUMERIC(8,6)'],
      ['rc_fixed_fee', 'fulfilment_type TEXT, rate NUMERIC(12,2)'],
      ['rc_collection_fee', 'fulfilment_type TEXT, prepaid NUMERIC(12,6), postpaid NUMERIC(12,6), prepaid_type TEXT, postpaid_type TEXT'],
      ['rc_reverse_shipping', 'weight_slab TEXT, local_fee NUMERIC(12,2), zonal_fee NUMERIC(12,2), national_fee NUMERIC(12,2)'],
      ['rc_pick_pack', 'fulfilment_type TEXT, rate NUMERIC(12,2)'],
    ]) await q(`CREATE TABLE ${table}(id SERIAL PRIMARY KEY,marketplace TEXT,seller_account TEXT,category TEXT,start_date DATE,end_date DATE,price_min NUMERIC(12,2),price_max NUMERIC(12,2),updated_at TIMESTAMPTZ DEFAULT now(),${extra},
      CONSTRAINT ${table}_period CHECK (end_date IS NULL OR end_date >= start_date))`);
    // Production shape of the versions / extractions / log tables (initDb.js), before the monitoring migration.
    await q(`CREATE TABLE rate_card_versions (id BIGSERIAL PRIMARY KEY, marketplace TEXT NOT NULL DEFAULT 'flipkart', seller_account TEXT NOT NULL DEFAULT 'default',
      version_name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft', effective_from DATE, effective_to DATE, snapshot JSONB NOT NULL,
      created_by INTEGER, published_by INTEGER, created_at TIMESTAMPTZ DEFAULT NOW(), published_at TIMESTAMPTZ,
      CONSTRAINT ck_rate_card_version_status CHECK (status IN ('draft','published','archived')))`);
    await q(`CREATE TABLE orders(id SERIAL PRIMARY KEY,marketplace TEXT,seller_account TEXT,category TEXT,brand_name TEXT,brand TEXT,fsn TEXT,sku TEXT,
      fulfilment_type TEXT,order_type TEXT,order_date DATE,final_invoice_amount NUMERIC(14,2),weight_slab TEXT,orders_status TEXT,return_type TEXT)`);
    // Recent orders for the impact estimate: one delivered and one returned kurta in the 0-0.5 kg slab.
    await q(`INSERT INTO orders(marketplace,seller_account,category,fulfilment_type,order_type,order_date,final_invoice_amount,weight_slab,orders_status,return_type) VALUES
      ('flipkart','default','Kurtas','FBF','Prepaid',CURRENT_DATE - 2,400,'0.4','Delivered',NULL),
      ('flipkart','default','Kurtas','FBF','Prepaid',CURRENT_DATE - 3,350,'0.4','Returned','Customer Return')`);
    await q(`CREATE TABLE rate_card_extractions (id BIGSERIAL PRIMARY KEY, marketplace TEXT NOT NULL DEFAULT 'flipkart', seller_account TEXT NOT NULL DEFAULT 'default',
      extraction_date DATE NOT NULL, extracted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), status TEXT NOT NULL DEFAULT 'staged', source TEXT NOT NULL DEFAULT 'desktop_worker',
      rate_cards JSONB NOT NULL DEFAULT '[]'::jsonb, parameters_summary JSONB NOT NULL DEFAULT '{}'::jsonb, dual_comparison JSONB NOT NULL DEFAULT '{}'::jsonb,
      anomalies JSONB NOT NULL DEFAULT '[]'::jsonb, version_id BIGINT, error_message TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT ck_rate_card_extraction_status CHECK (status IN ('staged','validated','anomalies_detected','published','failed','incomplete')))`);
    await q(`CREATE TABLE rate_card_notification_log (id BIGSERIAL PRIMARY KEY, event_type TEXT NOT NULL, recipient TEXT NOT NULL, subject TEXT NOT NULL,
      payload JSONB NOT NULL DEFAULT '{}'::jsonb, status TEXT NOT NULL DEFAULT 'queued', provider_message_id TEXT, error_message TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(), sent_at TIMESTAMPTZ)`);
    await q(fs.readFileSync(new URL('../db/migrations/2026-10-30-ratecard-portal-dimensions.sql', import.meta.url), 'utf8'));
    await applyRateCardMonitoringSchema(pool);
    await applyRateCardMonitoringSchema(pool); // migration is idempotent
    await q(`CREATE TABLE worker_jobs (id BIGSERIAL PRIMARY KEY, idempotency_key TEXT UNIQUE, marketplace TEXT NOT NULL, seller_account TEXT NOT NULL DEFAULT 'default',
      job_type TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', priority INT NOT NULL DEFAULT 0, parameters JSONB NOT NULL DEFAULT '{}'::jsonb, created_by TEXT)`);
    await applyFeeSignalsSchema(pool);
  });
  afterAll(async () => {
    if (pool) await pool.end();
    if (admin) { if (schema) await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); }
  });
  afterEach(() => { vi.unstubAllGlobals(); delete process.env.RESEND_API_KEY; delete process.env.RESEND_FROM_EMAIL; });

  let pendingId;
  let publishedBaseline;

  it('bootstraps the baseline rate card with a documented effective date', async () => {
    const result = await run(buildCards(), '2026-10-01', { effectiveDate: '2026-10-01' });
    expect(result.outcome).toBe('published');
    publishedBaseline = result.versionId;
    expect((await versions()).map(v => v.status)).toEqual(['published']);
    expect((await runRow(result.extractionId))).toMatchObject({ status: 'published', approval_status: 'auto_applied', version_id: String(result.versionId) });
  });

  it('1 Nov and 2 Nov: successful runs with no change create no version and no alert', async () => {
    const before = (await alerts()).length;
    const nov1 = await run(buildCards(), '2026-11-01');
    const nov2 = await run(buildCards(), '2026-11-02');
    expect([nov1.outcome, nov2.outcome]).toEqual(['unchanged', 'unchanged']);
    expect(await versions()).toHaveLength(1);
    expect((await alerts()).length).toBe(before);
    const rows = await q("SELECT extraction_date, status FROM rate_card_extractions WHERE extraction_date IN ('2026-11-01','2026-11-02') ORDER BY extraction_date");
    expect(rows.rows.map(r => r.status)).toEqual(['validated', 'validated']);
  });

  it('a repeated run of the same fees on the same day is one row', async () => {
    const again = await run(buildCards(), '2026-11-02');
    expect(again.outcome).toBe('duplicate');
    expect((await q("SELECT 1 FROM rate_card_extractions WHERE extraction_date = '2026-11-02'")).rowCount).toBe(1);
  });

  it('a failed run (3 Nov) is logged and alerted, never a fee change, and never the baseline', async () => {
    const failed = await run([], '2026-11-03', { runError: 'Seller Hub login expired' });
    expect(failed.outcome).toBe('failed');
    expect((await runRow(failed.extractionId)).status).toBe('failed');
    expect((await alerts()).map(a => a.event_type)).toContain('extraction_failed');
    const baseline = await getLastValidatedExtraction(pool, { marketplace: 'flipkart', beforeDate: '2026-11-04' });
    expect(String(baseline.extraction_date).slice(0, 10)).toBe('2026-11-02');
    expect(await versions()).toHaveLength(1);
  });

  it('a partial extraction (a whole category missing) is an incomplete run, not removed fees', async () => {
    const partial = await run(buildCards(['kurta']), '2026-11-03');
    expect(partial.outcome).toBe('incomplete');
    expect(partial.error).toMatch(/missing from this run/);
    expect((await activeReverse('2026-11-03'))).toHaveLength(1); // nothing was closed or removed
    // The same run, declared as limited to the categories it covers, is a normal run.
    const scoped = await run(buildCards(['kurta']), '2026-11-03', { scopedRun: true });
    expect(scoped.outcome).toBe('unchanged');
  });

  it('a run with overlapping fee slabs is recorded as incomplete with its format findings, never a fee change', async () => {
    const overlapping = buildCards();
    overlapping.find(card => card.category === 'kurta').commissions.push({ price_min: 500, price_max: 900, rate: 0.2 });
    const before = await versions();
    const result = await run(overlapping, '2026-11-03');
    expect(result.outcome).toBe('incomplete');
    expect(result.error).toMatch(/commissions: price slabs ₹0 - ₹10000000 and ₹500 - ₹900 overlap/);
    const row = await runRow(result.extractionId);
    expect(row.status).toBe('incomplete');
    expect(row.parameters_summary.validation).toMatchObject({ errorCount: 1, warningCount: 0, errors: [expect.stringContaining('overlap')] });
    expect(row.alerted_at).not.toBeNull();
    expect(await versions()).toEqual(before);
    expect(await activeReverse('2026-11-03')).toHaveLength(1);
  });

  it('4 Nov: a reverse-shipping change with a future documented date waits for approval, with no DB write', async () => {
    const changed = buildCards();
    changed.find(card => card.category === 'kurta').reverseShipping[0].local_fee = 40; // was 11
    const result = await run(changed, '2026-11-04', { effectiveDate: '2026-12-01', effectiveDateSource: 'documented' });
    expect(result.outcome).toBe('pending_approval');
    pendingId = result.extractionId;
    const types = result.anomalies.map(a => a.type);
    expect(types).toContain('reverse_shipping_anomaly');
    expect(types).toContain('future_effective_date');
    const row = await runRow(pendingId);
    expect(row).toMatchObject({ status: 'anomalies_detected', approval_status: 'pending', effective_date_source: 'documented' });
    const diff = row.dual_comparison.vsActiveDb.diffs.find(d => d.type === 'reverse_shipping');
    expect(diff).toMatchObject({ category: 'kurta', changeType: 'MODIFIED', oldRate: expect.stringContaining('L:₹11'), newRate: expect.stringContaining('L:₹40') });
    expect(row.dual_comparison.vsPrevious).toMatchObject({ previousDate: '2026-11-02', daysElapsed: 2, skippedDays: ['2026-11-03'] });
    expect(row.decision_log.map(d => d.action)).toEqual(['compared', 'approval_required']);
    expect(await versions()).toHaveLength(1);
    expect(await activeReverse('2026-11-04')).toEqual([expect.objectContaining({ local_fee: 11, end_date: null })]);
    const queued = (await alerts()).filter(a => a.event_type === 'rate_anomaly_detected');
    expect(queued).toHaveLength(1);
    expect((await runRow(pendingId)).alerted_at).not.toBeNull();
    // Automatic impact analysis: the returned kurta in the slab pays the +₹29 local fee.
    expect(result.analysis).toMatchObject({ available: true, totalEstimatedMonthlyImpact: 29 });
    expect(row.dual_comparison.analysis.items).toEqual([expect.objectContaining({ type: 'reverse_shipping', basis: 'returns', ordersLast30Days: 1, estimatedMonthlyImpact: 29 })]);
    expect(row.parameters_summary.validation).toMatchObject({ errors: [], warnings: [] });
    const payload = (await q("SELECT payload FROM rate_card_notification_log WHERE event_type = 'rate_anomaly_detected' AND payload->>'channel' = 'email'")).rows[0].payload;
    expect(payload.text).toContain('Estimated impact (last 30 days of orders):* +₹29.00/month');
    expect(payload.html).toContain('1 returns (local fee, estimate)');
    // The approval queue and audit view read the run list, change list included, through this function.
    const [listed] = (await listExtractionRuns(pool, { status: 'anomalies_detected' })).filter(r => String(r.id) === String(pendingId));
    expect(listed.changes.find(c => c.type === 'reverse_shipping')).toMatchObject({ category: 'kurta', difference: expect.stringContaining('+₹29') });
    expect(listed.analysis).toMatchObject({ available: true, totalEstimatedMonthlyImpact: 29 });
    expect(listed).not.toHaveProperty('rate_cards'); // the heavy payload is never listed
    expect((await listExtractionRuns(pool, { limit: 1 }))).toHaveLength(1);
  });

  it('5 Nov: the same unresolved change is flagged again but the admin is not alerted twice', async () => {
    const changed = buildCards();
    changed.find(card => card.category === 'kurta').reverseShipping[0].local_fee = 40;
    const before = (await alerts()).length;
    const again = await run(changed, '2026-11-05', { effectiveDate: '2026-12-01', effectiveDateSource: 'documented' });
    expect(again.outcome).toBe('pending_approval');
    pendingId = again.extractionId;
    expect((await alerts()).length).toBe(before);
  });

  it('refuses to approve a superseded run or an invalid effective date', async () => {
    const stale = (await q("SELECT id FROM rate_card_extractions WHERE extraction_date = '2026-11-04' AND status = 'anomalies_detected'")).rows[0].id;
    await expect(approveRateCardExtraction(pool, stale, { approvedBy: 'admin@test' })).rejects.toMatchObject({ code: 'SUPERSEDED' });
    await expect(approveRateCardExtraction(pool, pendingId, { effectiveDate: '2026-13-45', approvedBy: 'admin@test' })).rejects.toMatchObject({ code: 'INVALID_EFFECTIVE_DATE' });
    expect(await versions()).toHaveLength(1);
  });

  it('admin approval with the marketplace-documented date closes the old version and versions the change; old orders keep old rates', async () => {
    const result = await approveRateCardExtraction(pool, pendingId, { approvedBy: 'admin@test', effectiveDate: '2026-11-01' });
    expect(result).toMatchObject({ approved: true, published: true });
    const all = await versions();
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({ status: 'archived', effective_to: '2026-10-31' });
    expect(all[1]).toMatchObject({ status: 'published', effective_from: '2026-11-01', effective_to: null });
    // history for old-order calculations
    expect(await activeReverse('2026-10-15')).toEqual([expect.objectContaining({ local_fee: 11 })]);
    expect(await activeReverse('2026-11-04')).toEqual([expect.objectContaining({ local_fee: 40 })]);
    const rows = (await q("SELECT start_date, end_date FROM rc_reverse_shipping WHERE category = 'kurta' ORDER BY start_date")).rows;
    expect(rows).toEqual([{ start_date: '2026-10-01', end_date: '2026-10-31' }, { start_date: '2026-11-01', end_date: null }]); // no overlap
    const run5 = await runRow(pendingId);
    expect(run5).toMatchObject({ status: 'published', approval_status: 'approved', approved_by: 'admin@test', effective_date_source: 'admin_verified', effective_date: '2026-11-01' });
    expect(run5.decision_log.map(d => d.action)).toEqual(['compared', 'approval_required', 'approval_granted', 'published']);
    expect((await alerts()).map(a => a.event_type)).toContain('rate_card_updated');
    // an identical run afterwards changes nothing: no change means no new version
    const next = await run((() => { const c = buildCards(); c.find(card => card.category === 'kurta').reverseShipping[0].local_fee = 40; return c; })(), '2026-11-06');
    expect(next.outcome).toBe('unchanged');
    expect(await versions()).toHaveLength(2);
  });

  it('rolls the published version back atomically and keeps older history', async () => {
    const v2 = (await versions())[1].id;
    const result = await rollbackPublishedVersion(v2, { actor: 'admin@test', pool });
    expect(result).toMatchObject({ rolledBack: true });
    expect(await activeReverse('2026-11-04')).toEqual([expect.objectContaining({ local_fee: 11, end_date: null })]);
    expect((await q("SELECT 1 FROM rc_reverse_shipping WHERE category = 'kurta'")).rowCount).toBe(1);
    const all = await versions();
    expect(all.map(v => v.status)).toEqual(['published', 'archived']);
    expect(all[0].effective_to).toBeNull();
    expect((await runRow(pendingId)).status).toBe('rejected');
    await expect(rollbackPublishedVersion(v2, { actor: 'admin@test', pool })).rejects.toMatchObject({ code: 'ROLLBACK_NOT_PUBLISHED' });
  });

  it('a verified change (documented date, no anomaly) is applied automatically as one new version', async () => {
    const small = buildCards();
    small.find(card => card.category === 'kurta').reverseShipping[0].local_fee = 14; // +3, below the anomaly threshold
    const result = await run(small, '2026-11-10', { effectiveDate: '2026-11-08', effectiveDateSource: 'documented' });
    expect(result.outcome).toBe('published');
    const all = await versions();
    expect(all.at(-1)).toMatchObject({ status: 'published', effective_from: '2026-11-08' });
    expect(all.filter(v => v.status === 'published')).toHaveLength(1); // never two live versions
    expect(await activeReverse('2026-11-07')).toEqual([expect.objectContaining({ local_fee: 11 })]);
    expect(await activeReverse('2026-11-09')).toEqual([expect.objectContaining({ local_fee: 14 })]);
  });

  it('a documented future effective date waits for approval and leaves current rates live until then', async () => {
    const next = buildCards();
    next.find(card => card.category === 'kurta').reverseShipping[0].local_fee = 15;
    const result = await run(next, '2026-11-12', { effectiveDate: '2027-01-01', effectiveDateSource: 'documented' });
    expect(result.outcome).toBe('pending_approval');
    expect(result.anomalies.map(a => a.type)).toContain('future_effective_date');
    const approved = await approveRateCardExtraction(pool, result.extractionId, { approvedBy: 'admin@test' });
    expect(approved.published).toBe(true);
    expect(await activeReverse('2026-12-15')).toEqual([expect.objectContaining({ local_fee: 14 })]);
    expect(await activeReverse('2027-01-02')).toEqual([expect.objectContaining({ local_fee: 15 })]);
  });

  it('rejecting a run keeps the active rate card and removes it from the baseline', async () => {
    const odd = buildCards();
    odd.find(card => card.category === 'kurta').reverseShipping[0].local_fee = 90;
    const result = await run(odd, '2026-11-14', { effectiveDate: '2027-02-01', effectiveDateSource: 'documented' });
    expect(result.outcome).toBe('pending_approval');
    await rejectRateCardExtraction(pool, result.extractionId, { rejectedBy: 'admin@test', reason: 'portal glitch' });
    expect(await runRow(result.extractionId)).toMatchObject({ status: 'rejected', approval_status: 'rejected' });
    await expect(rejectRateCardExtraction(pool, result.extractionId, { rejectedBy: 'admin@test' })).rejects.toMatchObject({ code: 'NOT_AWAITING_APPROVAL' });
    expect(await activeReverse('2026-11-15')).toEqual([expect.objectContaining({ local_fee: 14 })]);
  });

  it('a publish that fails part-way is rolled back completely and handed to an admin', async () => {
    await q("ALTER TABLE rate_card_versions ADD CONSTRAINT boom CHECK (version_name NOT LIKE 'rc-flipkart-2026-11-20%')");
    const rowsBefore = (await q('SELECT count(*)::int AS n FROM rc_reverse_shipping')).rows[0].n;
    const versionsBefore = (await versions()).length;
    const next = buildCards();
    next.find(card => card.category === 'kurta').reverseShipping[0].local_fee = 16;
    const result = await run(next, '2026-11-21', { effectiveDate: '2026-11-20', effectiveDateSource: 'documented' });
    await q('ALTER TABLE rate_card_versions DROP CONSTRAINT boom');
    expect(result.outcome).toBe('pending_approval');
    expect(result.error).toMatch(/boom/);
    expect((await q('SELECT count(*)::int AS n FROM rc_reverse_shipping')).rows[0].n).toBe(rowsBefore);
    expect(await versions()).toHaveLength(versionsBefore);
    expect(await activeReverse('2026-11-25')).toEqual([expect.objectContaining({ local_fee: 14 })]);
    expect((await runRow(result.extractionId)).decision_log.map(d => d.action)).toContain('auto_apply_failed');
  });

  it('alert delivery is deduplicated, retried with backoff, and logged', async () => {
    process.env.RESEND_API_KEY = 're_test';
    process.env.RESEND_FROM_EMAIL = 'alerts@example.test';
    const fetchMock = vi.fn().mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({ message: 'provider down' }) })
      .mockResolvedValue({ ok: true, status: 200, json: async () => ({ id: 'msg_1' }) });
    vi.stubGlobal('fetch', fetchMock);
    const alert = { marketplace: 'flipkart', sellerAccount: 'default', extractionDate: '2026-12-01', effectiveDate: '2026-12-01', effectiveDateSource: 'documented',
      validationStatus: 'anomalies_detected', anomalies: [{ type: 'reverse_shipping_anomaly', reason: 'fixture anomaly' }],
      changes: [{ table: 'rc_reverse_shipping', category: 'kurta', slab: '0-0.5kg', oldRate: 'L:₹11', newRate: 'L:₹40', difference: '+₹29.00 (zones)', diffAmount: 29, diffPercent: 263.64 }], requiresApproval: true };
    const first = await enqueueAdminRateCardAlert(pool, alert);
    expect(first.email.deduped).toBe(false);
    expect((await enqueueAdminRateCardAlert(pool, alert)).email.deduped).toBe(true);
    const row = id => q('SELECT status, attempts, next_attempt_at > NOW() AS waiting, error_message FROM rate_card_notification_log WHERE id = $1', [id]).then(r => r.rows[0]);
    const firstTry = await dispatchRateCardAlerts(pool);
    expect(firstTry.find(r => r.id === first.email.id)).toMatchObject({ status: 'failed', willRetry: true });
    expect(await row(first.email.id)).toMatchObject({ status: 'failed', attempts: 1, waiting: true, error_message: 'provider down' });
    expect(await dispatchRateCardAlerts(pool)).toEqual([]); // backoff: not due yet
    await q('UPDATE rate_card_notification_log SET next_attempt_at = NOW() WHERE id = $1', [first.email.id]);
    const retry = await dispatchRateCardAlerts(pool);
    expect(retry.find(r => r.id === first.email.id)).toMatchObject({ status: 'accepted', attempts: 2 });
    expect(await row(first.email.id)).toMatchObject({ status: 'accepted', attempts: 2 });
    const body = JSON.parse(fetchMock.mock.calls.at(-1)[1].body);
    expect(body.html).toContain('+29.00');
    expect(body.html).toContain('263.64%');
    expect((await row(first.whatsapp.id)).status).toBe('skipped'); // no WhatsApp provider configured: logged, not retried
  });

  it('the sweeper alerts once for runs the desktop worker wrote (no credentials there)', async () => {
    const saved = await q(`INSERT INTO rate_card_extractions (marketplace, seller_account, extraction_date, status, source, dual_comparison, anomalies, error_message)
      VALUES ('flipkart','default','2026-12-02','incomplete','desktop_worker_cli','{}','[]','Worker crashed while parsing') RETURNING id`);
    const swept = await sweepExtractionAlerts(pool);
    expect(swept).toContain(saved.rows[0].id);
    expect((await runRow(saved.rows[0].id)).alerted_at).not.toBeNull();
    expect(await sweepExtractionAlerts(pool)).toEqual([]);
    expect((await alerts()).filter(a => a.event_type === 'extraction_failed').length).toBeGreaterThanOrEqual(2);
  });
  it('refuses to approve a run with no reviewable plan, or when live rates changed since review (even with an admin-chosen date)', async () => {
    const odd = buildCards();
    odd.find(card => card.category === 'kurta').reverseShipping[0].local_fee = 90;
    const cliRun = await q(`INSERT INTO rate_card_extractions (marketplace, seller_account, extraction_date, status, source, rate_cards)
      VALUES ('flipkart','default','2026-12-04','anomalies_detected','desktop_worker_cli',$1::jsonb) RETURNING id`, [JSON.stringify(odd)]);
    await expect(approveRateCardExtraction(pool, cliRun.rows[0].id, { approvedBy: 'admin@test', effectiveDate: '2026-12-01' })).rejects.toMatchObject({ code: 'NO_REVIEW_FINGERPRINT' });
    expect((await listExtractionRuns(pool, { status: 'anomalies_detected' })).find(r => String(r.id) === String(cliRun.rows[0].id)).approvable).toBe(false);
    await q("UPDATE rate_card_extractions SET status = 'rejected' WHERE id = $1", [cliRun.rows[0].id]);

    const pending = await run(odd, '2026-12-05', { effectiveDate: '2026-12-20', effectiveDateSource: 'documented' });
    expect(pending.outcome).toBe('pending_approval');
    expect((await listExtractionRuns(pool, { status: 'anomalies_detected' })).find(r => String(r.id) === String(pending.extractionId)).approvable).toBe(true);
    await q("UPDATE rc_reverse_shipping SET local_fee = 20 WHERE category = 'kurta' AND start_date = '2026-11-08'"); // an admin edit after review
    await expect(approveRateCardExtraction(pool, pending.extractionId, { approvedBy: 'admin@test', effectiveDate: '2026-12-01' })).rejects.toMatchObject({ code: 'REVIEW_STALE' });
    expect(await activeReverse('2026-12-10')).toEqual([expect.objectContaining({ local_fee: 20 })]); // nothing overwritten
  });

  const withUnknownFee = cards => {
    cards.find(card => card.category === 'kurta').portalEvidence[0].unknownFees = [{ key: 'platformFeeAdjustment', sample: '{"slabs":{"asp":[{"value":5}]}}' }];
    return cards;
  };
  const signal = async () => (await q("SELECT * FROM marketplace_fee_signals WHERE source = 'seller_hub' AND label = 'platformFeeAdjustment'")).rows[0];

  it('a Seller Hub fee the model lacks is a signal and forces approval of an otherwise verified change', async () => {
    const changed = withUnknownFee(buildCards());
    changed.find(card => card.category === 'kurta').reverseShipping[0].local_fee = 21; // +1 with a documented date: would auto-apply
    const versionsBefore = (await versions()).length;
    const result = await run(changed, '2026-12-06', { effectiveDate: '2026-12-06', effectiveDateSource: 'documented' });
    expect(result.outcome).toBe('pending_approval');
    // The unknown fee is the only anomaly: it alone keeps this change from being applied.
    expect(result.anomalies).toEqual([expect.objectContaining({ type: 'unexpected_fee_family', severity: 'high', reason: expect.stringContaining('platformFeeAdjustment') })]);
    expect(await versions()).toHaveLength(versionsBefore);
    expect(await signal()).toMatchObject({ marketplace: 'flipkart', seller_account: 'default', location: 'settlement', occurrences: 1, status: 'open',
      sample: { sample: '{"slabs":{"asp":[{"value":5}]}}' } });
    expect((await q("SELECT parameters FROM worker_jobs WHERE job_type = 'RATE_CARD_SCRAPE'")).rows.map(r => r.parameters.fees)).toEqual([['platformFeeAdjustment']]);
    expect((await alerts()).filter(a => a.event_type === 'rate_anomaly_detected').length).toBeGreaterThanOrEqual(2); // the signal alert and the run alert
    expect((await runRow(result.extractionId)).anomalies.map(a => a.type)).toContain('unexpected_fee_family');
  });

  it('with no fee change the run stays validated and a repeat sighting only counts', async () => {
    const before = (await alerts()).length;
    const result = await run(withUnknownFee(buildCards()).map(card => card.category === 'kurta'
      ? { ...card, reverseShipping: card.reverseShipping.map((r, i) => (i === 0 ? { ...r, local_fee: 20 } : r)) } : card), '2026-12-07');
    expect(result).toMatchObject({ outcome: 'unchanged', status: 'validated' });
    expect((await signal()).occurrences).toBe(2);
    expect((await alerts()).length).toBe(before);
  });

  it('a same-day run held under an earlier decision rule is decided again; a repeat under the current rule is one row', async () => {
    const sellerAccount = 'rule-change';
    const cards = buildCards().map(card => ({ ...card, seller_account: sellerAccount }));
    // The row an earlier rule left for this account: the same fees and scope, held, identified without the rule version.
    const held = await q(`INSERT INTO rate_card_extractions (marketplace, seller_account, extraction_date, status, source, rate_cards, anomalies, approval_status, content_hash, effective_date, effective_date_source, alerted_at)
      VALUES ('flipkart', $1, '2026-12-08', 'anomalies_detected', 'desktop_worker', $2::jsonb, '[]', 'pending', $3, '2026-12-08', 'unknown', NOW()) RETURNING id`,
      [sellerAccount, JSON.stringify(cards), extractionContentHash(cards, '')]);
    const result = await run(cards, '2026-12-08', { sellerAccount });
    expect(result.outcome).toBe('published');
    expect(result.extractionId).not.toBe(held.rows[0].id);
    expect(await runRow(result.extractionId)).toMatchObject({ status: 'published', seller_account: sellerAccount, effective_date_source: 'observed' });
    expect((await run(cards, '2026-12-08', { sellerAccount })).outcome).toBe('duplicate');
  });

  it('a same-day replay of the same fees is decided again once the active card has changed, and corrects it', async () => {
    const sellerAccount = 'replay-after-change';
    const cards = buildCards().map(card => ({ ...card, seller_account: sellerAccount }));
    const first = await run(cards, '2026-12-07', { sellerAccount, effectiveDate: '2026-12-07' });
    expect(first.outcome).toBe('published');
    // A later backfill publish left an open commission band that the portal no longer reports.
    const band = (await q(`SELECT category, brand_name FROM rc_commission WHERE seller_account = $1 AND end_date IS NULL ORDER BY id LIMIT 1`, [sellerAccount])).rows[0];
    await q(`INSERT INTO rc_commission (marketplace, seller_account, category, brand_name, price_min, price_max, rate, start_date, end_date)
      VALUES ('flipkart', $1, $2, $3, 900000, 999999, 0.05, '2026-11-01', NULL)`, [sellerAccount, band.category, band.brand_name]);
    const replay = await run(cards, '2026-12-07', { sellerAccount, effectiveDate: '2026-12-07' });
    expect(replay.outcome).toBe('published');
    expect((await q(`SELECT end_date::text AS end_date FROM rc_commission WHERE seller_account = $1 AND price_min = 900000`, [sellerAccount])).rows[0].end_date).toBe('2026-12-06');
    // The same fees decided against the corrected card are one run.
    expect((await run(cards, '2026-12-07', { sellerAccount, effectiveDate: '2026-12-07' })).outcome).toBe('duplicate');
  });
});
