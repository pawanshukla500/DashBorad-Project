// End to end across the two programs: the desktop's real queue and HTTP client against the real server
// routes. Only PostgreSQL, file storage, the rate comparison and the extraction pipeline are stand-ins, so a
// payload one side sends and the other refuses fails here.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createAgentRunner } from '../../desktop/agentRunner.js';
import { listDeliveries } from '../../desktop/outbox.js';
import { parsePortalRateSnapshot } from '../../desktop/portalRates.js';
import { normalizeScrapedCards } from '../../desktop/scrapeResults.js';
import { rateFixture } from '../../desktop/tests/fixtures/portalRateFixture.js';
import * as client from '../../desktop/workerClient.js';

const store = vi.hoisted(() => ({ jobs: [], runs: [], documents: [], files: new Map(), query: null }));
vi.mock('../db/index.js', () => ({ getPool: () => ({ query: (...args) => store.query(...args) }) }));
vi.mock('../utils/firebaseAdmin.js', () => ({ auth: {}, getStorageBucket: () => ({ file: name => ({ save: async bytes => { store.files.set(name, bytes); } }) }) }));
vi.mock('../services/rateCardCanonicalEngine.js', () => ({ compareScrapedRatesWithActive: async () => ({ fingerprint: 'f', diffs: [], diffCount: 0, summary: {} }) }));
vi.mock('../services/rateCardExtractionPipeline.js', () => ({ processRateCardExtraction: async () => ({}) }));

const { default: agentRoutes } = await import('../routes/desktopAgent.js');
const { workerJobsRouter } = await import('../routes/workerJobs.js');
const { mutationAccessGuard } = await import('../utils/authMiddleware.js');

const stored = { '2026-12-20': true, '2026-12-23': true };

store.query = async (sql, params = []) => {
  const text = String(sql);
  if (text.includes('INSERT INTO worker_jobs')) {
    const [key, marketplace, seller_account, job_type] = params;
    if (store.jobs.some(job => job.idempotency_key === key)) return { rows: [] };
    const job = { id: store.jobs.length + 1, idempotency_key: key, marketplace, seller_account, job_type, status: 'queued', parameters: JSON.parse(params[5]), lease_worker_id: null };
    store.jobs.push(job);
    return { rows: [job] };
  }
  if (text.includes('FROM worker_jobs WHERE idempotency_key')) return { rows: store.jobs.filter(job => job.idempotency_key === params[0]) };
  if (text.includes('FROM worker_jobs WHERE id = $1')) return { rows: store.jobs.filter(job => job.id === Number(params[0])) };
  if (text.includes('FROM rc_commission') || text.includes('FROM rc_fixed_fee')) return { rows: [{ category: 'kurta' }] };
  if (text.includes('FROM rc_')) return { rows: [] };
  if (text.includes('FROM orders')) return { rows: [{ category: 'kurta', order_rows: 1, valid_fsn_order_rows: 1 }] };
  if (text.includes("status = 'completed'")) {
    const job = store.jobs.find(item => item.id === Number(text.includes('Documents received') ? params[0] : params[2]));
    job.status = 'completed';
    return { rows: [job] };
  }
  if (text.includes('INSERT INTO agent_runs')) {
    if (store.runs.some(run => run[0] === params[0])) return { rows: [] };
    store.runs.push(params);
    return { rows: [{ id: store.runs.length }] };
  }
  if (text.includes('SELECT id FROM agent_documents')) return { rows: [] };
  if (text.includes('INSERT INTO agent_documents')) { store.documents.push(params); return { rows: [{ id: store.documents.length }] }; }
  if (text.includes('FROM rate_card_extractions')) {
    return { rows: Object.keys(stored).map(date => ({ marketplace: 'flipkart', date, first_date: '2026-12-20' })) };
  }
  throw new Error(`Unexpected query: ${text}`);
};

describe('desktop agent to server', () => {
  let server, dir, runner;
  const previous = { node: process.env.NODE_ENV, api: process.env.API_SERVER_URL };
  const clock = new Date('2026-12-25T12:00:00Z'); // the 25th both in India and on the test machine

  beforeAll(async () => {
    // The server reads today from the system clock: it must be the runner's day, whenever this runs.
    vi.useFakeTimers({ toFake: ['Date'], now: clock });
    const app = express();
    app.get('/api/health', (_req, res) => res.json({ dataSource: 'sql' }));
    app.use(express.json({ limit: '50mb' }));
    app.use((req, _res, next) => { req.user = { email: 'agent@example.com', role: 'operator' }; next(); });
    app.use('/api/agent', mutationAccessGuard, agentRoutes);
    app.use('/api/worker-jobs', mutationAccessGuard, workerJobsRouter);
    server = createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    process.env.NODE_ENV = 'test';
    process.env.API_SERVER_URL = `http://127.0.0.1:${server.address().port}`;
    client.clearCachedActiveServer();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-contract-'));
    runner = createAgentRunner({
      dir, now: () => clock, workerId: () => 'pc-1', authorize: async () => ({ idToken: 'fixture', user: { role: 'operator' } }),
      api: {
        reportRuns: client.reportScheduledExtractionViaApi, reportRun: client.reportAgentRunViaApi,
        uploadDocument: client.uploadAgentDocumentViaApi, fetchGaps: client.fetchAgentGapsViaApi
      }
    });
  });

  afterAll(async () => {
    vi.useRealTimers();
    process.env.NODE_ENV = previous.node;
    if (previous.api === undefined) delete process.env.API_SERVER_URL; else process.env.API_SERVER_URL = previous.api;
    client.clearCachedActiveServer();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('delivers a rate-card run, which the server accepts and completes', async () => {
    const cards = normalizeScrapedCards(['FBF', 'NON_FBF'].map(fulfilment => parsePortalRateSnapshot(
      rateFixture(fulfilment), { vertical: 'kurta', marketplace: 'flipkart', fulfilment, effectiveDate: '2026-12-25', portalVertical: 'kurta' })));
    runner.queueRateCardRun({ marketplaceCards: cards, localDate: '2026-12-25', attempt: 1, marketplaces: ['flipkart'], runStartedAt: 'R1', source: 'desktop_schedule' });
    await runner.flush();
    expect(listDeliveries(dir)).toEqual([]);
    expect(store.jobs).toMatchObject([{ job_type: 'RATE_CARD_SYNC', status: 'completed' }]);
  });

  it('delivers a sign-in pause and a Myntra capture with its document', async () => {
    runner.setSignedIn('myntra_vb', false, 'Sign in again.');
    const bytes = Buffer.from('%PDF-1.7 logistics');
    runner.queueAgentRun({
      account: 'myntra_ej', reportType: 'myntra_logistics', status: 'success', message: 'Rate card documents unchanged.',
      details: { sellerId: '45833', comparisons: [] },
      // The shape main.js builds in queueMyntraCapture.
      documents: [{ marketplace: 'myntra_ej', seller_account: 'myntra_ej', doc_type: 'logistics_rate_card', seller_id: '45833',
        external_id: '8812', checksum: createHash('sha256').update(bytes).digest('hex'), file_name: 'myntra-myntra_ej-8812.pdf',
        content_base64: bytes.toString('base64') }]
    });
    await runner.flush();
    expect(listDeliveries(dir)).toEqual([]);
    expect(store.runs.map(run => [run[2], run[4], run[6]])).toEqual([
      ['myntra_vb', 'myntra_logistics', 'signin_required'],
      ['myntra_ej', 'myntra_logistics', 'success']
    ]);
    expect(store.documents).toHaveLength(1);
    expect(store.files.size).toBe(1);
  });

  it('learns the missed dates from the server and queues them as a backfill', async () => {
    expect(await runner.recoverMissingDates()).toEqual(['2026-12-21', '2026-12-22', '2026-12-24']);
  });
});
