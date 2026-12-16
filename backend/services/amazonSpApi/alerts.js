/**
 * Email alerts for the Amazon sync, through the same outbox as the rate-card alerts
 * (`rate_card_notification_log`: dedupe key, retry with backoff, Resend delivery).
 *  - failed: a finished run ended `partial` or `error` (one alert per run);
 *  - missed: this week's scheduled slot passed {MISSED_AFTER_HOURS} h ago and no run has succeeded since it
 *    (one alert per slot), unless a run is still going.
 * Never throws: an alert problem must not stop or fail a sync.
 */
import { dispatchRateCardAlerts } from '../rateCardAlerts.js';
import { escapeHtml } from '../rateCardNotifications.js';

export const MISSED_AFTER_HOURS = 6;

const failures = summary => Object.entries(summary || {})
  .filter(([, v]) => v?.failed)
  .map(([stream, v]) => `${stream}: ${String(v.failed).slice(0, 300)}`);

export function buildFailedAlert(run) {
  const lines = failures(run.summary);
  if (run.error_msg) lines.push(String(run.error_msg).slice(0, 300));
  const text = [`Amazon sync run #${run.id} (${run.trigger}) finished as "${run.status}".`, ...lines.map(l => `- ${l}`),
    'The next run resumes from the last good window. Open Amazon sync status in ReconCentral for the failing chunks.'].join('\n');
  return { key: `amazon_sync_failed:${run.id}`, eventType: 'amazon_sync_failed', subject: `[ReconCentral] Amazon sync run #${run.id} ${run.status}`, text,
    html: `<p>${escapeHtml(text).replace(/\n/g, '<br>')}</p>` };
}

export function buildMissedAlert(slot) {
  const day = slot.toISOString().slice(0, 10);
  const text = `The weekly Amazon sync scheduled for ${day} has not completed successfully. Check Amazon sync status in ReconCentral; a manual run can be started there.`;
  return { key: `amazon_sync_missed:${day}`, eventType: 'amazon_sync_missed', subject: `[ReconCentral] Amazon sync missed for ${day}`, text, html: `<p>${escapeHtml(text)}</p>` };
}

async function enqueue(pool, a) {
  const r = await pool.query(
    `INSERT INTO rate_card_notification_log (event_type, recipient, subject, payload, status, dedupe_key, next_attempt_at)
     VALUES ($1, 'admin', $2, $3::jsonb, 'queued', $4, NOW()) ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING RETURNING id`,
    [a.eventType, a.subject, JSON.stringify({ channel: 'email', text: a.text, html: a.html }), a.key]);
  return r.rows.length > 0;
}

/** @param slot most recent scheduled slot (Date). Returns the alert keys newly queued. */
export async function raiseSyncAlerts(pool, { now = new Date(), slot, log = console } = {}) {
  const queued = [];
  try {
    const failed = await pool.query(
      `SELECT id, trigger, status, summary, error_msg FROM amazon_sync_runs
        WHERE status IN ('partial','error') AND started_at > NOW() - INTERVAL '14 days' ORDER BY id DESC LIMIT 5`);
    for (const run of failed.rows) { const a = buildFailedAlert(run); if (await enqueue(pool, a)) queued.push(a.key); }

    if (slot && +now - +slot >= MISSED_AFTER_HOURS * 3_600_000) {
      const { rows: [s] } = await pool.query(
        `SELECT COUNT(*) FILTER (WHERE status = 'ok' AND started_at >= $1)::int AS ok,
                COUNT(*) FILTER (WHERE status = 'running')::int AS running FROM amazon_sync_runs`, [slot]);
      if (!s.ok && !s.running) { const a = buildMissedAlert(slot); if (await enqueue(pool, a)) queued.push(a.key); }
    }
    if (queued.length) await dispatchRateCardAlerts(pool);
  } catch (error) {
    log.warn?.('[amazon-sync] alert check failed:', error.message);
  }
  return queued;
}
