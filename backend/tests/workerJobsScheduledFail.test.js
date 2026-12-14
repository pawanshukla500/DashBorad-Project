import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { createServer } from 'node:http';

// A scheduled desktop run reports a failure through the RATE_CARD_SYNC job it created itself,
// while that job is still queued (no worker ever claims a RATE_CARD_SYNC job).
const state = vi.hoisted(() => ({ query: vi.fn(), process: vi.fn(), job: null, user: null }));
vi.mock('../db/index.js', () => ({ getPool: () => ({ query: state.query }) }));
vi.mock('../services/featureReadiness.js', () => ({ requireFeatureReady: () => (_req, _res, next) => next() }));
vi.mock('../services/rateCardExtractionPipeline.js', () => ({ processRateCardExtraction: state.process }));
vi.mock('../utils/backgroundJobs.js', () => ({ runInBackground: (_name, fn) => fn() }));

const { workerJobsRouter } = await import('../routes/workerJobs.js');

let server;
async function fail(body = { error_message: 'Seller Hub sign-in expired', error_code: 'SCHEDULED_RUN_FAILED' }) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = state.user; next(); });
  app.use('/api/worker-jobs', workerJobsRouter);
  server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return fetch(`http://127.0.0.1:${server.address().port}/api/worker-jobs/41/fail`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

beforeEach(() => {
  state.job = { status: 'queued', lease_worker_id: null, job_type: 'RATE_CARD_SYNC', marketplace: 'flipkart', seller_account: 'default', created_by: 'operator@example.com' };
  state.user = { email: 'operator@example.com', role: 'operator' };
  state.process.mockReset().mockResolvedValue({ outcome: 'failed' });
  state.query.mockReset().mockImplementation(async (sql, params) => {
    const text = String(sql);
    if (text.includes('FROM worker_jobs WHERE id = $1')) return { rows: state.job ? [state.job] : [] };
    if (text.includes('UPDATE worker_jobs')) {
      const j = state.job;
      const ok = ['claimed', 'running'].includes(j.status) || (params[3] && j.status === 'queued' && !j.lease_worker_id && j.job_type === 'RATE_CARD_SYNC');
      return { rows: ok ? [{ id: params[0], status: 'failed' }] : [] };
    }
    throw new Error(`unexpected query ${text}`);
  });
});
afterEach(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  server = null;
});

describe('POST /api/worker-jobs/:id/fail for a scheduled RATE_CARD_SYNC job', () => {
  it('lets the creator fail its own queued job and records the failed run', async () => {
    const res = await fail();
    expect(res.status).toBe(200);
    expect(state.query.mock.calls.find(([sql]) => sql.includes('UPDATE worker_jobs'))[1]).toEqual(['41', 'Seller Hub sign-in expired', 'SCHEDULED_RUN_FAILED', true]);
    expect(state.process).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      marketplace: 'flipkart', sellerAccount: 'default', runError: 'Seller Hub sign-in expired', jobId: '41' }));
  });

  it('records which desktop path ran it, and only a known label', async () => {
    state.job.parameters = { source: 'desktop_manual' };
    await fail();
    expect(state.process).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ source: 'desktop_manual' }));
    await new Promise(resolve => server.close(resolve));
    state.job.parameters = { source: 'anything-else' };
    await fail();
    expect(state.process).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ source: 'desktop_worker' }));
  });

  it('lets an admin fail it', async () => {
    state.user = { email: 'admin@example.com', role: 'admin' };
    expect((await fail()).status).toBe(200);
  });

  it('refuses another operator with 409 and records nothing', async () => {
    state.user = { email: 'other@example.com', role: 'operator' };
    const res = await fail();
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('JOB_NOT_ACTIVE');
    expect(state.query.mock.calls.some(([sql]) => sql.includes('UPDATE worker_jobs'))).toBe(false);
    expect(state.process).not.toHaveBeenCalled();
  });

  it('keeps the old rule for a queued scrape job or a leased sync job', async () => {
    state.job = { ...state.job, job_type: 'RATE_CARD_SCRAPE' };
    expect((await fail()).status).toBe(409);
    await new Promise(resolve => server.close(resolve));
    state.job = { ...state.job, job_type: 'RATE_CARD_SYNC', lease_worker_id: 'worker-1' };
    expect((await fail()).status).toBe(409);
    expect(state.process).not.toHaveBeenCalled();
  });
});
