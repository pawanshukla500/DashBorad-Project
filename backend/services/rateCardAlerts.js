/**
 * Admin alerts for the marketplace fee-monitoring chain (Email + WhatsApp).
 *
 * Alerts go through an outbox in `rate_card_notification_log`:
 *  - enqueue: one row per channel, keyed by `dedupe_key`, so the same change,
 *    anomaly or failure is never sent twice;
 *  - dispatch: sends queued/failed rows, retrying with backoff up to
 *    MAX_ATTEMPTS. A missing provider config is a final `skipped` row (logged,
 *    not retried). Delivery is at-least-once: a crash between provider
 *    acceptance and the status update re-sends once.
 * The desktop worker has no provider credentials, so it only writes extraction
 * rows; `sweepExtractionAlerts` turns those into alerts on the server.
 */
import { createHash } from 'node:crypto';
import { getPool } from '../db/index.js';
import { deliverEmail, deliverWhatsApp, escapeHtml, printableValue } from './rateCardNotifications.js';

export const MAX_ALERT_ATTEMPTS = 5;
const BACKOFF_BASE_MINUTES = 5; // 5, 15, 45, 135 minutes between attempts
const MAX_ALERT_CHANGES = 50;

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const upper = value => String(value || '').toUpperCase();
const pct = value => (typeof value === 'number' && Number.isFinite(value) ? `${value > 0 ? '+' : ''}${value.toFixed(2)}%` : '—');
const money = value => (typeof value === 'number' && Number.isFinite(value) ? `${value > 0 ? '+' : ''}${value.toFixed(2)}` : '—');
const rupeeDelta = value => `${value > 0 ? '+' : value < 0 ? '−' : ''}₹${Math.abs(value).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const MAX_ALERT_WARNINGS = 10;

/** The impact analysis an alert carries: the total and the three largest changes by size. */
function slimImpact(impact) {
  if (!impact?.available || !Array.isArray(impact.items)) return null;
  const top = [...impact.items].sort((a, b) => Math.abs(b.estimatedMonthlyImpact) - Math.abs(a.estimatedMonthlyImpact)).slice(0, 3)
    .map(item => ({ type: item.type, category: item.category || null, slab: item.slab || null, basis: item.basis, ordersLast30Days: item.ordersLast30Days, estimatedMonthlyImpact: item.estimatedMonthlyImpact }));
  return { windowDays: impact.windowDays, total: impact.totalEstimatedMonthlyImpact, top };
}

/** A flagged rate-plan diff as an alert anomaly: names the marketplace fee, slab and both values. */
export function anomalyFromDiff(d) {
  return {
    type: `${d.table || d.type || 'rate'}_anomaly`,
    severity: 'high',
    reason: `${d.table || d.type} ${d.category || ''} ${d.slab ? `[${d.slab}] ` : ''}${printableValue(d.oldRate)} → ${printableValue(d.newRate)} (${d.difference || d.changeType || 'changed'}) exceeds the anomaly threshold`,
  };
}

export function alertEventType(alert) {
  if (alert.validationStatus === 'coverage_digest') return 'coverage_digest';
  if (alert.error || alert.validationStatus === 'incomplete_extraction') return 'extraction_failed';
  if (alert.anomalies?.length) return 'rate_anomaly_detected';
  return alert.autoApplied ? 'rate_card_updated' : 'rate_card_pending_approval';
}

/** Keep only what an alert renders: raw DB rows and full cards stay out of the log. */
export function slimAlert(alertData) {
  const slimChange = c => ({
    type: c.type || c.table || 'fee', changeType: c.changeType || null, category: c.category || null,
    brand: c.brand_name || c.brand || null, fulfilment: c.fulfilment_type || null, slab: c.slab || null,
    oldRate: c.oldRate ?? null, newRate: c.newRate ?? null, difference: c.difference || null,
    diffAmount: Number.isFinite(c.diffAmount) ? c.diffAmount : null,
    diffPercent: Number.isFinite(c.diffPercent) ? c.diffPercent : null,
    reason: c.recommendation || c.reason || null,
  });
  return {
    marketplace: alertData.marketplace || 'flipkart', sellerAccount: alertData.sellerAccount || 'default',
    extractionDate: alertData.extractionDate, effectiveDate: alertData.effectiveDate || alertData.extractionDate,
    effectiveDateSource: alertData.effectiveDateSource || null,
    validationStatus: alertData.validationStatus || 'anomalies_detected',
    anomalies: (alertData.anomalies || []).slice(0, MAX_ALERT_CHANGES).map(a => ({ type: a.type, severity: a.severity || null, reason: a.reason || a.type })),
    anomalyCount: (alertData.anomalies || []).length,
    changes: (alertData.changes || []).slice(0, MAX_ALERT_CHANGES).map(slimChange),
    changeCount: (alertData.changes || []).length,
    previousVersionName: alertData.previousVersionName || 'N/A',
    proposedVersionName: alertData.proposedVersionName || 'Pending Approval',
    autoApplied: Boolean(alertData.autoApplied), requiresApproval: alertData.requiresApproval ?? !alertData.autoApplied,
    approvedBy: alertData.approvedBy || null, extractionId: alertData.extractionId ?? null,
    error: alertData.error ? String(alertData.error).slice(0, 500) : null,
    impact: slimImpact(alertData.impact),
    validationWarnings: (alertData.validationWarnings || []).slice(0, MAX_ALERT_WARNINGS).map(String),
    // The stored list is capped; the pipeline passes the real total.
    warningCount: alertData.warningCount ?? (alertData.validationWarnings || []).length,
  };
}

/** Same change/anomaly/failure + same approval state = same key; a failure is per day. */
export function adminAlertDedupeKey(alert, channel) {
  const event = alertEventType(alert);
  // An undocumented effective date is just the run date: it must not make the same pending change look new every day.
  const effective = alert.effectiveDateSource && alert.effectiveDateSource !== 'documented' ? 'unverified' : alert.effectiveDate;
  return hash([event, alert.marketplace, alert.sellerAccount, channel, effective, alert.autoApplied,
    event === 'extraction_failed' ? [alert.extractionDate, alert.error, alert.validationStatus] : null,
    alert.changes.map(c => [c.type, c.category, c.brand, c.fulfilment, c.slab, c.changeType, c.oldRate, c.newRate]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    // Anomaly text can embed run-specific dates; the change list above already carries the detail.
    [...new Set(alert.anomalies.map(a => a.type))].sort()]);
}

export function buildAdminAlert(alert) {
  const isFailure = alertEventType(alert) === 'extraction_failed';
  const isDigest = alertEventType(alert) === 'coverage_digest';
  const hasAnomalies = alert.anomalies.length > 0;
  const approval = isDigest ? 'ℹ️ Daily coverage digest — informational, nothing applied'
    : alert.autoApplied ? '✅ Auto-applied (verified)'
    : alert.approvedBy ? `✅ Approved by ${alert.approvedBy}` : '⏳ Requires administrator approval';
  const badge = isDigest ? ['#2563eb', 'Coverage Digest']
    : isFailure ? ['#dc2626', 'Extraction Failed']
    : hasAnomalies ? ['#d97706', 'Requires Administrator Approval']
    : alert.autoApplied || alert.approvedBy ? ['#059669', alert.autoApplied ? 'Auto-Applied to DB' : 'Approved and Applied'] : ['#d97706', 'Pending Verification'];
  const icon = isDigest ? '📋' : isFailure ? '🚨' : hasAnomalies ? '⚠️' : 'ℹ️';
  const mp = upper(alert.marketplace);
  const subject = isDigest ? `📋 [DIGEST] ${mp} Rate Card Coverage (${alert.extractionDate})`
    : isFailure ? `🚨 [ALERT] ${mp} Fee Extraction Failed (${alert.extractionDate})`
    : hasAnomalies ? `⚠️ [ANOMALY ALERT] ${mp} Rate Card Shift: ${alert.anomalyCount} Anomaly Flagged (${alert.extractionDate})`
    : `ℹ️ [RATE UPDATE] ${mp} Rate Card: ${alert.changeCount} Parameter Change(s) (${alert.extractionDate})`;

  const changeText = c => {
    const slab = c.slab ? ` [${c.slab}]` : '';
    return `• *${c.type}* ${c.category || ''}${slab}: ${printableValue(c.oldRate)} → ${printableValue(c.newRate)} (Δ ${c.diffAmount != null ? money(c.diffAmount) : c.difference || '—'}${c.diffPercent != null ? `, ${pct(c.diffPercent)}` : ''})`;
  };
  const wa = [
    `${icon} *[ReconCentral] Rate Card Alert*`,
    `*Marketplace:* ${mp} (${alert.sellerAccount})`,
    `*Run Date:* ${alert.extractionDate}`,
    `*Effective Date:* ${alert.effectiveDate}${alert.effectiveDateSource && alert.effectiveDateSource !== 'documented' ? ' (not documented — admin must verify)' : ''}`,
    `*Status:* ${badge[1]}`,
    `*Previous Version:* ${alert.previousVersionName}`,
    `*Proposed Version:* ${alert.proposedVersionName}`,
    `*Approval:* ${approval}`,
    '',
  ];
  if (alert.error) wa.push(`*Failure Detail:* ${alert.error}`, '');
  if (hasAnomalies) {
    wa.push(`*Flagged Anomalies (${alert.anomalyCount}):*`, ...alert.anomalies.slice(0, 5).map(a => `• ${a.reason}`));
    if (alert.anomalyCount > 5) wa.push(`  _...and ${alert.anomalyCount - 5} more._`);
    wa.push('');
  }
  if (alert.changes.length) {
    wa.push(`*Fee Changes (${alert.changeCount}):*`, ...alert.changes.slice(0, 6).map(changeText));
    if (alert.changeCount > 6) wa.push(`  _...and ${alert.changeCount - 6} more._`);
  }
  const impactLine = item => `${item.type} ${item.category || ''}${item.slab ? ` [${item.slab}]` : ''}: ${rupeeDelta(item.estimatedMonthlyImpact)}/month on ${item.ordersLast30Days} ${item.basis === 'returns' ? 'returns (local fee, estimate)' : 'orders'}`;
  if (alert.impact) {
    wa.push('', `*Estimated impact (last ${alert.impact.windowDays} days of orders):* ${rupeeDelta(alert.impact.total)}/month`, ...alert.impact.top.map(item => `• ${impactLine(item)}`));
  }
  if (alert.validationWarnings.length) {
    wa.push('', `*Validation warnings (${alert.warningCount}):*`, ...alert.validationWarnings.slice(0, 5).map(w => `• ${w}`));
    if (alert.warningCount > 5) wa.push(`  _...and ${alert.warningCount - 5} more._`);
  }
  wa.push('', '🔗 Open ReconCentral to review and approve.');

  const cell = (v, bold) => `<td style="padding:8px 12px;border:1px solid #e2e8f0${bold ? ';font-weight:600' : ''}">${escapeHtml(v)}</td>`;
  const rows = alert.changes.map(c => `<tr>${cell(c.type, true)}${cell(`${c.category || 'All'}${c.slab ? ` (${c.slab})` : ''}`)}${cell(printableValue(c.oldRate))}${cell(printableValue(c.newRate), true)}${cell(c.diffAmount != null ? money(c.diffAmount) : c.difference || '—')}${cell(pct(c.diffPercent))}${cell(c.reason || '—')}</tr>`).join('');
  const th = t => `<th style="padding:8px 12px;border:1px solid #e2e8f0">${t}</th>`;
  const html = `
    <div style="font-family:Arial,sans-serif;color:#1e293b;max-width:760px;margin:0 auto;line-height:1.5">
      <div style="border-bottom:2px solid #902A4A;padding-bottom:12px;margin-bottom:16px">
        <h2 style="margin:0;color:#902A4A;font-size:20px">ReconCentral Rate Card Monitoring Alert</h2>
      </div>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:16px;margin-bottom:20px">
        <p style="margin:4px 0"><span style="background:${badge[0]};color:#ffffff;padding:3px 10px;border-radius:4px;font-size:12px;font-weight:bold">${escapeHtml(badge[1])}</span></p>
        <p style="margin:4px 0"><strong>Marketplace:</strong> ${escapeHtml(mp)} (${escapeHtml(alert.sellerAccount)})</p>
        <p style="margin:4px 0"><strong>Run date:</strong> ${escapeHtml(alert.extractionDate)} | <strong>Effective date:</strong> ${escapeHtml(alert.effectiveDate)}${alert.effectiveDateSource && alert.effectiveDateSource !== 'documented' ? ' <em>(not documented by the marketplace — admin must verify)</em>' : ''}</p>
        <p style="margin:4px 0"><strong>Version:</strong> ${escapeHtml(alert.previousVersionName)} → ${escapeHtml(alert.proposedVersionName)}</p>
        <p style="margin:4px 0"><strong>Approval status:</strong> ${escapeHtml(approval)}</p>
        ${alert.error ? `<p style="margin:8px 0 0;color:#dc2626"><strong>Error:</strong> ${escapeHtml(alert.error)}</p>` : ''}
      </div>
      ${hasAnomalies ? `<div style="background:#fffbeb;border-left:4px solid #f59e0b;padding:12px;margin-bottom:20px"><h4 style="margin:0 0 8px;color:#b45309">Flagged anomalies (${alert.anomalyCount})</h4><ul style="margin:0;padding-left:20px;font-size:13px;color:#92400e">${alert.anomalies.map(a => `<li>${escapeHtml(a.reason)}</li>`).join('')}</ul></div>` : ''}
      ${alert.impact ? `<div style="background:#fbe9f0;border-left:4px solid #902A4A;padding:12px;margin-bottom:20px"><h4 style="margin:0 0 8px;color:#902A4A">Estimated impact (last ${escapeHtml(alert.impact.windowDays)} days of orders): ${escapeHtml(rupeeDelta(alert.impact.total))}/month</h4><ul style="margin:0;padding-left:20px;font-size:13px">${alert.impact.top.map(item => `<li>${escapeHtml(impactLine(item))}</li>`).join('')}</ul><p style="margin:8px 0 0;font-size:12px;color:#64748b">Positive means higher fees. An estimate from recent orders, not a settlement figure.</p></div>` : ''}
      ${alert.validationWarnings.length ? `<div style="background:#f8fafc;border-left:4px solid #64748b;padding:12px;margin-bottom:20px"><h4 style="margin:0 0 8px">Validation warnings (${alert.warningCount})</h4><ul style="margin:0;padding-left:20px;font-size:13px">${alert.validationWarnings.map(w => `<li>${escapeHtml(w)}</li>`).join('')}</ul></div>` : ''}
      ${alert.changes.length ? `<h3 style="margin:16px 0 8px;font-size:16px">Fee changes (${alert.changeCount})</h3>
        <table style="width:100%;border-collapse:collapse;font-size:13px"><thead><tr style="background:#f1f5f9;text-align:left">${['Fee', 'Category / slab', 'Old', 'New', 'Abs diff', '% diff', 'Note'].map(th).join('')}</tr></thead><tbody>${rows}</tbody></table>` : '<p style="color:#64748b;font-style:italic">No individual fee changes in this alert.</p>'}
      <p style="margin-top:24px;font-size:12px;color:#94a3b8;border-top:1px solid #e2e8f0;padding-top:12px">Generated by the ReconCentral RateCard Monitoring &amp; Validation Engine.</p>
    </div>`;
  return { subject, text: wa.join('\n'), html, eventType: alertEventType(alert) };
}

async function withClient(pool, fn) {
  const source = pool || getPool();
  // A PoolClient (has release) is used as is; a Pool (or a scoped {connect}) lends one.
  const client = typeof source.release !== 'function' && typeof source.connect === 'function' ? await source.connect() : source;
  try { return await fn(client); } finally { if (client !== source) client.release(); }
}

const CHANNELS = [
  { channel: 'email', eventPrefix: '', subjectPrefix: '' },
  { channel: 'whatsapp', eventPrefix: 'whatsapp_', subjectPrefix: '[WhatsApp] ' },
];

/** Insert one outbox row per channel; an already-queued/sent identical alert is returned as `deduped`. */
export async function enqueueAdminRateCardAlert(pool, alertData) {
  const alert = slimAlert(alertData);
  const message = buildAdminAlert(alert);
  const results = {};
  await withClient(pool, async client => {
    for (const { channel, eventPrefix, subjectPrefix } of CHANNELS) {
      const key = adminAlertDedupeKey(alert, channel);
      const payload = { channel, alert, text: message.text, html: channel === 'email' ? message.html : undefined };
      const inserted = await client.query(
        `INSERT INTO rate_card_notification_log (event_type, recipient, subject, payload, status, dedupe_key, next_attempt_at)
         VALUES ($1, $2, $3, $4::jsonb, 'queued', $5, NOW())
         ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
         RETURNING id`,
        [`${eventPrefix}${message.eventType}`, channel === 'email' ? 'admin' : 'admin-whatsapp', `${subjectPrefix}${message.subject}`, JSON.stringify(payload), key]);
      results[channel] = inserted.rows[0] ? { id: inserted.rows[0].id, deduped: false } : { deduped: true };
    }
  });
  return results;
}

/** Send queued/failed rows that are due; returns what happened per row. */
export async function dispatchRateCardAlerts(pool, { limit = 10 } = {}) {
  return withClient(pool, async client => {
    const done = [];
    await client.query('BEGIN');
    try {
      const { rows } = await client.query(
        `SELECT id, subject, payload, attempts FROM rate_card_notification_log
          WHERE status IN ('queued','failed') AND dedupe_key IS NOT NULL AND attempts < $1
            AND (next_attempt_at IS NULL OR next_attempt_at <= NOW())
          ORDER BY id LIMIT $2 FOR UPDATE SKIP LOCKED`, [MAX_ALERT_ATTEMPTS, limit]);
      for (const row of rows) {
        const { channel, text, html } = row.payload || {};
        const subject = row.subject.replace(/^\[WhatsApp\] /, '');
        const r = channel === 'whatsapp'
          ? await deliverWhatsApp({ subject, text, payload: { alert: row.payload?.alert } })
          : await deliverEmail({ subject, text, html });
        const attempts = row.attempts + 1;
        const retryable = r.status === 'failed' && attempts < MAX_ALERT_ATTEMPTS;
        await client.query(
          `UPDATE rate_card_notification_log
              SET status = $2, attempts = $3, recipient = $4, provider_message_id = $5, error_message = $6,
                  sent_at = CASE WHEN $2 = 'accepted' THEN NOW() ELSE sent_at END,
                  next_attempt_at = CASE WHEN $7::int IS NULL THEN NULL ELSE NOW() + make_interval(mins => $7::int) END
            WHERE id = $1`,
          [row.id, r.status, attempts, r.recipient, r.providerMessageId || null, r.errorMessage || null,
            retryable ? BACKOFF_BASE_MINUTES * 3 ** (attempts - 1) : null]);
        done.push({ id: row.id, status: r.status, attempts, willRetry: retryable });
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    }
    return done;
  });
}

/** Enqueue then try to deliver now; failures stay queued for `dispatchRateCardAlerts`. */
export async function sendAdminRateCardAlert(pool, alertData) {
  const queued = await enqueueAdminRateCardAlert(pool, alertData);
  const delivered = await dispatchRateCardAlerts(pool).catch(error => {
    console.warn('[rate-card-alerts] dispatch failed; rows stay queued:', error.message);
    return [];
  });
  return { queued, delivered };
}

const diffsOf = row => row.dual_comparison?.vsActiveDb?.diffs || row.dual_comparison?.changes || [];

/** Raise alerts for extraction rows nobody has alerted about (desktop-worker runs, failures). */
export async function sweepExtractionAlerts(pool, { limit = 20 } = {}) {
  const swept = [];
  await withClient(pool, async client => {
    const { rows } = await client.query(
      `SELECT * FROM rate_card_extractions
        WHERE alerted_at IS NULL AND status IN ('anomalies_detected','incomplete','failed','published')
        ORDER BY id LIMIT $1`, [limit]);
    for (const row of rows) {
      const published = row.status === 'published';
      const failed = row.status === 'failed' || row.status === 'incomplete';
      const changes = diffsOf(row);
      // A published run with no recorded change set (e.g. an empty re-sync) has nothing to report.
      if (published && !changes.length) {
        await client.query('UPDATE rate_card_extractions SET alerted_at = NOW() WHERE id = $1', [row.id]);
        continue;
      }
      await enqueueAdminRateCardAlert(client, {
        marketplace: row.marketplace, sellerAccount: row.seller_account,
        extractionDate: String(row.extraction_date instanceof Date ? row.extraction_date.toISOString() : row.extraction_date).slice(0, 10),
        effectiveDate: row.effective_date ? String(row.effective_date instanceof Date ? row.effective_date.toISOString() : row.effective_date).slice(0, 10) : undefined,
        effectiveDateSource: row.effective_date_source || 'unknown',
        validationStatus: failed ? 'incomplete_extraction' : row.status, anomalies: row.anomalies || [], changes,
        proposedVersionName: row.dual_comparison?.publishedVersionName || undefined,
        autoApplied: published, requiresApproval: !published, extractionId: row.id,
        impact: row.dual_comparison?.analysis, validationWarnings: row.parameters_summary?.validation?.warnings,
        error: row.error_message || (row.status === 'incomplete' ? 'Incomplete extraction: required fee parameters are missing or invalid.' : null),
      });
      await client.query('UPDATE rate_card_extractions SET alerted_at = NOW() WHERE id = $1', [row.id]);
      swept.push(row.id);
    }
  });
  return swept;
}

/**
 * A marketplace account that ran in the last 30 days but not within `staleHours` has stopped
 * reporting (desktop app closed or signed out). One alert per account per day: the failure
 * dedupe key includes the date and the error text, which stay the same all day.
 */
export async function alertMissedExtractions(pool, { staleHours = 26 } = {}) {
  const today = new Date().toISOString().slice(0, 10);
  return withClient(pool, async client => {
    const { rows } = await client.query(
      `SELECT marketplace, seller_account, MAX(extracted_at) AS last_extracted_at
         FROM rate_card_extractions
        WHERE extracted_at > NOW() - INTERVAL '30 days'
        GROUP BY marketplace, seller_account
       HAVING MAX(extracted_at) < NOW() - make_interval(hours => $1::int)`, [staleHours]);
    const missed = [];
    for (const row of rows) {
      const last = row.last_extracted_at instanceof Date ? row.last_extracted_at.toISOString() : String(row.last_extracted_at);
      const queued = await enqueueAdminRateCardAlert(client, {
        marketplace: row.marketplace, sellerAccount: row.seller_account, extractionDate: today,
        validationStatus: 'incomplete_extraction', anomalies: [], changes: [], requiresApproval: false,
        error: `No rate-card extraction since ${last.slice(0, 16).replace('T', ' ')} UTC (expected at least every ${staleHours} hours). Open the ReconCentral desktop app on the worker PC and check that it is running and signed in to Seller Hub.`,
      });
      missed.push({ marketplace: row.marketplace, sellerAccount: row.seller_account, lastExtractedAt: last, deduped: Boolean(queued.email?.deduped) });
    }
    return missed;
  });
}

let lastCoverageDigestDate = null;

const REQUIRED_RC_TABLES = {
  commission: { table: 'rc_commission', dims: ['brand_name', 'price_min', 'price_max'] },
  fixed_fee: { table: 'rc_fixed_fee', dims: ['fulfilment_type', 'price_min', 'price_max'] },
  collection_fee: { table: 'rc_collection_fee', dims: ['fulfilment_type', 'price_min', 'price_max'] },
  pick_pack: { table: 'rc_pick_pack', dims: ['fulfilment_type', 'price_min', 'price_max'] },
  reverse_shipping: { table: 'rc_reverse_shipping', dims: ['weight_slab', 'price_min', 'price_max'] },
};

// Digest keys mirror the SQL report joins (lowercased raw category), not the
// JS canonical aliases: settlement SQL prices on raw categories, so an alias
// like sarees->sari must not hide a gap the SQL paths would miss. Shopsy rows
// strip their prefix only on the shopsy channel itself.
const digestKey = (cat, mp) => {
  let k = String(cat || '').trim().toLowerCase();
  if (mp === 'shopsy') k = k.replace(/^shopsy_/, '');
  return k;
};
const dimKey = (row, dims) => dims.map(d => String(row[d] ?? '')).join('|');

/**
 * Daily digest of rate-card hygiene: categories sold in orders with no active
 * rate (reconciliation silently defaults those to zero) and identical slabs
 * with overlapping open periods. One alert per day, only when something is
 * wrong. The day is recorded only after a successful sweep, so a failed
 * query retries on the next sweep instead of suppressing the whole day.
 */
export async function sweepCoverageDigest(pool) {
  const today = new Date().toISOString().slice(0, 10);
  if (lastCoverageDigestDate === today) return [];
  const anomalies = await withClient(pool, async client => {
    const found = [];
    // Amazon rates live outside these tables (Amazon FC settings), and its
    // order categories are VB master names — including it would flag every
    // Amazon category as a false gap.
    const { rows: accountRows } = await client.query(`
      SELECT DISTINCT marketplace, COALESCE(NULLIF(TRIM(seller_account), ''), 'default') AS account
        FROM orders WHERE marketplace <> 'amazon' ORDER BY 1, 2 LIMIT 50`);
    for (const { marketplace, account } of accountRows) {
      const { rows: orderRows } = await client.query(`
        SELECT DISTINCT category FROM orders
         WHERE marketplace = $1 AND COALESCE(NULLIF(TRIM(seller_account), ''), 'default') = $2
           AND category IS NOT NULL AND category != ''`, [marketplace, account]);
      const sold = new Set(orderRows.map(r => digestKey(r.category, marketplace)).filter(Boolean));
      if (!sold.size) continue;
      // The fee loader falls back to 'default' rows for non-default accounts
      // (loadFromDb), so coverage checks the same account set engines price from.
      const rateAccounts = account === 'default' ? ['default'] : [account, 'default'];
      // Shopsy-prefixed raws stored under flipkart price from the shopsy
      // channel; check them against shopsy rows instead of dropping them.
      const shopsySold = marketplace === 'flipkart' ? [...sold].filter(c => c.startsWith('shopsy_')) : [];
      // A fee type with no rows at all for this channel is not charged there
      // (e.g. Myntra collection fee) — flagging it daily would be pure noise.
      const presentTypes = new Set();
      for (const [type, { table }] of Object.entries(REQUIRED_RC_TABLES)) {
        const channels = shopsySold.length ? [marketplace, 'shopsy'] : [marketplace];
        for (const channel of channels) {
          const { rows: countRows } = await client.query(
            `SELECT COUNT(*)::int AS c FROM ${table} WHERE marketplace = $1 AND COALESCE(NULLIF(TRIM(seller_account), ''), 'default') = ANY($2::text[])`,
            [channel, rateAccounts]);
          if (countRows[0]?.c > 0) presentTypes.add(type);
        }
      }
      for (const [type, { table, dims }] of Object.entries(REQUIRED_RC_TABLES)) {
        if (!presentTypes.has(type)) continue;
        const activeSql = mp => `
          SELECT DISTINCT category FROM ${table}
           WHERE marketplace = $1 AND COALESCE(NULLIF(TRIM(seller_account), ''), 'default') = ANY($2::text[])
             AND (start_date IS NULL OR start_date <= CURRENT_DATE)
             AND (end_date IS NULL OR end_date >= CURRENT_DATE)`;
        const { rows: activeRows } = await client.query(activeSql(marketplace), [marketplace, rateAccounts]);
        const covered = new Set(activeRows.map(r => digestKey(r.category, marketplace)).filter(Boolean));
        let shopsyCovered = covered;
        if (shopsySold.length) {
          const { rows: shopsyRows } = await client.query(activeSql('shopsy'), ['shopsy', rateAccounts]);
          // Keyed under flipkart so the shopsy_ prefix survives for comparison.
          shopsyCovered = new Set(shopsyRows.map(r => digestKey(r.category, 'flipkart')).filter(Boolean));
        }
        const gaps = [...sold]
          .filter(c => !(c.startsWith('shopsy_') ? shopsyCovered : covered).has(c))
          .sort();
        if (gaps.length) {
          found.push({
            type: 'coverage_gap', severity: 'high',
            reason: `${marketplace} (${account}) ${type}: no active rate for ${gaps.join(', ')} — reconciliation defaults these to zero.`,
          });
        }
        // Overlaps only count within an identical slab (same brand/fulfilment/
        // price band/weight): different slabs per category are valid rates.
        const collectOverlaps = async (channel, keyMp, labelMp) => {
          const { rows: openRows } = await client.query(`
            SELECT category, start_date, ${dims.join(', ')} FROM ${table}
             WHERE marketplace = $1 AND COALESCE(NULLIF(TRIM(seller_account), ''), 'default') = ANY($2::text[])
               AND end_date IS NULL AND (start_date IS NULL OR start_date <= CURRENT_DATE)
             LIMIT 500`, [channel, rateAccounts]);
          const groups = new Map();
          for (const row of openRows) {
            const cat = digestKey(row.category, keyMp);
            if (!cat) continue;
            const gk = `${cat}|${dimKey(row, dims)}`;
            if (!groups.has(gk)) groups.set(gk, { cat, starts: new Set() });
            groups.get(gk).starts.add(row.start_date ? String(row.start_date).slice(0, 10) : 'no-date');
          }
          for (const { cat, starts } of groups.values()) {
            if (starts.size > 1) {
              found.push({
                type: 'overlap', severity: 'medium',
                reason: `${labelMp} (${account}) ${type} ${cat}: ${starts.size} open periods overlap — auto-close the earlier ones on Rate Cards.`,
              });
            }
          }
        };
        await collectOverlaps(marketplace, marketplace, marketplace);
        if (shopsySold.length) await collectOverlaps('shopsy', 'flipkart', 'shopsy');
      }
    }
    if (found.length) {
      await enqueueAdminRateCardAlert(client, {
        marketplace: 'all', sellerAccount: 'all', extractionDate: today, effectiveDate: today,
        validationStatus: 'coverage_digest', anomalies: found, changes: [], requiresApproval: false, autoApplied: false,
      });
    }
    return found;
  });
  lastCoverageDigestDate = today;
  return anomalies;
}

/**
 * Background sweeper: alerts for runs written by the desktop worker, then delivery and
 * retry of anything due. Production-style environments only (the caller gates it) so a
 * development backend pointed at a shared database never sends alerts.
 * `RATE_CARD_ALERT_SWEEP_MS=0` disables it; the interval is clamped to at least 30 s.
 */
export function startRateCardAlertSweeper(pool, env = process.env) {
  const configured = Number(env.RATE_CARD_ALERT_SWEEP_MS ?? 300_000);
  if (!Number.isFinite(configured) || configured <= 0) return null;
  const timer = setInterval(() => {
    // Each step is isolated: a failing check must never hold back delivery of queued alerts.
    sweepExtractionAlerts(pool)
      .catch(error => console.warn('[rate-card-alerts] extraction sweep failed:', error.message))
      .then(() => alertMissedExtractions(pool).catch(error => console.warn('[rate-card-alerts] missed-run check failed:', error.message)))
      .then(() => sweepCoverageDigest(pool).catch(error => console.warn('[rate-card-alerts] coverage digest failed:', error.message)))
      .then(() => import('./feeSignals.js').then(m => m.alertPendingFeeSignals(pool)))
      .then(() => dispatchRateCardAlerts(pool))
      .catch(error => console.warn('[rate-card-alerts] sweep failed:', error.message));
  }, Math.max(configured, 30_000));
  timer.unref?.();
  return timer;
}
