import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import http from 'node:http';

const query = vi.fn();
const run = vi.fn(async () => ({ status: 'ok' }));
vi.mock('../db/index.js', () => ({ getPool: () => ({ query }), isDbConfigured: async () => true }));
vi.mock('../services/amazonSpApi/index.js', () => ({ getAmazonSyncEngine: () => ({ run }) }));
vi.mock('../utils/backgroundJobs.js', () => ({ runInBackground: (_name, fn) => fn() }));
const buildOrderTrail = vi.fn();
vi.mock('../services/amazonSpApi/orderTrail.js', async (importOriginal) => ({ ...(await importOriginal()), buildOrderTrail }));

const { default: router } = await import('../routes/amazonSync.js');
const { FIRST_FETCH_STREAMS } = await import('../services/amazonSpApi/sync.js');

async function call(path, init) {
  const app = express(); app.use(express.json()); app.use('/api/amazon-sync', router);
  const server = http.createServer(app); await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/amazon-sync${path}`, init);
    return { status: res.status, body: await res.json() };
  } finally { server.close(); }
}

async function post(body) {
  const app = express(); app.use(express.json()); app.use('/api/amazon-sync', router);
  const server = http.createServer(app); await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/amazon-sync/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  } finally { server.close(); }
}

describe('POST /api/amazon-sync/run', () => {
  beforeEach(() => { query.mockReset(); run.mockClear(); });

  it('answers 409 and starts nothing while a run is in progress', async () => {
    query.mockResolvedValue({ rowCount: 1 });
    const res = await post({});
    expect(res.status).toBe(409);
    expect(run).not.toHaveBeenCalled();
  });

  it('starts the run when none is in progress, and rejects unknown streams', async () => {
    query.mockResolvedValue({ rowCount: 0 });
    expect((await post({ streams: ['orders'] })).status).toBe(202);
    expect(run).toHaveBeenCalledWith({ trigger: 'manual', streams: ['orders'] });
    expect((await post({ streams: ['nope'] })).status).toBe(400);
  });
});

describe('POST /api/amazon-sync/run first-fetch mode', () => {
  beforeEach(() => { query.mockReset(); run.mockClear(); });

  it('runs every first-fetch stream in order, ignoring a streams list', async () => {
    query.mockResolvedValue({ rowCount: 0 });
    const res = await post({ mode: 'first-fetch', streams: ['nope'] });
    expect(res.status).toBe(202);
    expect(res.body.streams).toEqual(FIRST_FETCH_STREAMS);
    expect(run).toHaveBeenCalledWith({ trigger: 'manual', streams: FIRST_FETCH_STREAMS });
  });
});

describe('GET /api/amazon-sync/status', () => {
  beforeEach(() => { query.mockReset(); });

  it('adds the first-fetch progress and the QWHF advisory, and does not recount Flex rows (the coverage tiles own those)', async () => {
    query.mockImplementation(async (sql) => {
      if (/FROM amazon_fc_master/.test(sql)) return { rows: [{ fc_type: 'FBA' }] };
      return { rows: [], rowCount: 0 };
    });
    const res = await call('/status');
    expect(res.status).toBe(200);
    expect(res.body.firstFetch.state).toBe('not_started');
    expect(res.body.firstFetch.streams.map(s => s.stream)).toEqual(FIRST_FETCH_STREAMS);
    expect(res.body.flexReturns).toBeUndefined();
    expect(query.mock.calls.some(([sql]) => /FROM returns/.test(sql))).toBe(false);
    expect(res.body.notes).toHaveLength(1);
  });

  it('lists only failing windows the cursor has not passed', async () => {
    query.mockImplementation(async () => ({ rows: [], rowCount: 0 }));
    await call('/status');
    const failing = query.mock.calls.map(([sql]) => sql).find(sql => /c\.status = 'error'/.test(sql));
    expect(failing).toMatch(/c\.window_end > k\.synced_through/);
  });

  it('has no QWHF advisory once QWHF is typed Flex', async () => {
    query.mockImplementation(async (sql) => (/FROM amazon_fc_master/.test(sql) ? { rows: [{ fc_type: 'Flex' }] } : { rows: [{ rows: 0 }], rowCount: 0 }));
    expect((await call('/status')).body.notes).toEqual([]);
  });

  it('reports whether the three SP-API credentials are set, and never returns their values', async () => {
    const saved = { LWA_CLIENT_ID: process.env.LWA_CLIENT_ID, LWA_CLIENT_SECRET: process.env.LWA_CLIENT_SECRET, SP_API_REFRESH_TOKEN: process.env.SP_API_REFRESH_TOKEN };
    query.mockImplementation(async () => ({ rows: [], rowCount: 0 }));
    try {
      process.env.LWA_CLIENT_ID = 'client-id-value';
      process.env.LWA_CLIENT_SECRET = 'client-secret-value';
      process.env.SP_API_REFRESH_TOKEN = 'refresh-token-value';
      const ready = await call('/status');
      expect(ready.body.credentialsConfigured).toBe(true);
      expect(JSON.stringify(ready.body)).not.toMatch(/client-id-value|client-secret-value|refresh-token-value/);
      delete process.env.SP_API_REFRESH_TOKEN;
      expect((await call('/status')).body.credentialsConfigured).toBe(false);
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

describe('GET /api/amazon-sync/order/:orderId', () => {
  beforeEach(() => { buildOrderTrail.mockReset(); });

  it('rejects an id that is not an Amazon order id before touching the database', async () => {
    expect((await call('/order/not-an-order')).status).toBe(400);
    expect(buildOrderTrail).not.toHaveBeenCalled();
  });

  it('answers 404 when nothing is stored and 200 with the trail when it is', async () => {
    buildOrderTrail.mockResolvedValueOnce({ found: false });
    expect((await call('/order/171-1111111-2222222')).status).toBe(404);
    buildOrderTrail.mockResolvedValueOnce({ found: true, orderId: '171-1111111-2222222', lines: [] });
    const ok = await call('/order/171-1111111-2222222');
    expect(ok.status).toBe(200);
    expect(ok.body.orderId).toBe('171-1111111-2222222');
  });

  it('hides the database error text from the client', async () => {
    buildOrderTrail.mockRejectedValueOnce(new Error('relation "secret_table" does not exist'));
    const res = await call('/order/171-1111111-2222222');
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(JSON.stringify(res.body)).not.toContain('secret_table');
  });
});
