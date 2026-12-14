import { getPool } from '../db/index.js';
import { clearRateCardCache } from './rateCard.js';
import { forEachDbBatch } from '../utils/dbBatch.js';
import { anomalyFromDiff, sendAdminRateCardAlert } from './rateCardAlerts.js';
import { refreshOrderSettlementTotals } from './orderSettlementTotals.js';
import { compareScrapedRatesWithActive } from './rateCardCanonicalEngine.js';
import { RATE_TABLES, validateRateObservations } from './rateCardObservationPlan.js';
import { assertRateObservationCoverage, loadRateCardCoverage } from './rateCardCoverage.js';

const before = date => {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() - 1);
  return value.toISOString().slice(0, 10);
};
const iso = date => date instanceof Date ? date.toISOString().slice(0, 10) : date;
const replacementEndDate = (existingEnd, nextStart) => {
  const configuredEnd = iso(existingEnd) || null;
  const scheduledEnd = nextStart ? before(nextStart) : null;
  return scheduledEnd && (!configuredEnd || configuredEnd > scheduledEnd) ? scheduledEnd : configuredEnd;
};

export async function publishRateCardObservations(observations, options = {}) {
  const { marketplace = 'flipkart', sellerAccount = 'default', publishedBy,
    effectiveDate = observations?.[0]?.effectiveDate, jobId = null } = options;
  validateRateObservations(observations, { marketplace, sellerAccount, complete: true });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveDate || '') ||
      new Date(`${effectiveDate}T00:00:00Z`).toISOString().slice(0, 10) !== effectiveDate ||
      observations.some(o => o.effectiveDate !== effectiveDate)) throw new Error('One valid extraction date is required.');
  if (!publishedBy) throw new Error('An authenticated reviewer is required.');
  const client = await (options.pool || getPool()).connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('lock_timeout', '5s', true)");
    await client.query("SELECT set_config('statement_timeout', '60s', true)");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('rate_card_publish_lock'))");
    if (options.requireConfiguredCoverage) {
      const coverage = await loadRateCardCoverage(client, { marketplace, sellerAccount, effectiveDate });
      const expectedVerticals = assertRateObservationCoverage(observations, coverage);
      validateRateObservations(observations, { marketplace, sellerAccount, complete: true, expectedVerticals });
    }
    const plan = await compareScrapedRatesWithActive(observations, { marketplace, sellerAccount, effectiveDate, dbClient: client });
    if (!options.reviewFingerprint || plan.fingerprint !== options.reviewFingerprint) throw new Error('REVIEW_STALE: rates changed since review. Refresh and review again.');
    if (!plan.hasChanges) {
      await client.query('ROLLBACK');
      return { published: false, diffCount: 0, summary: plan.summary, message: 'Rates are unchanged.' };
    }
    // Pending source migrations are not live readiness. Refuse writes until
    // active-row uniqueness has been reviewed and applied to this database.
    const readiness = await client.query(`SELECT indexname FROM pg_indexes WHERE schemaname = current_schema()
      AND indexdef LIKE 'CREATE UNIQUE INDEX%'
      AND indexname IN ('rc_commission_uniq_portal_active','rc_fixed_fee_uniq_active','rc_collection_fee_uniq_active','rc_reverse_shipping_uniq_portal_active','rc_pick_pack_uniq_portal_active')`);
    const columns = await client.query(`SELECT table_name,column_name FROM information_schema.columns WHERE table_schema = current_schema()
      AND table_name IN ('rc_reverse_shipping','rc_pick_pack') AND column_name IN ('weight_min','weight_max','base_weight','increment_weight','local_fee','zonal_fee','national_fee','local_additional_fee','zonal_additional_fee','national_additional_fee','price_scope')`);
    if (readiness.rows.length !== 5 || columns.rows.length !== 21) throw new Error('RATE_SCHEMA_NOT_READY: dimensional fee columns or uniqueness indexes are missing. Review migrations before publishing.');

    // Everything this publish touches, so a rollback can undo exactly it and nothing else.
    const changeLog = { inserted: [], closed: [], rewritten: [], deleted: [], closedVersions: [] };
    for (const diff of plan.diffs) {
      const descriptor = RATE_TABLES.find(t => t.table === diff.table);
      const sameDay = diff.oldRow && iso(diff.oldRow.start_date) === effectiveDate;
      const row = diff.newRow;
      const nextStart = diff.nextPeriodStart || null;
      if (diff.oldRow) {
        if (sameDay && !diff.newRow) {
          changeLog.deleted.push({ table: descriptor.table, row: diff.oldRow });
          await client.query(`DELETE FROM ${descriptor.table} WHERE id = $1`, [diff.oldRow.id]);
        } else if (sameDay) {
          changeLog.rewritten.push({ table: descriptor.table, row: diff.oldRow });
          const endDate = replacementEndDate(diff.oldRow.end_date, nextStart);
          await client.query(`UPDATE ${descriptor.table} SET end_date = $2, ${descriptor.values.map((k, i) => `${k} = $${i + 3}`).join(', ')}, updated_at = NOW() WHERE id = $1`,
            [diff.oldRow.id, endDate, ...descriptor.values.map(k => row[k])]);
        } else {
          changeLog.closed.push({ table: descriptor.table, id: diff.oldRow.id, previousEndDate: iso(diff.oldRow.end_date) || null });
          await client.query(`UPDATE ${descriptor.table} SET end_date = $1, updated_at = NOW() WHERE id = $2`, [before(effectiveDate), diff.oldRow.id]);
        }
      }
      if (!diff.newRow || sameDay) continue;
      const keys = ['category', ...descriptor.keys];
      // A scheduled gap is intentional: replacement rates inherit the prior
      // row's configured end when it precedes the next scheduled period.
      const endDate = replacementEndDate(diff.oldRow?.end_date, nextStart);
      const columns = ['marketplace', 'seller_account', 'start_date', 'end_date', ...keys, ...descriptor.values];
      const values = [marketplace, sellerAccount, effectiveDate, endDate, ...keys.map(k => row[k]), ...descriptor.values.map(k => row[k])];
      const inserted = await client.query(`INSERT INTO ${descriptor.table} (${columns.join(', ')}) VALUES (${values.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, values);
      if (inserted.rows?.[0]?.id != null) changeLog.inserted.push({ table: descriptor.table, id: inserted.rows[0].id });
    }
    const versionName = `rc-${marketplace}-${effectiveDate}-${Date.now()}`;
    const snapshot = { effectiveDate, publishedBy, jobId, diffs: plan.diffs, summary: plan.summary, changeLog };

    // Auto-close prior active rate card version so validity periods never overlap
    const hasEffectiveToCol = await client.query(`
      SELECT 1 FROM information_schema.columns 
      WHERE table_name = 'rate_card_versions' AND column_name = 'effective_to'
      LIMIT 1
    `);
    if (hasEffectiveToCol.rows.length > 0) {
      const closedVersions = await client.query(`
        WITH prev AS (
          SELECT id, version_name, effective_to FROM rate_card_versions
          WHERE marketplace = $2 AND seller_account = $3
            AND status = 'published'
            AND effective_from < $4::date
            AND (effective_to IS NULL OR effective_to >= $4::date)
          FOR UPDATE
        )
        UPDATE rate_card_versions v
        SET effective_to = $1::date, status = 'archived'
        FROM prev WHERE v.id = prev.id
        RETURNING v.id, prev.version_name, prev.effective_to AS previous_effective_to
      `, [before(effectiveDate), marketplace, sellerAccount, effectiveDate]);
      for (const closed of closedVersions.rows || []) {
        changeLog.closedVersions.push({ id: closed.id, versionName: closed.version_name, previousEffectiveTo: iso(closed.previous_effective_to) || null });
      }
    }

    // A retroactive version ends the day before the next published version starts,
    // so two published versions never claim the same period.
    let nextVersionStart = null;
    if (hasEffectiveToCol.rows.length > 0) {
      const next = await client.query(`SELECT effective_from FROM rate_card_versions
        WHERE marketplace = $1 AND seller_account = $2 AND status = 'published' AND effective_from > $3::date
        ORDER BY effective_from LIMIT 1`, [marketplace, sellerAccount, effectiveDate]);
      nextVersionStart = next.rows[0] ? iso(next.rows[0].effective_from) : null;
    }
    let version;
    await forEachDbBatch([snapshot], 5, async () => {
      version = hasEffectiveToCol.rows.length > 0
        ? await client.query(`INSERT INTO rate_card_versions (marketplace,seller_account,version_name,status,effective_from,effective_to,snapshot,created_at,published_at)
          VALUES ($1,$2,$3,'published',$4,$5,$6,NOW(),NOW()) RETURNING id,version_name`,
          [marketplace, sellerAccount, versionName, effectiveDate, nextVersionStart ? before(nextVersionStart) : null, JSON.stringify(snapshot)])
        : await client.query(`INSERT INTO rate_card_versions (marketplace,seller_account,version_name,status,effective_from,snapshot,created_at,published_at)
          VALUES ($1,$2,$3,'published',$4,$5,NOW(),NOW()) RETURNING id,version_name`,
          [marketplace, sellerAccount, versionName, effectiveDate, JSON.stringify(snapshot)]);
    });

    await client.query('COMMIT');
    clearRateCardCache();
    // Post-publish side effects run outside the publish transaction: email
    // failures, extraction linkage, or settlement refresh issues must never roll back committed rates.
    const sidePool = options.pool || getPool();

    const extractionLink = async fn => {
      let q = sidePool;
      let shouldRelease = false;
      if (!q || typeof q.query !== 'function') {
        if (sidePool && typeof sidePool.connect === 'function') { q = await sidePool.connect(); shouldRelease = true; }
        else q = getPool();
      }
      try { return await fn(q); } finally { if (shouldRelease && typeof q?.release === 'function') q.release(); }
    };
    const versionId = version.rows[0]?.id;
    const decision = JSON.stringify([{ at: new Date().toISOString(), action: 'published', by: options.approvedBy || publishedBy,
      approval: options.approvedBy ? 'approved' : 'auto_applied', versionId, versionName, effectiveDate, diffCount: plan.diffCount }]);
    // Link the published version to its extraction run and record the decision.
    try {
      const approval = options.approvedBy ? 'approved' : 'auto_applied';
      // A reviewer-approved publish records the date they verified (a documented date stays documented).
      const set = `status = 'published', version_id = $1, approval_status = $2, approved_by = $3,
        approved_at = CASE WHEN $3::text IS NULL THEN NULL ELSE NOW() END, decision_log = decision_log || $4::jsonb,
        effective_date = CASE WHEN $3::text IS NULL THEN effective_date ELSE $5::date END,
        effective_date_source = CASE WHEN effective_date_source = 'documented' THEN 'documented'
          WHEN $3::text IS NOT NULL THEN 'admin_verified' ELSE effective_date_source END`;
      const common = [versionId, approval, options.approvedBy || null, decision, effectiveDate];
      await extractionLink(q => options.extractionId
        ? q.query(`UPDATE rate_card_extractions SET ${set} WHERE id = $6::bigint`, [...common, options.extractionId])
        : q.query(`UPDATE rate_card_extractions SET ${set} WHERE marketplace = $6 AND seller_account = $7 AND extraction_date = $8::date
            AND status IN ('staged', 'validated', 'anomalies_detected')`, [...common, marketplace, sellerAccount, effectiveDate]));
    } catch {
      // Non-fatal if the extraction table or its monitoring columns are not initialized in a legacy environment
    }
    try {
      await sendAdminRateCardAlert(sidePool, {
        marketplace,
        sellerAccount,
        extractionDate: effectiveDate,
        effectiveDate,
        effectiveDateSource: options.effectiveDateSource || 'documented',
        validationStatus: 'published',
        anomalies: (plan.diffs || []).filter(d => d.anomaly).map(anomalyFromDiff),
        changes: plan.diffs || [],
        previousVersionName: changeLog.closedVersions[0]?.versionName || 'None (first version)',
        proposedVersionName: versionName,
        autoApplied: !options.approvedBy,
        approvedBy: options.approvedBy || null,
        requiresApproval: false,
        extractionId: options.extractionId ?? null,
      });
      await extractionLink(q => q.query('UPDATE rate_card_extractions SET alerted_at = NOW() WHERE version_id = $1', [versionId])).catch(() => {});
    } catch (notifyError) {
      console.warn('[rate-card] Publish notification failed:', notifyError.message);
    }
    try {
      await refreshOrderSettlementTotals(sidePool);
    } catch (recalcError) {
      console.warn('[rate-card] Settlement totals refresh after publish failed:', recalcError.message);
    }
    return { published: true, versionId: version.rows[0]?.id, versionName,
      diffCount: plan.diffCount, summary: plan.summary };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally { client.release(); }
}
