import { getPool } from '../db/index.js';
import { clearRateCardCache } from './rateCard.js';
import { refreshOrderSettlementTotals } from './orderSettlementTotals.js';
import { RATE_TABLES } from './rateCardObservationPlan.js';

const IDENT = /^[a-z_][a-z0-9_]*$/;
const iso = date => (date instanceof Date ? date.toISOString().slice(0, 10) : date);
const dayBefore = date => {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() - 1);
  return value.toISOString().slice(0, 10);
};
const rollbackError = (status, code, message) => Object.assign(new Error(message), { status, code });
// Table names come from a stored JSON change log: only the known rate tables may be interpolated.
const rateTable = name => {
  const descriptor = RATE_TABLES.find(t => t.table === name);
  if (!descriptor) throw rollbackError(409, 'ROLLBACK_INVALID_LOG', `Unknown rate table "${name}" in the version change log.`);
  return descriptor;
};

/**
 * Undo exactly what one published version changed: remove the rows it inserted,
 * re-open the rows it closed, restore the rows it rewrote or removed on its
 * effective day, and re-publish the version it archived. Older history is never
 * touched, and a row that changed after publication aborts the whole rollback
 * (one transaction), so a rollback can never overwrite newer work.
 */
export async function rollbackPublishedVersion(versionId, { actor, pool } = {}) {
  if (!actor) throw rollbackError(400, 'ROLLBACK_ACTOR_REQUIRED', 'An authenticated administrator is required.');
  const client = await (pool || getPool()).connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('lock_timeout', '5s', true)");
    await client.query("SELECT set_config('statement_timeout', '60s', true)");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('rate_card_publish_lock'))");
    const { rows } = await client.query('SELECT * FROM rate_card_versions WHERE id = $1 FOR UPDATE', [versionId]);
    const version = rows[0];
    if (!version) throw rollbackError(404, 'VERSION_NOT_FOUND', 'Version not found.');
    if (version.status !== 'published') throw rollbackError(409, 'ROLLBACK_NOT_PUBLISHED', 'Only the currently published version can be rolled back.');
    const log = version.snapshot?.changeLog;
    if (!log) throw rollbackError(409, 'ROLLBACK_UNSUPPORTED', 'This version predates change logging and cannot be rolled back automatically.');
    const { marketplace, seller_account: sellerAccount } = version;
    const effectiveDate = iso(version.effective_from);
    const conflict = what => rollbackError(409, 'ROLLBACK_CONFLICT', `${what} changed after this version was published. Nothing was rolled back.`);

    for (const { table, id } of log.inserted || []) {
      rateTable(table);
      const res = await client.query(
        `DELETE FROM ${table} WHERE id = $1 AND marketplace = $2 AND seller_account = $3 AND start_date = $4::date`,
        [id, marketplace, sellerAccount, effectiveDate]);
      if (res.rowCount !== 1) throw conflict(`A rate row (${table} #${id})`);
    }
    for (const { table, id, previousEndDate } of log.closed || []) {
      rateTable(table);
      const res = await client.query(
        `UPDATE ${table} SET end_date = $1, updated_at = NOW() WHERE id = $2 AND end_date = $3::date`,
        [previousEndDate, id, dayBefore(effectiveDate)]);
      if (res.rowCount !== 1) throw conflict(`A closed rate row (${table} #${id})`);
    }
    for (const { table, row } of log.rewritten || []) {
      const descriptor = rateTable(table);
      await client.query(
        `UPDATE ${table} SET end_date = $2, ${descriptor.values.map((k, i) => `${k} = $${i + 3}`).join(', ')}, updated_at = NOW() WHERE id = $1`,
        [row.id, iso(row.end_date) || null, ...descriptor.values.map(k => row[k])]);
    }
    for (const { table, row } of log.deleted || []) {
      rateTable(table);
      const cols = Object.keys(row).filter(k => IDENT.test(k));
      await client.query(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`, cols.map(k => row[k]));
    }
    for (const closed of log.closedVersions || []) {
      await client.query("UPDATE rate_card_versions SET status = 'published', effective_to = $2 WHERE id = $1 AND status = 'archived'", [closed.id, closed.previousEffectiveTo]);
    }
    const rolledBack = { by: actor, at: new Date().toISOString() };
    await client.query("UPDATE rate_card_versions SET status = 'archived', snapshot = snapshot || $2::jsonb WHERE id = $1", [versionId, JSON.stringify({ rolledBack })]);
    await client.query('COMMIT');
    clearRateCardCache();

    // After commit: the run's audit trail and settlement totals never undo committed rates.
    const sidePool = pool || getPool();
    await sidePool.query(
      `UPDATE rate_card_extractions SET status = 'rejected', approval_status = 'rejected', decision_log = decision_log || $2::jsonb WHERE version_id = $1`,
      [versionId, JSON.stringify([{ at: rolledBack.at, action: 'rolled_back', by: actor, versionName: version.version_name }])]).catch(() => {});
    await refreshOrderSettlementTotals(sidePool).catch(error => console.warn('[rate-card] Settlement totals refresh after rollback failed:', error.message));
    return {
      rolledBack: true,
      versionName: version.version_name,
      restored: { inserted: (log.inserted || []).length, reopened: (log.closed || []).length, rewritten: (log.rewritten || []).length, deleted: (log.deleted || []).length },
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
