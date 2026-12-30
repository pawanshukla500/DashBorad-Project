import { createServer } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ query: vi.fn(), ready: null }));
vi.mock('../db/index.js', () => ({ getPool: () => ({ query: db.query }) }));
vi.mock('../services/featureReadiness.js', () => ({ featureUnavailable: () => db.ready, requireFeatureReady: () => (_req, _res, next) => next() }));
vi.mock('../utils/firebaseAdmin.js', () => ({
  auth: { verifyIdToken: async token => ({ uid: token, email: `${token}@example.com`, recon_role: token }), getUser: async () => ({}) },
}));

const { API_KEY_REQUESTS_PER_MINUTE } = await import('../services/apiCatalog.js');
const { apiKeyInput, createApiKey, resetApiKeyLimits } = await import('../services/apiKeys.js');
const { default: apiKeyRoutes } = await import('../routes/apiKeys.js');
const { authMiddleware } = await import('../utils/authMiddleware.js');

const KEY = `rck_${'a'.repeat(43)}`;
const found = (role = 'viewer') => ({ rows: [{ id: 7, name: 'Accounting', role }] });

describe('API key requests', () => {
  let server;
  let base;
  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/api-keys', authMiddleware, apiKeyRoutes);
    app.use('/api', authMiddleware, (req, res) => res.json({ user: req.user }));
    server = createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(() => new Promise(resolve => server.close(resolve)));
  beforeEach(() => {
    db.query.mockReset();
    db.ready = null;
    resetApiKeyLimits();
  });
  const call = (path, token = KEY, options = {}) => fetch(base + path, { ...options, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });

  it('lets a valid key in with its own role, and looks it up only by hash', async () => {
    db.query.mockResolvedValue(found('analyst'));
    const response = await call('/api/summary');
    expect(response.status).toBe(200);
    expect((await response.json()).user).toMatchObject({ id: 'api-key:7', email: 'API key: Accounting (#7)', role: 'analyst' });
    const [sql, values] = db.query.mock.calls[0];
    expect(sql).toMatch(/revoked_at IS NULL AND \(expires_at IS NULL OR expires_at > NOW\(\)\)/);
    expect(values).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)]);
  });

  it('refuses an unknown, expired or revoked key, and a malformed one without a lookup', async () => {
    db.query.mockResolvedValue({ rows: [] });
    const unknown = await call('/api/summary');
    expect([unknown.status, (await unknown.json()).code]).toEqual([401, 'INVALID_API_KEY']);
    db.query.mockClear();
    expect((await call('/api/summary', 'rck_short')).status).toBe(401);
    expect(db.query).not.toHaveBeenCalled();
  });

  it('refuses sign-in, key management and administrator endpoints whatever the key', async () => {
    db.query.mockResolvedValue(found('operator'));
    for (const [method, path] of [['GET', '/api/api-keys'], ['POST', '/api/api-keys'], ['GET', '/api/auth/me'], ['GET', '/api/marketplace-accounts/1/reveal']]) {
      const response = await call(path, KEY, { method });
      expect([response.status, (await response.json()).code]).toEqual([403, 'API_KEY_NOT_ALLOWED']);
    }
  });

  it('limits each key, and an address that keeps sending bad keys, before the database is asked', async () => {
    db.query.mockResolvedValue(found());
    for (let i = 0; i < API_KEY_REQUESTS_PER_MINUTE; i += 1) expect((await call('/api/summary')).status).toBe(200);
    db.query.mockClear();
    const limited = await call('/api/summary');
    expect([limited.status, (await limited.json()).code]).toEqual([429, 'RATE_LIMITED']);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(db.query).not.toHaveBeenCalled();

    resetApiKeyLimits();
    db.query.mockResolvedValue({ rows: [] });
    for (let i = 0; i < 20; i += 1) expect((await call('/api/summary', `rck_${String(i).padStart(43, 'b')}`)).status).toBe(401);
    db.query.mockClear();
    expect((await call('/api/summary')).status).toBe(429);
    expect(db.query).not.toHaveBeenCalled();
  });

  it('answers 503, never access, while keys cannot be checked', async () => {
    db.query.mockRejectedValue(Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:5432'), { code: 'ECONNREFUSED' }));
    const down = await call('/api/summary');
    expect(down.status).toBeGreaterThanOrEqual(500);
    expect(await down.text()).not.toMatch(/10\.0\.0\.5/);
    db.ready = 'API keys are being set up.';
    const starting = await call('/api/summary');
    expect([starting.status, (await starting.json()).code]).toEqual([503, 'API_KEYS_UNAVAILABLE']);
  });

  it('lets only an administrator manage keys', async () => {
    for (const role of ['viewer', 'analyst', 'operator']) expect((await call('/api/api-keys', role)).status).toBe(403);
    db.query.mockResolvedValue({ rows: [{ id: 7, name: 'Accounting' }] });
    const listed = await call('/api/api-keys', 'admin');
    expect([listed.status, listed.headers.get('cache-control')]).toEqual([200, 'no-store']);
    const created = await call('/api/api-keys', 'admin', { method: 'POST', body: JSON.stringify({ name: 'Accounting', role: 'viewer' }) });
    expect(created.status).toBe(201);
    expect((await created.json()).key).toMatch(/^rck_[\w-]{43}$/);
    expect((await call('/api/api-keys', 'admin', { method: 'POST', body: JSON.stringify({ name: 'Accounting', role: 'admin' }) })).status).toBe(400);
    expect((await call('/api/api-keys/7', 'admin', { method: 'DELETE' })).status).toBe(200);
    expect((await call('/api/api-keys/x', 'admin', { method: 'DELETE' })).status).toBe(400);
    db.query.mockResolvedValue({ rows: [] });
    expect((await call('/api/api-keys/8', 'admin', { method: 'DELETE' })).status).toBe(404);
  });
});

describe('creating a key', () => {
  it('checks the name, the role and the expiry', () => {
    expect(apiKeyInput({ name: ' Accounting ', role: 'viewer' })).toEqual({ name: 'Accounting', role: 'viewer', expiresInDays: 90 });
    expect(apiKeyInput({ name: 'A', role: 'operator', expiresInDays: null }).expiresInDays).toBeNull();
    for (const body of [undefined, {}, { name: '', role: 'viewer' }, { name: 'x'.repeat(81), role: 'viewer' }, { name: 'a\nb', role: 'viewer' },
      { name: 'A', role: 'admin' }, { name: 'A', role: 'viewer', expiresInDays: 0 }, { name: 'A', role: 'viewer', expiresInDays: 366 },
      { name: 'A', role: 'viewer', expiresInDays: '30' }]) {
      expect(() => apiKeyInput(body)).toThrow(expect.objectContaining({ status: 400 }));
    }
  });

  it('stores the hash and the first characters, never the key', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ id: 1 }] });
    const { key } = await createApiKey({ query }, { name: 'Accounting', role: 'viewer' }, 'owner@example.com');
    const values = query.mock.calls[0][1];
    expect(values).toEqual(['Accounting', key.slice(0, 10), expect.stringMatching(/^[0-9a-f]{64}$/), 'viewer', 'owner@example.com', 90]);
    expect(JSON.stringify(values)).not.toContain(key);
  });
});
