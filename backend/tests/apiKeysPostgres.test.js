// The API key migration and queries against a real server. Runs only against the loopback ratecard_fixture database
// (RATECARD_TEST_DATABASE_URL), in an isolated schema.
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ pool: null }));
vi.mock('../db/index.js', () => ({ getPool: () => db.pool }));
vi.mock('../services/featureReadiness.js', () => ({ featureUnavailable: () => null }));

const { applyApiKeyLimitsSchema, applyApiKeysSchema } = await import('../db/apiKeysMigration.js');
const { authenticateApiKey, createApiKey, listApiKeys, resetApiKeyLimits, revokeApiKey, setApiKeyLimit } = await import('../services/apiKeys.js');

const url = process.env.RATECARD_TEST_DATABASE_URL;

async function attempt(key) {
  const res = Object.assign(new EventEmitter(), { setHeader() {}, status(code) { this.code = code; return this; }, json() { return this; } });
  const req = { ip: '127.0.0.1', method: 'GET', baseUrl: '/api', path: '/summary' };
  await authenticateApiKey(req, res, () => { res.code = 200; }, key);
  res.emit('close');
  return res.code;
}

describe.skipIf(!url)('API keys on PostgreSQL', () => {
  let admin;
  let schema;
  beforeAll(async () => {
    const target = new URL(url);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) || target.pathname !== '/ratecard_fixture') {
      throw new Error('Integration tests require an isolated loopback ratecard_fixture database.');
    }
    admin = new Pool({ connectionString: url });
    schema = `api_keys_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    db.pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await applyApiKeysSchema(db.pool);
    await applyApiKeysSchema(db.pool);
    await db.pool.query(`INSERT INTO api_keys (name, key_prefix, key_hash, role, created_by) VALUES ('Issued before limits', 'rck_old', 'old', 'viewer', 'x')`);
    await applyApiKeyLimitsSchema(db.pool);
    await applyApiKeyLimitsSchema(db.pool);
  });
  afterAll(async () => {
    await db.pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  });

  it('creates, uses, lists and revokes a key', async () => {
    const created = await createApiKey(db.pool, { name: 'Accounting', role: 'analyst' }, 'owner@example.com');
    expect(created).toMatchObject({ name: 'Accounting', role: 'analyst', request_count: 0, revoked_at: null });
    expect(Math.round((created.expires_at - created.created_at) / 86_400_000)).toBe(90);
    expect(await attempt(created.key)).toBe(200);
    expect(await attempt(created.key)).toBe(200);

    const listed = (await listApiKeys(db.pool)).find(row => row.id === created.id);
    expect(listed).toMatchObject({ id: created.id, request_count: 2, last_used_at: expect.any(Date) });
    expect(Object.keys(listed)).not.toContain('key_hash');

    const revoked = await revokeApiKey(db.pool, created.id, 'owner@example.com');
    expect(revoked.revoked_by).toBe('owner@example.com');
    expect((await revokeApiKey(db.pool, created.id, 'someone@example.com')).revoked_by).toBe('owner@example.com');
    expect(await attempt(created.key)).toBe(401);
    expect(await revokeApiKey(db.pool, 999, 'owner@example.com')).toBeNull();
  });

  it('refuses an expired key and accepts one that never expires', async () => {
    const forever = await createApiKey(db.pool, { name: 'Forever', role: 'viewer', expiresInDays: null }, 'owner@example.com');
    expect(forever.expires_at).toBeNull();
    expect(await attempt(forever.key)).toBe(200);
    await db.pool.query(`UPDATE api_keys SET expires_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [forever.id]);
    expect(await attempt(forever.key)).toBe(401);
  });

  it('limits each key to its own number, and keeps 60 for a key issued before limits', async () => {
    const [old] = (await listApiKeys(db.pool)).filter(row => row.name === 'Issued before limits');
    expect(old.requests_per_minute).toBe(60);
    const slow = await createApiKey(db.pool, { name: 'Slow', role: 'viewer', requestsPerMinute: 1 }, 'owner@example.com');
    expect([await attempt(slow.key), await attempt(slow.key)]).toEqual([200, 429]);
    expect((await setApiKeyLimit(db.pool, slow.id, 2)).requests_per_minute).toBe(2);
    resetApiKeyLimits();
    expect([await attempt(slow.key), await attempt(slow.key), await attempt(slow.key)]).toEqual([200, 200, 429]);
    expect(await setApiKeyLimit(db.pool, 999, 2)).toBeNull();
    await expect(db.pool.query('UPDATE api_keys SET requests_per_minute = 601')).rejects.toMatchObject({ code: '23514' });
  });

  it('cannot hold an administrator key', async () => {
    await expect(db.pool.query(`INSERT INTO api_keys (name, key_prefix, key_hash, role, created_by) VALUES ('A','rck_','h','admin','x')`)).rejects.toMatchObject({ code: '23514' });
  });
});
