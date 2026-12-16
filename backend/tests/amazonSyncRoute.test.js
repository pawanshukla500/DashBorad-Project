import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import http from 'node:http';

const query = vi.fn();
const run = vi.fn(async () => ({ status: 'ok' }));
vi.mock('../db/index.js', () => ({ getPool: () => ({ query }), isDbConfigured: async () => true }));
vi.mock('../services/amazonSpApi/index.js', () => ({ getAmazonSyncEngine: () => ({ run }) }));
vi.mock('../utils/backgroundJobs.js', () => ({ runInBackground: (_name, fn) => fn() }));

const { default: router } = await import('../routes/amazonSync.js');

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
