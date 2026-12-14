// New-fee signals and missed-run alerts on a real, isolated PostgreSQL schema.
// Runs only when RATECARD_TEST_DATABASE_URL points at the loopback ratecard_fixture database (CI service);
// imported from rateCardPostgresIntegration.test.js so the CI PostgreSQL job runs it.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { applyFeeSignalsSchema } from '../db/feeSignalsMigration.js';
import { applyRateCardMonitoringSchema } from '../db/rateCardMonitoringMigration.js';
import { acknowledgeFeeSignal, listFeeSignals, recordFeeSignals } from '../services/feeSignals.js';
import { alertMissedExtractions } from '../services/rateCardAlerts.js';

const url = process.env.RATECARD_TEST_DATABASE_URL;
describe.skipIf(!url)('Fee signals and missed-run alerts on real PostgreSQL', () => {
  let admin, pool, schema;
  const q = (sql, params) => pool.query(sql, params);
  const alerts = async () => (await q('SELECT event_type, recipient, subject, payload FROM rate_card_notification_log ORDER BY id')).rows;

  beforeAll(async () => {
    const target = new URL(url);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) || target.pathname !== '/ratecard_fixture') throw new Error('Integration tests require an isolated loopback ratecard_fixture database.');
    schema = `feesig_${randomUUID().replaceAll('-', '')}`;
    admin = new pg.Pool({ connectionString: url });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    // Production shapes (initDb.js) of the tables these features touch.
    await q(`CREATE TABLE worker_jobs (id BIGSERIAL PRIMARY KEY, idempotency_key TEXT UNIQUE, marketplace TEXT NOT NULL, seller_account TEXT NOT NULL DEFAULT 'default',
      job_type TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', priority INT NOT NULL DEFAULT 0, parameters JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_by TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await q(`CREATE TABLE rate_card_extractions (id BIGSERIAL PRIMARY KEY, marketplace TEXT NOT NULL DEFAULT 'flipkart', seller_account TEXT NOT NULL DEFAULT 'default',
      extraction_date DATE NOT NULL, extracted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), status TEXT NOT NULL DEFAULT 'staged', source TEXT NOT NULL DEFAULT 'desktop_worker',
      rate_cards JSONB NOT NULL DEFAULT '[]'::jsonb, parameters_summary JSONB NOT NULL DEFAULT '{}'::jsonb, dual_comparison JSONB NOT NULL DEFAULT '{}'::jsonb,
      anomalies JSONB NOT NULL DEFAULT '[]'::jsonb, version_id BIGINT, error_message TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await q(`CREATE TABLE rate_card_notification_log (id BIGSERIAL PRIMARY KEY, event_type TEXT NOT NULL, recipient TEXT NOT NULL, subject TEXT NOT NULL,
      payload JSONB NOT NULL DEFAULT '{}'::jsonb, status TEXT NOT NULL DEFAULT 'queued', provider_message_id TEXT, error_message TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(), sent_at TIMESTAMPTZ)`);
    await applyRateCardMonitoringSchema(pool);
    await applyFeeSignalsSchema(pool);
    await applyFeeSignalsSchema(pool); // migration is idempotent
  });
  afterAll(async () => {
    if (pool) await pool.end();
    if (admin) { if (schema) await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); }
  });

  const signals = [
    { location: 'Orders', label: 'Marketplace Fee Adjustment (Rs.)', sample: { sheet: 'Orders', header: 'Marketplace Fee Adjustment (Rs.)', nonZeroRows: 3, total: -42 } },
    { location: 'workbook', label: 'Penalties', sample: { sheet: 'Penalties', header: null } },
  ];

  it('rejects a source or status outside the allowed set', async () => {
    await expect(q("INSERT INTO marketplace_fee_signals (marketplace, source, label) VALUES ('flipkart', 'email', 'x')")).rejects.toThrow(/check/i);
    await expect(q("INSERT INTO marketplace_fee_signals (marketplace, source, label, status) VALUES ('flipkart', 'seller_hub', 'x', 'closed')")).rejects.toThrow(/check/i);
  });

  it('a first sighting is stored, alerted once and queues one scrape job linked to the signals', async () => {
    const result = await recordFeeSignals(pool, { marketplace: 'flipkart', source: 'settlement_upload', signals });
    expect(result.created.map(s => s.label)).toEqual(['Marketplace Fee Adjustment (Rs.)', 'Penalties']);
    expect(result.jobId).not.toBeNull();
    const jobs = (await q('SELECT * FROM worker_jobs')).rows;
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ job_type: 'RATE_CARD_SCRAPE', status: 'queued', priority: 5, created_by: 'fee-signal', marketplace: 'flipkart' });
    expect(jobs[0].idempotency_key).toMatch(/^newfee:flipkart:default:[0-9a-f]{16}$/);
    expect(jobs[0].parameters).toEqual({ reason: 'new_fee_signal', fees: ['Marketplace Fee Adjustment (Rs.)', 'Penalties'] });
    const rows = (await q('SELECT label, occurrences, status, worker_job_id, alerted_at IS NOT NULL AS alerted FROM marketplace_fee_signals ORDER BY id')).rows;
    expect(rows).toEqual(signals.map(s => ({ label: s.label, occurrences: 1, status: 'open', worker_job_id: jobs[0].id, alerted: true })));
    const queued = await alerts();
    expect(queued.map(a => a.event_type)).toEqual(['rate_anomaly_detected', 'whatsapp_rate_anomaly_detected']);
    expect(queued[0].payload.alert.changes.map(c => c.slab)).toEqual(['Marketplace Fee Adjustment (Rs.)', 'Penalties']);
  });

  it('a repeat counts occurrences and sends nothing; the same new-fee set never queues a second job', async () => {
    const again = await recordFeeSignals(pool, { marketplace: 'flipkart', source: 'settlement_upload', signals });
    expect(again).toMatchObject({ ok: true, created: [], jobId: null, alerted: 0 });
    expect((await q('SELECT occurrences FROM marketplace_fee_signals ORDER BY id')).rows.map(r => r.occurrences)).toEqual([2, 2]);
    expect(await alerts()).toHaveLength(2);
    // The same new fees on another account are that account's own signals and own scrape job.
    const other = await recordFeeSignals(pool, { marketplace: 'flipkart', sellerAccount: 'second', source: 'settlement_upload', signals });
    expect(other.created).toHaveLength(2);
    const jobs = (await q('SELECT id, seller_account, idempotency_key FROM worker_jobs ORDER BY id')).rows;
    expect(jobs.map(j => j.seller_account)).toEqual(['default', 'second']);
    expect(other.jobId).toBe(jobs[1].id);
    // A repeat for the second account queues nothing more.
    await recordFeeSignals(pool, { marketplace: 'flipkart', sellerAccount: 'second', source: 'settlement_upload', signals });
    expect((await q('SELECT count(*)::int AS n FROM worker_jobs')).rows[0].n).toBe(2);
  });

  it('lists and acknowledges signals', async () => {
    const [first] = await listFeeSignals(pool, { status: 'open' });
    const acked = await acknowledgeFeeSignal(pool, first.id, 'admin@test');
    expect(acked).toMatchObject({ status: 'acknowledged', acknowledged_by: 'admin@test' });
    expect((await listFeeSignals(pool, { status: 'acknowledged' })).map(s => s.id)).toEqual([first.id]);
    expect(await acknowledgeFeeSignal(pool, '999999', 'admin@test')).toBeNull();
  });

  it('alerts once per day for an account whose runs stopped, and never for one that ran recently', async () => {
    await q(`INSERT INTO rate_card_extractions (marketplace, seller_account, extraction_date, extracted_at, status) VALUES
      ('flipkart', 'default', CURRENT_DATE - 3, NOW() - INTERVAL '3 days', 'validated'),
      ('shopsy', 'default', CURRENT_DATE, NOW() - INTERVAL '2 hours', 'validated'),
      ('flipkart', 'old', CURRENT_DATE - 60, NOW() - INTERVAL '60 days', 'validated')`);
    const before = (await alerts()).length;
    const first = await alertMissedExtractions(pool);
    expect(first).toEqual([expect.objectContaining({ marketplace: 'flipkart', sellerAccount: 'default', deduped: false })]);
    const added = (await alerts()).slice(before);
    expect(added.map(a => a.event_type)).toEqual(['extraction_failed', 'whatsapp_extraction_failed']);
    expect(added[0].payload.alert.error).toMatch(/desktop app.*running and signed in to Seller Hub/);
    expect(added[0].payload.alert.extractionDate).toBe(new Date().toISOString().slice(0, 10));
    const second = await alertMissedExtractions(pool);
    expect(second).toEqual([expect.objectContaining({ marketplace: 'flipkart', deduped: true })]);
    expect((await alerts()).length).toBe(before + 2);
  });
});
