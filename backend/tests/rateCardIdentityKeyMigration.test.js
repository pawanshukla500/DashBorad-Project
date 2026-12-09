import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RATE_CARD_IDENTITY_KEY_SCHEMA_VERSION, runRateCardIdentityKeyMigration } from '../db/rateCardIdentityKeyMigration.js';
import { RATE_TABLES } from '../services/rateCardObservationPlan.js';

// The unique indexes must match the planner's identity keys, or valid rows collide.
// These tests fail if a planner key changes without its index, or if a gate index disappears.
const here = path.dirname(fileURLToPath(import.meta.url));
const dbDir = path.join(here, '..', 'db');
const readDb = file => fs.readFileSync(path.join(dbDir, file), 'utf8');
const PUBLISH_GATE_INDEXES = ['rc_commission_uniq_portal_active', 'rc_fixed_fee_uniq_active', 'rc_collection_fee_uniq_active',
  'rc_reverse_shipping_uniq_portal_active', 'rc_pick_pack_uniq_portal_active'];
const RECREATED = ['rc_commission_uniq_active', 'rc_commission_uniq_portal_active', 'rc_commission_uniq_period',
  'rc_pick_pack_uniq_active', 'rc_pick_pack_uniq_portal_active', 'rc_pick_pack_uniq_period'];

async function captureMigration() {
  const statements = [];
  const tx = { query: async sql => { statements.push(sql); return { rows: [] }; } };
  let version = null;
  const runVersionedMigration = async (_pool, v, migrate) => { version = v; await migrate(tx); return true; };
  await runRateCardIdentityKeyMigration({}, runVersionedMigration);
  return { version, sql: statements.join('\n') };
}
const definition = (sql, name) => {
  const match = sql.match(new RegExp(`CREATE UNIQUE INDEX ${name}\\b[\\s\\S]*?;`));
  return match ? match[0] : '';
};

describe('rate-card identity-key migration', () => {
  it('is versioned and recreates the identity indexes under their existing names', async () => {
    const { version, sql } = await captureMigration();
    expect(version).toBe(RATE_CARD_IDENTITY_KEY_SCHEMA_VERSION);
    expect(RATE_CARD_IDENTITY_KEY_SCHEMA_VERSION).toBe('2026.12.rc-identity-keys-1');
    for (const name of RECREATED) {
      expect(sql).toContain(`DROP INDEX IF EXISTS ${name};`);
      expect(definition(sql, name), `${name} must be recreated`).not.toBe('');
    }
  });

  it('keys commission brands case-insensitively, as the planner does', async () => {
    const { sql } = await captureMigration();
    const commission = RATE_TABLES.find(t => t.table === 'rc_commission');
    expect(commission.keys).toContain('brand_name');
    for (const name of ['rc_commission_uniq_active', 'rc_commission_uniq_portal_active', 'rc_commission_uniq_period']) {
      expect(definition(sql, name)).toContain("lower(COALESCE(brand_name, ''))");
      for (const key of commission.keys.filter(k => k !== 'brand_name')) expect(definition(sql, name)).toContain(key);
    }
  });

  it('keys pick-and-pack by weight band, so every weight slab of a price band can be stored', async () => {
    const { sql } = await captureMigration();
    const pickPack = RATE_TABLES.find(t => t.table === 'rc_pick_pack');
    for (const name of ['rc_pick_pack_uniq_active', 'rc_pick_pack_uniq_portal_active', 'rc_pick_pack_uniq_period']) {
      const text = definition(sql, name);
      expect(text).toContain('COALESCE(weight_min, 0)');
      expect(text).toContain('COALESCE(weight_max, 999999)');
      for (const key of pickPack.keys) expect(text, `${name} must include ${key}`).toContain(key);
    }
  });

  it('changes no data: it only drops and recreates indexes', async () => {
    const { sql } = await captureMigration();
    expect(sql).not.toMatch(/\b(DELETE|UPDATE|INSERT|TRUNCATE)\b/i);
    expect(sql).not.toMatch(/DROP (TABLE|COLUMN)/i);
  });

  it('every index the publish gate requires is defined in the schema source', () => {
    const publisher = fs.readFileSync(path.join(here, '..', 'services', 'rateCardPublisher.js'), 'utf8');
    for (const name of PUBLISH_GATE_INDEXES) {
      expect(publisher, `${name} is checked by the publish gate`).toContain(`'${name}'`);
    }
    const definitions = ['initDb.js', 'rateCardDimensionalMigration.js', 'rateCardIdentityKeyMigration.js'].map(readDb).join('\n');
    for (const name of PUBLISH_GATE_INDEXES) {
      expect(definitions, `${name} needs a CREATE UNIQUE INDEX`).toMatch(new RegExp(`CREATE UNIQUE INDEX (IF NOT EXISTS )?${name}\\b`));
    }
  });
});
