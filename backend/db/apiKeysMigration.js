/**
 * API keys (`2026.12.api-keys-1`): one row per key an administrator issued. The key itself is not stored: only its
 * SHA-256, and its first 10 characters so that people can tell keys apart.
 * A key never holds the admin role; the CHECK keeps that true whatever writes the row. Additive and idempotent.
 */
export const API_KEYS_SCHEMA_VERSION = '2026.12.api-keys-1';

export async function applyApiKeysSchema(tx) {
  await tx.query(`
    CREATE TABLE IF NOT EXISTS api_keys (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      key_prefix TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL CHECK (role IN ('viewer','analyst','operator')),
      created_by TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ,
      last_used_at TIMESTAMPTZ,
      request_count BIGINT NOT NULL DEFAULT 0,
      revoked_at TIMESTAMPTZ,
      revoked_by TEXT
    )
  `);
}

/** Requests a minute each key may send, chosen by the administrator. Keys issued earlier keep the 60 they were promised. */
export const API_KEY_LIMITS_SCHEMA_VERSION = '2026.12.api-keys-2';

export async function applyApiKeyLimitsSchema(tx) {
  await tx.query(`
    ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS requests_per_minute INTEGER NOT NULL DEFAULT 60
      CHECK (requests_per_minute BETWEEN 1 AND 600)
  `);
}
