/**
 * Desktop agent migration (`2026.12.desktop-agent-1`).
 *
 * `agent_runs` is the unattended agent's run log: one row per account, report and outcome, keyed by
 * `run_key` so a delivery sent again changes nothing. `agent_documents` indexes the portal documents it
 * captured; the files live in the Firebase Storage bucket, one per account and content checksum.
 *
 * Additive and idempotent. Invoked from `ensureRateCardWorkerSchema()` in `./initDb.js`.
 */
export const DESKTOP_AGENT_SCHEMA_VERSION = '2026.12.desktop-agent-1';

export async function applyDesktopAgentSchema(tx) {
  await tx.query(`
    CREATE TABLE IF NOT EXISTS agent_runs (
      id BIGSERIAL PRIMARY KEY,
      run_key TEXT NOT NULL UNIQUE,
      worker_id TEXT,
      marketplace TEXT NOT NULL,
      seller_account TEXT NOT NULL DEFAULT 'default',
      report_type TEXT NOT NULL,
      run_date DATE NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('success','failed','signin_required')),
      error_code TEXT,
      message TEXT,
      details JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS ix_agent_runs_stream
      ON agent_runs (marketplace, seller_account, report_type, created_at DESC);
    CREATE INDEX IF NOT EXISTS ix_agent_runs_recent ON agent_runs (created_at DESC);

    CREATE TABLE IF NOT EXISTS agent_documents (
      id BIGSERIAL PRIMARY KEY,
      marketplace TEXT NOT NULL,
      seller_account TEXT NOT NULL,
      doc_type TEXT NOT NULL,
      external_id TEXT NOT NULL,
      checksum TEXT NOT NULL,
      file_name TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      storage_path TEXT NOT NULL,
      captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT ux_agent_documents UNIQUE (marketplace, seller_account, checksum)
    );
  `);
}

export function runDesktopAgentMigration(pool, runVersionedMigration) {
  return runVersionedMigration(pool, DESKTOP_AGENT_SCHEMA_VERSION, applyDesktopAgentSchema, { lockTimeout: '5s' });
}
