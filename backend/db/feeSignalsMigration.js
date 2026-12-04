/**
 * New-fee signal migration (`2026.12.fee-signals-1`).
 *
 * `marketplace_fee_signals` records a fee the rate card does not model, seen
 * either as an unknown settlement-report column / sheet or as an unknown fee
 * family in a Seller Hub response. One row per (marketplace, account, source,
 * location, label); a repeat sighting only bumps `occurrences` and
 * `last_seen_at`. `alerted_at` is set only once the admin alert is queued, so a
 * failed alert is retried by the sweeper instead of being lost.
 *
 * Additive and idempotent. Invoked from `ensureRateCardWorkerSchema()` in
 * `./initDb.js` and applied by the isolated-database integration test.
 */
export const FEE_SIGNALS_SCHEMA_VERSION = '2026.12.fee-signals-1';

export async function applyFeeSignalsSchema(tx) {
  await tx.query(`
    CREATE TABLE IF NOT EXISTS marketplace_fee_signals (
      id BIGSERIAL PRIMARY KEY,
      marketplace TEXT NOT NULL,
      seller_account TEXT NOT NULL DEFAULT 'default',
      source TEXT NOT NULL CHECK (source IN ('settlement_upload','seller_hub')),
      location TEXT NOT NULL DEFAULT '',
      label TEXT NOT NULL,
      sample JSONB NOT NULL DEFAULT '{}'::jsonb,
      occurrences INT NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','acknowledged')),
      worker_job_id BIGINT,
      alerted_at TIMESTAMPTZ,
      acknowledged_by TEXT,
      acknowledged_at TIMESTAMPTZ,
      first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT ux_marketplace_fee_signals UNIQUE (marketplace, seller_account, source, location, label)
    );
    CREATE INDEX IF NOT EXISTS ix_marketplace_fee_signals_status
      ON marketplace_fee_signals (status, last_seen_at DESC);
    CREATE INDEX IF NOT EXISTS ix_marketplace_fee_signals_unalerted
      ON marketplace_fee_signals (marketplace, seller_account, source) WHERE alerted_at IS NULL AND status = 'open';
  `);
}

export function runFeeSignalsMigration(pool, runVersionedMigration) {
  return runVersionedMigration(pool, FEE_SIGNALS_SCHEMA_VERSION, applyFeeSignalsSchema, { lockTimeout: '5s' });
}
