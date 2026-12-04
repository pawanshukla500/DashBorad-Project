/**
 * New-fee signals: a fee the rate card does not model, seen in a settlement
 * upload (unknown column or sheet) or in a Seller Hub response (unknown fee
 * family). Stored in `marketplace_fee_signals` (migration `2026.12.fee-signals-1`).
 *
 * Every open signal is alerted once and, for a marketplace we can scrape, queues
 * one rate-card scrape job per account. `alerted_at` is set only after the alert
 * is queued, so a failed alert is retried by the sweeper. A repeat sighting only
 * counts. Recording a signal never fails the caller.
 */
import { createHash } from 'node:crypto';
import { forEachDbBatch } from '../utils/dbBatch.js';
import { sendAdminRateCardAlert } from './rateCardAlerts.js';

export const FEE_SIGNAL_SOURCES = ['settlement_upload', 'seller_hub'];
export const FEE_SIGNAL_STATUSES = ['open', 'acknowledged'];
const SCRAPABLE_MARKETPLACES = ['flipkart', 'shopsy'];
const SOURCE_LABEL = { settlement_upload: 'a settlement upload', seller_hub: 'a Seller Hub rate-card response' };
const MAX_LABEL = 200;
const MAX_SAMPLE_JSON = 4000;

const clip = (value, max) => String(value ?? '').trim().slice(0, max);
// Labels come from uploaded files: keep the stored sample bounded.
const boundedSample = sample => {
  const json = JSON.stringify(sample ?? {});
  return json.length <= MAX_SAMPLE_JSON ? json : JSON.stringify({ truncated: json.slice(0, MAX_SAMPLE_JSON) });
};
const summary = sample => clip(JSON.stringify(sample ?? {}), 120);

/**
 * Upsert signals, then alert every open signal of this scope that was never alerted.
 * Returns { ok, created, open, jobId, alerted }; `open` lists the labels still open, so an
 * acknowledged fee no longer gates approval. Never throws.
 */
export async function recordFeeSignals(pool, { marketplace, sellerAccount = 'default', source, signals = [] } = {}) {
  const result = { ok: false, created: [], open: [], jobId: null, alerted: 0 };
  try {
    const mp = clip(marketplace, 64).toLowerCase();
    const account = clip(sellerAccount, 128) || 'default';
    if (!mp || !FEE_SIGNAL_SOURCES.includes(source)) throw new Error(`invalid fee signal scope (${mp || 'no marketplace'}, ${source})`);
    // One row per (location, label): duplicates in one ON CONFLICT DO UPDATE would abort the insert.
    const unique = new Map();
    for (const s of Array.isArray(signals) ? signals : []) {
      const label = clip(s?.label, MAX_LABEL);
      const location = clip(s?.location, MAX_LABEL);
      if (label && !unique.has(`${location}\u0000${label}`)) unique.set(`${location}\u0000${label}`, { location, label, sample: boundedSample(s.sample) });
    }
    const rows = [...unique.values()];
    if (!rows.length) return result;

    await forEachDbBatch(rows, 3, async batch => {
      const params = [mp, account, source];
      const groups = batch.map(s => {
        params.push(s.location, s.label, s.sample);
        const n = params.length;
        return `($1, $2, $3, $${n - 2}, $${n - 1}, $${n}::jsonb)`;
      });
      const { rows: upserted } = await pool.query(
        `INSERT INTO marketplace_fee_signals (marketplace, seller_account, source, location, label, sample)
         VALUES ${groups.join(', ')}
         ON CONFLICT (marketplace, seller_account, source, location, label) DO UPDATE
           SET occurrences = marketplace_fee_signals.occurrences + 1, last_seen_at = NOW(), sample = EXCLUDED.sample
         RETURNING id, location, label, sample, status, (xmax = 0) AS inserted`, params);
      result.created.push(...upserted.filter(r => r.inserted).map(({ inserted, status, ...r }) => r));
      result.open.push(...upserted.filter(r => r.status === 'open').map(r => r.label));
    });
    const alerted = await alertPendingFeeSignals(pool, { marketplace: mp, sellerAccount: account, source });
    result.jobId = alerted.jobIds[0] ?? null;
    result.alerted = alerted.alerted;
    result.ok = true;
  } catch (error) {
    console.warn('[fee-signals] not recorded:', error.message);
  }
  return result;
}

/**
 * Alert (and, for a scrapable marketplace, queue one scrape job for) open signals that
 * were never alerted. A scope narrows it to one marketplace account and source; with no
 * scope it sweeps every scope. Never throws.
 */
export async function alertPendingFeeSignals(pool, scope = {}) {
  const outcome = { alerted: 0, jobIds: [] };
  try {
    const params = [];
    const where = ['alerted_at IS NULL', "status = 'open'"];
    if (scope.marketplace) { params.push(scope.marketplace); where.push(`marketplace = $${params.length}`); }
    if (scope.sellerAccount) { params.push(scope.sellerAccount); where.push(`seller_account = $${params.length}`); }
    if (scope.source) { params.push(scope.source); where.push(`source = $${params.length}`); }
    const { rows } = await pool.query(
      `SELECT id, marketplace, seller_account, source, location, label, sample, worker_job_id
         FROM marketplace_fee_signals WHERE ${where.join(' AND ')} ORDER BY id LIMIT 200`, params);
    const groups = new Map();
    for (const row of rows) {
      const key = `${row.marketplace}\u0000${row.seller_account}\u0000${row.source}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    for (const pending of groups.values()) {
      const { marketplace: mp, seller_account: account, source } = pending[0];
      let jobId = pending.find(s => s.worker_job_id != null)?.worker_job_id ?? null;
      if (jobId == null && SCRAPABLE_MARKETPLACES.includes(mp)) {
        try {
          jobId = await queueScrapeJob(pool, mp, account, pending);
        } catch (error) {
          console.warn('[fee-signals] scrape job not queued:', error.message);
        }
      }
      try {
        await sendAdminRateCardAlert(pool, {
          marketplace: mp, sellerAccount: account, extractionDate: new Date().toISOString().slice(0, 10), effectiveDateSource: 'unknown',
          validationStatus: 'anomalies_detected', requiresApproval: true, proposedVersionName: 'Rate card model update needed',
          anomalies: pending.map(s => ({
            type: 'new_fee_type', severity: 'high',
            reason: `New ${mp.toUpperCase()} fee in ${SOURCE_LABEL[source]}: "${s.label}" (${s.location || 'no location'}). The rate card does not model it.${jobId ? ` Rate-card scrape job ${jobId} queued.` : ''}`,
          })),
          changes: pending.map(s => ({ type: 'new_fee', category: s.location, slab: s.label, changeType: 'ADDED', newRate: summary(s.sample) })),
        });
        await pool.query('UPDATE marketplace_fee_signals SET alerted_at = NOW() WHERE id = ANY($1::bigint[])', [pending.map(s => s.id)]);
        outcome.alerted += pending.length;
        if (jobId != null) outcome.jobIds.push(jobId);
      } catch (error) {
        console.warn('[fee-signals] alert not queued; the sweeper retries it:', error.message);
      }
    }
  } catch (error) {
    console.warn('[fee-signals] pending alerts not checked:', error.message);
  }
  return outcome;
}

/** One scrape job per account and new-fee set; the idempotency key makes a repeat a no-op. */
async function queueScrapeJob(pool, marketplace, sellerAccount, created) {
  const labels = [...new Set(created.map(s => s.label))].sort();
  const key = `newfee:${marketplace}:${sellerAccount}:${createHash('sha256').update(JSON.stringify(labels)).digest('hex').slice(0, 16)}`;
  const inserted = await pool.query(
    `INSERT INTO worker_jobs (idempotency_key, marketplace, seller_account, job_type, status, priority, parameters, created_by)
     VALUES ($1, $2, $3, 'RATE_CARD_SCRAPE', 'queued', 5, $4::jsonb, 'fee-signal')
     ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
    [key, marketplace, sellerAccount, JSON.stringify({ reason: 'new_fee_signal', fees: labels })]);
  const jobId = inserted.rows[0]?.id ?? (await pool.query('SELECT id FROM worker_jobs WHERE idempotency_key = $1', [key])).rows[0]?.id ?? null;
  if (jobId != null) {
    await pool.query('UPDATE marketplace_fee_signals SET worker_job_id = $1 WHERE id = ANY($2::bigint[])', [jobId, created.map(s => s.id)]);
  }
  return jobId;
}

export async function listFeeSignals(pool, { status, limit } = {}) {
  const params = [Math.min(Math.max(Number.parseInt(limit, 10) || 100, 1), 500)];
  let where = '';
  if (FEE_SIGNAL_STATUSES.includes(status)) { params.push(status); where = 'WHERE status = $2'; }
  const { rows } = await pool.query(
    `SELECT * FROM marketplace_fee_signals ${where} ORDER BY last_seen_at DESC, id DESC LIMIT $1`, params);
  return rows;
}

/** Mark a signal handled; returns the row, or null for an unknown id. */
export async function acknowledgeFeeSignal(pool, id, actor) {
  const { rows } = await pool.query(
    `UPDATE marketplace_fee_signals SET status = 'acknowledged', acknowledged_by = $2, acknowledged_at = NOW()
      WHERE id = $1 RETURNING *`, [id, actor || null]);
  return rows[0] || null;
}
