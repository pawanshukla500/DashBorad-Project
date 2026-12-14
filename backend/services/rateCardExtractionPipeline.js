/**
 * Extraction -> normalization -> comparison -> anomaly -> verification/approval
 * -> rate-card update -> alerts -> audit, in one place.
 *
 * Rules this enforces (see docs/RATE_CARD_FEE_MONITORING.md):
 *  - A failed or incomplete run is logged and alerted, never treated as a fee change.
 *  - Every run is compared with BOTH the last validated run (not "yesterday") and
 *    the active database rate card.
 *  - No change = no new version. A repeat of the same fees on the same day under the same decision rule is one row.
 *  - Only a verified change (complete extraction, marketplace-documented effective
 *    date, no anomaly) is applied automatically; anything uncertain waits for an
 *    administrator, who also supplies the effective date when it is unknown.
 *  - Every decision is appended to the run's `decision_log`.
 */
import { compareScrapedRatesWithActive } from './rateCardCanonicalEngine.js';
import { validateRateObservations } from './rateCardObservationPlan.js';
import { publishRateCardObservations } from './rateCardPublisher.js';
import { sendAdminRateCardAlert } from './rateCardAlerts.js';
import { recordFeeSignals } from './feeSignals.js';
import { estimateFeeImpact } from './rateCardImpact.js';
import {
  compileDailyValidationReport, decisionContentHash, extractionContentHash, getLastValidatedExtraction, parseRateNumber,
  repeatRunOf, saveRateCardExtraction, validateExtractionCompleteness,
} from './rateCardDailyValidation.js';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
/** Version of the automatic decision rule: bump it when what is applied, held or alerted changes, or what makes a run a repeat, so a run held under an older rule is decided again. */
const DECISION_RULE_VERSION = 3;
const TABLE_TYPE = { rc_commission: 'commission', rc_fixed_fee: 'fixed_fee', rc_collection_fee: 'collection_fee', rc_reverse_shipping: 'reverse_shipping', rc_pick_pack: 'pick_pack' };
const pipelineError = (status, code, message) => Object.assign(new Error(message), { status, code });
const validDate = value => {
  const parsed = ISO_DATE.test(value || '') ? new Date(`${value}T00:00:00Z`) : null;
  return Boolean(parsed) && !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};

const decision = (action, detail = {}) => ({ at: new Date().toISOString(), action, ...detail });
const MAX_STORED_ISSUES = 50;
/** Table/format findings kept on the run (parameters_summary.validation) for the approval panel and alerts. */
const validationSummary = ({ errors = [], warnings = [] } = {}) => ({
  errors: errors.slice(0, MAX_STORED_ISSUES), warnings: warnings.slice(0, MAX_STORED_ISSUES), errorCount: errors.length, warningCount: warnings.length,
});

async function withClient(pool, fn) {
  const client = await pool.connect();
  try { return await fn(client); } finally { client.release(); }
}

/** Plan diffs without the raw database rows: what we store, alert on and show an admin. */
export const slimDiff = d => ({
  table: d.table, type: TABLE_TYPE[d.table] || d.table, category: d.category, brand_name: d.brand_name ?? null,
  fulfilment_type: d.fulfilment_type ?? null, slab: d.slab, changeType: d.changeType, oldRate: d.oldRate, newRate: d.newRate,
  difference: d.difference, diffAmount: d.diffAmount, diffPercent: d.diffPercent, anomaly: Boolean(d.anomaly), recommendation: d.recommendation,
});

/** Seller Hub fee families the rate card does not model, from `portalEvidence[].unknownFees` (first sample per key). */
export function collectUnknownFees(cards) {
  const found = new Map();
  for (const card of cards || []) {
    for (const evidence of Array.isArray(card?.portalEvidence) ? card.portalEvidence : []) {
      for (const fee of Array.isArray(evidence?.unknownFees) ? evidence.unknownFees : []) {
        const key = typeof fee?.key === 'string' ? fee.key.trim() : '';
        if (key && !found.has(key)) found.set(key, String(fee.sample ?? '').slice(0, 2000));
      }
    }
  }
  return [...found].map(([key, sample]) => ({ key, sample }));
}

async function markAlerted(pool, extractionId) {
  if (extractionId != null) await pool.query('UPDATE rate_card_extractions SET alerted_at = NOW() WHERE id = $1', [extractionId]).catch(() => {});
}

async function setRunState(pool, id, { status, approvalStatus, error, log }) {
  await pool.query(
    `UPDATE rate_card_extractions SET status = $2, approval_status = COALESCE($3, approval_status),
            error_message = COALESCE($4, error_message), decision_log = decision_log || $5::jsonb WHERE id = $1`,
    [id, status, approvalStatus || null, error || null, JSON.stringify(log || [])]);
}

/**
 * Process one extraction run. `cards` are the normalized Seller Hub observations.
 * Never throws for a bad extraction (that is an outcome); throws only for bad input.
 */
export async function processRateCardExtraction(pool, input = {}) {
  const marketplace = String(input.marketplace || 'flipkart').toLowerCase();
  const sellerAccount = String(input.sellerAccount || 'default').trim() || 'default';
  const extractionDate = input.extractionDate || new Date().toISOString().slice(0, 10);
  const source = input.source || 'desktop_worker';
  const actor = input.actor || 'rate-card-pipeline';
  if (!validDate(extractionDate)) throw pipelineError(400, 'INVALID_EXTRACTION_DATE', 'extractionDate must be a real YYYY-MM-DD date.');
  if (input.effectiveDate != null && !validDate(input.effectiveDate)) throw pipelineError(400, 'INVALID_EFFECTIVE_DATE', 'effectiveDate must be a real YYYY-MM-DD date.');
  const cards = Array.isArray(input.cards) ? input.cards : [];
  const effectiveDate = input.effectiveDate || extractionDate;
  // A documented date is used as is. Without one the run date is the observed effective date, recorded as such.
  const effectiveDateSource = input.effectiveDate ? (input.effectiveDateSource || 'documented') : 'observed';
  // The same fees read as a category-limited run mean something different, and a run is decided by one rule version: both identify it.
  const contentHash = cards.length ? extractionContentHash(cards, `${input.scopedRun ? 'scoped' : 'full'}|rule-${DECISION_RULE_VERSION}`) : undefined;
  const scope = { marketplace, sellerAccount, extractionDate, effectiveDate, effectiveDateSource, contentHash };

  const finishWithoutChange = async ({ status, error, log, outcome, validation, validationStatus = 'incomplete_extraction' }) => {
    const saved = await saveRateCardExtraction(pool, {
      ...scope, status, source, rateCards: cards, errorMessage: error, decisionLog: [...log],
      parametersSummary: { ...(input.jobId != null ? { jobId: String(input.jobId) } : {}), ...(validation ? { validation } : {}) },
    }, { strict: true });
    if (saved.duplicate) return { outcome: 'duplicate', extractionId: saved.id, status: saved.status };
    await sendAdminRateCardAlert(pool, { ...scope, validationStatus, error, anomalies: [], changes: [], extractionId: saved.id, validationWarnings: validation?.warnings, warningCount: validation?.warningCount });
    await markAlerted(pool, saved.id);
    return { outcome, extractionId: saved.id, status, error };
  };

  // 1. A run that produced nothing is a failure, not "all fees removed".
  if (input.runError || !cards.length) {
    const error = String(input.runError || 'No rate cards were extracted.').slice(0, 500);
    return finishWithoutChange({ status: 'failed', error, outcome: 'failed', log: [decision('run_failed', { error })] });
  }

  // A fee family the model lacks is recorded (and alerted once) whatever this run's outcome.
  // Only fees the admin has not acknowledged gate approval; if recording failed, all of them do.
  const seenFees = collectUnknownFees(cards);
  let unknownFees = seenFees;
  if (seenFees.length) {
    const signal = await recordFeeSignals(pool, { marketplace, sellerAccount, source: 'seller_hub',
      signals: seenFees.map(f => ({ location: 'settlement', label: f.key, sample: { sample: f.sample } })) });
    if (signal.ok) unknownFees = seenFees.filter(f => signal.open.includes(f.key));
  }

  // 2. Normalize and cross-check against the source report (portal response evidence).
  const observations = cards.map(card => ({ ...card, effectiveDate }));
  const completeness = validateExtractionCompleteness(cards);
  const validation = validationSummary(completeness);
  let sourceError = null;
  try { validateRateObservations(observations, { marketplace, sellerAccount, complete: true }); } catch (e) { sourceError = e.message; }
  if (!completeness.valid || sourceError) {
    const error = [...completeness.errors, sourceError].filter(Boolean).join('; ').slice(0, 500);
    return finishWithoutChange({ status: 'incomplete', error, outcome: 'incomplete', validation, log: [decision('incomplete_extraction', { error })] });
  }

  // 4. Dual comparison: last validated run (gap-aware) + active database rates.
  const previous = await getLastValidatedExtraction(pool, { marketplace, sellerAccount, beforeDate: extractionDate });
  const plan = await withClient(pool, client => compareScrapedRatesWithActive(observations, { marketplace, sellerAccount, effectiveDate, dbClient: client }));
  // 4b. A repeat of the same fees on the same day changes nothing while the active card decides it the same way. The active card
  // can change after a run (a backfilled earlier date does that): then the same fees are a new decision with its own identity.
  const scopeRule = `${input.scopedRun ? 'scoped' : 'full'}|rule-${DECISION_RULE_VERSION}`;
  const priorRuns = (await pool.query(
    `SELECT id, status, content_hash, plan_fingerprint FROM rate_card_extractions
      WHERE marketplace = $1 AND seller_account = $2 AND extraction_date = $3::date AND content_hash IS NOT NULL`,
    [marketplace, sellerAccount, extractionDate])).rows;
  const repeat = repeatRunOf(priorRuns, { cards, discriminator: scopeRule, planFingerprint: plan.fingerprint, planHasChanges: plan.hasChanges });
  if (repeat) {
    // The run still happened: keep liveness (missed-run alerts) current.
    await pool.query('UPDATE rate_card_extractions SET extracted_at = NOW() WHERE id = $1', [repeat.id]).catch(() => {});
    return { outcome: 'duplicate', extractionId: repeat.id, status: repeat.status };
  }
  scope.contentHash = decisionContentHash(cards, scopeRule, plan.fingerprint);
  const detection = plan.diffs.map(d => ({ ...d, type: TABLE_TYPE[d.table] || d.table, oldRate: parseRateNumber(d.oldRate), newRate: parseRateNumber(d.newRate) }));
  const report = compileDailyValidationReport({
    currentCards: cards, previousExtractionRecord: previous, activeDbChanges: detection,
    options: { marketplace, sellerAccount, currentDate: extractionDate, effectiveDate, effectiveDateSource, scopedRun: Boolean(input.scopedRun) },
  });
  if (unknownFees.length) {
    report.anomalies.push({ type: 'unexpected_fee_family', severity: 'high',
      reason: `Seller Hub returned fee(s) the rate card does not model: ${unknownFees.map(f => f.key).join(', ')}. Extend the rate card model; known fees were still compared.` });
    report.anomalyCount = report.anomalies.length;
  }
  const changes = plan.diffs.map(slimDiff);
  // Advisory: never throws, so a failed estimate never holds a run back.
  const analysis = plan.hasChanges && report.validationStatus !== 'incomplete_extraction' ? await estimateFeeImpact(pool, { marketplace, sellerAccount, diffs: plan.diffs }) : null;
  const log = [decision('compared', {
    previousValidated: report.vsPreviousExtraction.previousDate || null, skippedDays: report.summary.skippedDaysCount,
    dbChanges: plan.diffCount, anomalies: report.anomalyCount, status: report.validationStatus, effectiveDateSource,
  })];
  const record = {
    ...scope, source, rateCards: cards, planFingerprint: plan.fingerprint,
    parametersSummary: { ...report.summary, scopedRun: Boolean(input.scopedRun), jobId: input.jobId != null ? String(input.jobId) : undefined, validation }, anomalies: report.anomalies,
    dualComparison: { vsPrevious: report.vsPreviousExtraction, vsActiveDb: { diffs: changes, summary: plan.summary }, effectiveDateSource, ...(analysis ? { analysis } : {}) },
  };

  // 5a. Looks like a partial/mis-parsed run: not a fee change.
  if (report.validationStatus === 'incomplete_extraction') {
    const error = report.partialExtraction?.reason || 'Extraction is incomplete.';
    return finishWithoutChange({ status: 'incomplete', error, outcome: 'incomplete', validation, log: [...log, decision('partial_extraction', { error })] });
  }

  // 5b. Nothing differs from the active rate card: record the run, create no version, send no alert.
  if (!plan.hasChanges) {
    const saved = await saveRateCardExtraction(pool, { ...record, status: 'validated', decisionLog: [...log, decision('no_change')] }, { strict: true });
    return { outcome: saved.duplicate ? 'duplicate' : 'unchanged', extractionId: saved.id, status: 'validated' };
  }

  // 5c. Changes that are not fully verified wait for an administrator.
  if (report.requiresAdminApproval || !report.autoUpdatable || unknownFees.length) {
    const saved = await saveRateCardExtraction(pool, {
      ...record, status: 'anomalies_detected', approvalStatus: 'pending',
      decisionLog: [...log, decision('approval_required', { reasons: report.anomalies.map(a => a.type) })],
    }, { strict: true });
    if (saved.duplicate) return { outcome: 'duplicate', extractionId: saved.id, status: saved.status };
    await sendAdminRateCardAlert(pool, {
      ...scope, validationStatus: report.validationStatus, anomalies: report.anomalies, changes,
      previousVersionName: 'Active rate card', proposedVersionName: 'Pending approval',
      autoApplied: false, requiresApproval: true, extractionId: saved.id, impact: analysis, validationWarnings: validation.warnings, warningCount: validation.warningCount,
    });
    await markAlerted(pool, saved.id);
    return { outcome: 'pending_approval', extractionId: saved.id, status: 'anomalies_detected', anomalies: report.anomalies, changes: changes.length, analysis };
  }

  // 5d. Verified change: version it. The publisher closes the old rows/version atomically.
  const saved = await saveRateCardExtraction(pool, { ...record, status: 'validated', decisionLog: [...log, decision('verified')] }, { strict: true });
  if (saved.duplicate) return { outcome: 'duplicate', extractionId: saved.id, status: saved.status };
  try {
    const published = await publishRateCardObservations(observations, {
      pool, marketplace, sellerAccount, effectiveDate, effectiveDateSource, publishedBy: actor, reviewFingerprint: plan.fingerprint, extractionId: saved.id,
    });
    return { outcome: published.published ? 'published' : 'unchanged', extractionId: saved.id, status: published.published ? 'published' : 'validated',
      versionId: published.versionId, versionName: published.versionName, summary: published.summary };
  } catch (error) {
    // Nothing was written (the publish is one transaction): hand the run to an administrator.
    await setRunState(pool, saved.id, { status: 'anomalies_detected', approvalStatus: 'pending', error: String(error.message).slice(0, 500), log: [decision('auto_apply_failed', { error: error.message })] });
    await sendAdminRateCardAlert(pool, {
      ...scope, validationStatus: 'anomalies_detected', error: `Automatic update failed: ${error.message}`, anomalies: [], changes,
      autoApplied: false, requiresApproval: true, extractionId: saved.id, impact: analysis, validationWarnings: validation.warnings, warningCount: validation.warningCount,
    });
    await markAlerted(pool, saved.id);
    return { outcome: 'pending_approval', extractionId: saved.id, status: 'anomalies_detected', error: error.message };
  }
}

/**
 * Approve a run that is waiting for an administrator and publish it. When the
 * marketplace never documented the effective date the administrator must supply it.
 */
export async function approveRateCardExtraction(pool, id, { approvedBy, effectiveDate } = {}) {
  if (!approvedBy) throw pipelineError(400, 'APPROVER_REQUIRED', 'An authenticated administrator is required.');
  if (effectiveDate != null && !validDate(effectiveDate)) throw pipelineError(400, 'INVALID_EFFECTIVE_DATE', 'effectiveDate must be a real YYYY-MM-DD date.');
  const { rows } = await pool.query('SELECT * FROM rate_card_extractions WHERE id = $1', [id]);
  const run = rows[0];
  if (!run) throw pipelineError(404, 'EXTRACTION_NOT_FOUND', 'Extraction run not found.');
  if (run.status !== 'anomalies_detected') throw pipelineError(409, 'NOT_AWAITING_APPROVAL', 'Only a run awaiting approval can be approved.');
  const newer = await pool.query(
    `SELECT 1 FROM rate_card_extractions WHERE marketplace = $1 AND seller_account = $2 AND id > $3
        AND status IN ('validated','published','anomalies_detected') LIMIT 1`, [run.marketplace, run.seller_account, id]);
  if (newer.rowCount) throw pipelineError(409, 'SUPERSEDED', 'A newer extraction exists for this marketplace account; review that run instead.');
  const runDate = String(run.effective_date || '').slice(0, 10);
  if (!['documented', 'observed'].includes(run.effective_date_source) && !effectiveDate) {
    throw pipelineError(400, 'EFFECTIVE_DATE_REQUIRED', 'The marketplace did not document the effective date. Supply the verified effective date to approve.');
  }
  // A run recorded without a reviewable plan (the desktop CLI preview) cannot prove the rates it was
  // compared with are still the live ones; approving it could overwrite later edits with older rates.
  if (!run.plan_fingerprint) {
    throw pipelineError(409, 'NO_REVIEW_FINGERPRINT', 'This run has no reviewable comparison plan. Review it in the desktop app or submit the extraction again through the monitoring pipeline.');
  }
  const effective = effectiveDate || runDate;
  const planFor = date => withClient(pool, client => compareScrapedRatesWithActive(
    (run.rate_cards || []).map(card => ({ ...card, effectiveDate: date })),
    { marketplace: run.marketplace, sellerAccount: run.seller_account, effectiveDate: date, dbClient: client }));
  // Staleness is judged against the plan the run was reviewed with (its own date), even when the admin
  // then publishes from a different verified date.
  const reviewed = await planFor(runDate);
  if (reviewed.fingerprint !== run.plan_fingerprint) {
    throw pipelineError(409, 'REVIEW_STALE', 'Rates changed since this run was reviewed. Re-run the extraction and review it again.');
  }
  const observations = (run.rate_cards || []).map(card => ({ ...card, effectiveDate: effective }));
  const plan = effective === runDate ? reviewed : await planFor(effective);
  await pool.query(
    `UPDATE rate_card_extractions SET effective_date = $2::date, effective_date_source = $3, decision_log = decision_log || $4::jsonb WHERE id = $1`,
    [id, effective, effectiveDate ? 'admin_verified' : run.effective_date_source,
      JSON.stringify([decision('approval_granted', { by: approvedBy, effectiveDate: effective, effectiveDateSource: effectiveDate ? 'admin_verified' : run.effective_date_source })])]);
  try {
    const published = await publishRateCardObservations(observations, {
      pool, marketplace: run.marketplace, sellerAccount: run.seller_account, effectiveDate: effective,
      publishedBy: approvedBy, approvedBy, reviewFingerprint: plan.fingerprint, extractionId: id,
    });
    return { approved: true, ...published };
  } catch (error) {
    await setRunState(pool, id, { status: 'anomalies_detected', error: String(error.message).slice(0, 500), log: [decision('approval_publish_failed', { by: approvedBy, error: error.message })] });
    throw error;
  }
}

export async function rejectRateCardExtraction(pool, id, { rejectedBy, reason } = {}) {
  if (!rejectedBy) throw pipelineError(400, 'APPROVER_REQUIRED', 'An authenticated administrator is required.');
  const res = await pool.query(
    `UPDATE rate_card_extractions SET status = 'rejected', approval_status = 'rejected', approved_by = $2, approved_at = NOW(),
            decision_log = decision_log || $3::jsonb WHERE id = $1 AND status = 'anomalies_detected' RETURNING id`,
    [id, rejectedBy, JSON.stringify([decision('rejected', { by: rejectedBy, reason: String(reason || '').slice(0, 300) || null })])]);
  if (!res.rowCount) throw pipelineError(409, 'NOT_AWAITING_APPROVAL', 'Only a run awaiting approval can be rejected.');
  return { rejected: true, id };
}


/** Recent extraction runs with their decision trail and change list (the approval queue and audit view). */
export async function listExtractionRuns(pool, { status, limit } = {}) {
  const params = [Math.min(Math.max(Number.parseInt(limit, 10) || 50, 1), 200)];
  let where = '';
  if (status) { params.push(String(status)); where = 'WHERE status = $2'; }
  const { rows } = await pool.query(
    `SELECT id, marketplace, seller_account, extraction_date, status, source, effective_date, effective_date_source,
            approval_status, approved_by, approved_at, version_id, error_message, parameters_summary, anomalies, decision_log, alerted_at, created_at,
            dual_comparison->'vsActiveDb'->'diffs' AS changes, dual_comparison->'analysis' AS analysis, (plan_fingerprint IS NOT NULL) AS approvable
       FROM rate_card_extractions ${where} ORDER BY extraction_date DESC, id DESC LIMIT $1`, params);
  return rows;
}
