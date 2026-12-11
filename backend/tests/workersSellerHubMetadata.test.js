import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { createServer } from 'node:http';

// GET /api/workers feeds the admin Seller Hub session panel; cookie names/expiry and
// backfill state must not reach non-admin roles even though they may list workers.
const state = vi.hoisted(() => ({ query: vi.fn(), user: null }));
vi.mock('../db/index.js', () => ({ getPool: () => ({ query: state.query }) }));
vi.mock('../services/featureReadiness.js', () => ({ requireFeatureReady: () => (_req, _res, next) => next() }));
vi.mock('../services/rateCardExtractionPipeline.js', () => ({ processRateCardExtraction: vi.fn() }));
vi.mock('../utils/backgroundJobs.js', () => ({ runInBackground: (_name, fn) => fn() }));

const { workersRouter } = await import('../routes/workerJobs.js');

let server;
async function listWorkers() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = state.user; next(); });
  app.use('/api/workers', workersRouter);
  server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/workers`);
  return { status: res.status, body: await res.json() };
}

beforeEach(() => {
  state.query.mockReset().mockResolvedValue({
    rows: [{
      id: 1, name: 'worker-1', metadata: { sellerHub: { profileState: 'authenticated', cookieCount: 1, cookies: [{ name: 'session', domain: '.flipkart.com', expires: null, session: true }] } },
    }],
  });
});
afterEach(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  server = null;
});

describe('POST /api/workers/register metadata sanitizing', () => {
  it('stores only the sanitized sellerHub report and keeps other fields', async () => {
    state.query.mockReset().mockImplementation(async (_sql, params) => ({ rows: [{ id: params[0] }] }));
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { email: 'op@example.com', role: 'operator' }; next(); });
    app.use('/api/workers', workersRouter);
    server = createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/workers/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'w1', name: 'W1', metadata: { arch: 'x64', sellerHub: { profileState: 'authenticated', cookieCount: 2, cookies: [null, { name: 'ok', domain: '.flipkart.com', secret: 'drop-me' }] } } }),
    });
    expect(res.status).toBe(200);
    const stored = JSON.parse(state.query.mock.calls[0][1][5]);
    expect(stored.arch).toBe('x64');
    expect(stored.sellerHub.cookies).toHaveLength(2);
    expect(stored.sellerHub.cookies[0]).toEqual({ name: '', domain: '', expires: null, session: false });
    expect(stored.sellerHub.cookies[1]).toEqual({ name: 'ok', domain: '.flipkart.com', expires: null, session: false });
  });
});

describe('GET /api/workers Seller Hub metadata visibility', () => {
  it('strips sellerHub metadata for non-admin roles', async () => {
    state.user = { email: 'op@example.com', role: 'operator' };
    const { body } = await listWorkers();
    expect(body.workers[0].metadata).toEqual({});
  });

  it('keeps sellerHub metadata for admins', async () => {
    state.user = { email: 'admin@example.com', role: 'admin' };
    const { body } = await listWorkers();
    expect(body.workers[0].metadata.sellerHub.profileState).toBe('authenticated');
  });
});
