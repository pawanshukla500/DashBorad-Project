/**
 * Rate-card fee-monitoring migration (`2026.12.ratecard-monitoring-1`).
 *
 * Adds what the extraction -> anomaly -> approval -> publish -> alert chain
 * needs to be idempotent and auditable:
 *  - `rate_card_extractions`: content hash (repeated runs are one row),
 *    documented effective date + where it came from, approval state and a
 *    decision log (every automatic or human decision is appended) and
 *    `alerted_at` (the alert sweeper raises alerts for runs written by the
 *    desktop worker, which has no email credentials).
 *  - `rate_card_notification_log`: an outbox (dedupe key, attempts, next
 *    retry time) so an alert is sent once and a failed one is retried.
 *
 * Additive and idempotent. Invoked from `ensureRateCardWorkerSchema()` in
 * `./initDb.js` (which passes its `runVersionedMigration`) and applied by the
 * isolated-database integration test, so both run the same SQL.
 */
export const RATE_CARD_MONITORING_SCHEMA_VERSION = '2026.12.ratecard-monitoring-1';

export async function applyRateCardMonitoringSchema(tx) {
  await tx.query(`
    ALTER TABLE rate_card_extractions
      ADD COLUMN IF NOT EXISTS content_hash TEXT,
      ADD COLUMN IF NOT EXISTS effective_date DATE,
      ADD COLUMN IF NOT EXISTS effective_date_source TEXT,
      ADD COLUMN IF NOT EXISTS plan_fingerprint TEXT,
      ADD COLUMN IF NOT EXISTS approval_status TEXT,
      ADD COLUMN IF NOT EXISTS approved_by TEXT,
      ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS alerted_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS decision_log JSONB NOT NULL DEFAULT '[]'::jsonb;

    ALTER TABLE rate_card_extractions DROP CONSTRAINT IF EXISTS ck_rate_card_extraction_status;
    ALTER TABLE rate_card_extractions ADD CONSTRAINT ck_rate_card_extraction_status
      CHECK (status IN ('staged','validated','anomalies_detected','published','failed','incomplete','rejected'));
    ALTER TABLE rate_card_extractions DROP CONSTRAINT IF EXISTS ck_rate_card_extraction_approval;
    ALTER TABLE rate_card_extractions ADD CONSTRAINT ck_rate_card_extraction_approval
      CHECK (approval_status IS NULL OR approval_status IN ('auto_applied','pending','approved','rejected'));

    CREATE UNIQUE INDEX IF NOT EXISTS ux_rate_card_extractions_run
      ON rate_card_extractions (marketplace, seller_account, extraction_date, content_hash)
      WHERE content_hash IS NOT NULL;

    CREATE INDEX IF NOT EXISTS ix_rate_card_extractions_unalerted
      ON rate_card_extractions (id) WHERE alerted_at IS NULL AND status IN ('anomalies_detected','incomplete','failed','published');

    ALTER TABLE rate_card_notification_log
      ADD COLUMN IF NOT EXISTS dedupe_key TEXT,
      ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ;

    CREATE UNIQUE INDEX IF NOT EXISTS ux_rate_card_notification_dedupe
      ON rate_card_notification_log (dedupe_key) WHERE dedupe_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS ix_rate_card_notification_outbox
      ON rate_card_notification_log (status, next_attempt_at) WHERE status IN ('queued','failed');
  `);
}

export function runRateCardMonitoringMigration(pool, runVersionedMigration) {
  return runVersionedMigration(pool, RATE_CARD_MONITORING_SCHEMA_VERSION, applyRateCardMonitoringSchema, { lockTimeout: '5s' });
}
