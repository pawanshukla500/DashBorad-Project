import { describe, expect, it } from 'vitest';
import { SHOPSY_CHANNEL_SCHEMA_VERSION, runShopsyChannelMigration } from '../db/shopsyChannelMigration.js';

async function capture() {
  const statements = [];
  const tx = { query: async sql => { statements.push(sql); return { rows: [] }; } };
  let version = null;
  const runVersionedMigration = async (_pool, v, migrate) => { version = v; await migrate(tx); return true; };
  const result = await runShopsyChannelMigration({}, runVersionedMigration);
  return { version, result, statements };
}

describe('Shopsy rows move to the Shopsy channel once', () => {
  it('runs as one versioned unit named for this change', async () => {
    const { version, result } = await capture();
    expect(version).toBe('2026.12.shopsy-channel-1');
    expect(SHOPSY_CHANNEL_SCHEMA_VERSION).toBe(version);
    expect(result).toBe(true);
  });

  it('re-keys only flipkart rows with a shopsy category, in every rate table', async () => {
    const { statements } = await capture();
    const tables = statements.map(sql => sql.match(/UPDATE (\w+) SET marketplace = 'shopsy'/)?.[1]);
    expect(tables).toEqual(['rc_commission', 'rc_fixed_fee', 'rc_collection_fee', 'rc_pick_pack', 'rc_reverse_shipping']);
    for (const sql of statements) {
      expect(sql).toContain("WHERE marketplace = 'flipkart' AND LOWER(TRIM(category)) ~ '^shopsy([[:space:]_-]+)'");
    }
  });
});
