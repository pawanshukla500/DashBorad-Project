// /api/agent and the worker-job changes the desktop agent depends on: role gates, idempotent delivery,
// document checks, missed-date logic and the heartbeat allow-list. SQL runs for real in
// desktopAgentPostgres.test.js.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ query: vi.fn(), files: new Map(), storageError: null }));
vi.mock('../db/index.js', () => ({ getPool: () => ({ query: state.query }) }));
vi.mock('../utils/firebaseAdmin.js', () => ({
  auth: {},
  getStorageBucket: () => ({
    file: path => ({
      save: async bytes => { if (state.storageError) throw state.storageError; state.files.set(path, bytes); },
      download: async () => [state.files.get(path)]
    })
  })
}));

const { default: agentRoutes } = await import('../routes/desktopAgent.js');
const { workerJobsRouter, safeWorkerMetadata } = await import('../routes/workerJobs.js');
const { agentAlerts, agentStatus, dateRanges, findGaps, verifyDocument } = await import('../services/desktopAgent.js');
const { mutationAccessGuard } = await import('../utils/authMiddleware.js');
const { mutationChangesReportData } = await import('../routes/index.js');

let server, base, role = 'operator';

beforeAll(async () => {
  const app = express();
  app.use(express.json({ limit: '50mb' }));
  app.use((req, _res, next) => { req.user = { email: 'agent@example.com', role }; next(); });
  app.use('/api/agent', mutationAccessGuard, agentRoutes);
  app.use('/api/worker-jobs', workerJobsRouter);
  server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;
});
afterAll(() => new Promise(resolve => server.close(resolve)));

beforeEach(() => {
  role = 'operator';
  state.query.mockReset();
  state.query.mockResolvedValue({ rows: [] });
  state.files.clear();
  state.storageError = null;
});

const get = path => fetch(`${base}${path}`);
const post = (path, body) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const calls = text => state.query.mock.calls.filter(([sql]) => String(sql).includes(text));

const run = (extra = {}) => ({
  run_key: 'a'.repeat(64), worker_id: 'pc-1', marketplace: 'myntra_vb', seller_account: 'myntra_vb',
  report_type: 'myntra_logistics', run_date: '2026-12-20', status: 'success', ...extra
});
const pdf = Buffer.from('%PDF-1.7 rate card');
const document = (extra = {}) => ({
  marketplace: 'myntra_vb', seller_account: 'myntra_vb', doc_type: 'logistics_rate_card', seller_id: '10708',
  external_id: 'card-1', file_name: 'myntra-vb-card-1.pdf', content_base64: pdf.toString('base64'),
  checksum: createHash('sha256').update(pdf).digest('hex'), ...extra
});

describe('agent API access', () => {
  it('keeps the dashboard reads for analyst and above, and writes for operator and admin', async () => {
    role = 'viewer';
    expect((await get('/agent/alerts')).status).toBe(403);
    role = 'analyst';
    expect((await get('/agent/alerts')).status).toBe(200);
    expect((await post('/agent/runs', run())).status).toBe(403);
    expect((await post('/agent/documents', document())).status).toBe(403);
    expect((await get('/agent/documents/1/download')).status).toBe(403);
  });

  it('does not clear the report cache on agent writes', () => {
    expect(mutationChangesReportData('POST', '/agent/runs')).toBe(false);
    expect(mutationChangesReportData('POST', '/agent/documents')).toBe(false);
  });
});

describe('agent run log', () => {
  it('rejects a run with an unknown account, date or key without writing', async () => {
    for (const bad of [{ marketplace: 'amazon' }, { run_date: 'today' }, { run_date: '2026-13-40' }, { run_date: '2026-02-30' }, { run_date: null }, { run_key: 'x' }, { status: 'done' }, { job_id: 'abc' }]) {
      expect((await post('/agent/runs', run(bad))).status).toBe(400);
    }
    expect(state.query).not.toHaveBeenCalled();
  });

  it('records a run once and reports a repeat as a duplicate', async () => {
    state.query.mockResolvedValueOnce({ rows: [{ id: 1 }] });
    expect(await (await post('/agent/runs', run())).json()).toEqual({ success: true, duplicate: false });
    expect(await (await post('/agent/runs', run())).json()).toEqual({ success: true, duplicate: true });
    expect(calls('ON CONFLICT (run_key) DO NOTHING')).toHaveLength(2);
    expect(calls('UPDATE worker_jobs')).toHaveLength(0);
  });

  it('completes the web-requested Myntra job only for its own successful run', async () => {
    await post('/agent/runs', run({ job_id: 7 }));
    expect(calls('UPDATE worker_jobs')[0][1]).toEqual([7, 'myntra_vb', 'pc-1']);
    state.query.mockClear();
    await post('/agent/runs', run({ job_id: 7, status: 'failed' }));
    await post('/agent/runs', run({ job_id: 7, marketplace: 'flipkart' }));
    expect(calls('UPDATE worker_jobs')).toHaveLength(0);
  });
});

describe('agent documents', () => {
  it('accepts only the account\'s own, complete PDF', () => {
    expect(verifyDocument(document())).toEqual(pdf);
    for (const bad of [
      { seller_id: '45833' }, { seller_account: 'myntra_ej' }, { checksum: 'f'.repeat(64) }, { file_name: '../x.pdf' },
      { content_base64: Buffer.from('hello').toString('base64') }, { doc_type: 'settlement' }, { marketplace: 'flipkart' }
    ]) {
      expect(() => verifyDocument(document(bad))).toThrow();
    }
  });

  it('stores the file before its row, under the account and checksum', async () => {
    state.query.mockImplementation(async sql => ({ rows: String(sql).includes('INSERT') ? [{ id: 3 }] : [] }));
    const response = await (await post('/agent/documents', document())).json();
    expect(response).toEqual({ success: true, duplicate: false, id: 3 });
    expect([...state.files.keys()]).toEqual([`agent-documents/myntra_vb/${document().checksum}.pdf`]);
  });

  it('does not store the same content twice', async () => {
    state.query.mockResolvedValue({ rows: [{ id: 3 }] });
    expect(await (await post('/agent/documents', document())).json()).toEqual({ success: true, duplicate: true, id: 3 });
    expect(state.files.size).toBe(0);
    expect(calls('INSERT INTO agent_documents')).toHaveLength(0);
  });

  it('writes no row when the file could not be saved, so the desktop sends it again', async () => {
    state.storageError = new Error('bucket unavailable');
    expect((await post('/agent/documents', document())).status).toBe(500);
    expect(calls('INSERT INTO agent_documents')).toHaveLength(0);
  });
});

describe('missed dates', () => {
  const pool = rows => ({ query: async () => ({ rows }) });
  const now = new Date('2026-12-15T06:00:00+05:30');
  const row = (marketplace, date, first) => ({ marketplace, date, first_date: first });

  it('lists the uncovered days between the first committed run and yesterday', async () => {
    const gaps = await findGaps(pool([row('flipkart', '2026-12-10', '2026-12-10'), row('flipkart', '2026-12-12', '2026-12-10')]),
      'default', ['flipkart', 'shopsy'], now);
    // Shopsy was never synced: it has no checkpoint, so nothing is called missing.
    expect(gaps).toEqual({ flipkart: ['2026-12-11', '2026-12-13', '2026-12-14'], shopsy: [] });
    expect(dateRanges(gaps.flipkart)).toEqual([{ from: '2026-12-11', to: '2026-12-11', days: 1 }, { from: '2026-12-13', to: '2026-12-14', days: 2 }]);
  });

  it('looks back no further than 62 days', async () => {
    const gaps = await findGaps(pool([row('flipkart', '2026-09-01', '2026-09-01')]), 'default', ['flipkart'], new Date('2027-03-01T06:00:00+05:30'));
    expect(gaps.flipkart[0]).toBe('2026-12-29');
    expect(gaps.flipkart).toHaveLength(62);
  });

  it('refuses an unknown marketplace', async () => {
    expect((await get('/agent/gaps?seller_account=default&marketplaces=amazon')).status).toBe(400);
  });
});

describe('agent status', () => {
  it('calls missed dates unknown, not none, for a marketplace that never committed a run', async () => {
    const pool = { query: async sql => ({ rows: String(sql).includes('AS last_success_date') && String(sql).includes('FROM rate_card_extractions')
      ? [{ marketplace: 'flipkart', seller_account: 'default', last_success_at: null }] : [] }) };
    const { streams } = await agentStatus(pool);
    expect(streams[0].missing).toBeNull();
  });
});

describe('agent alerts', () => {
  it('asks for a sign-in from the most recently heard PC and flags a silent agent', async () => {
    const worker = (name, online, accounts) => ({ name, online, last_heartbeat: '2026-12-20T00:00:00Z', report: { accounts } });
    const rows = [
      worker('Office', false, [{ account: 'myntra_ej', state: 'needs_login', since: 't1' }, { account: 'myntra_vb', state: 'ok' }]),
      worker('Old PC', false, [{ account: 'myntra_vb', state: 'needs_login' }])
    ];
    const alerts = await agentAlerts({ query: async () => ({ rows }) });
    expect(alerts.signInRequired).toEqual([{ account: 'myntra_ej', since: 't1', worker: 'Office' }]);
    expect(alerts.agentOffline).toBe(true);
    expect((await agentAlerts({ query: async () => ({ rows: [] }) })).agentOffline).toBe(false);
  });
});

describe('worker changes the agent relies on', () => {
  it('returns the existing job when the same create is sent again, and refuses a reused key', async () => {
    const stored = { id: 9, marketplace: 'flipkart', seller_account: 'default', job_type: 'RATE_CARD_SYNC', status: 'completed', parameters: {} };
    state.query.mockImplementation(async sql => ({ rows: String(sql).includes('INSERT') ? [] : [stored] }));
    const body = { marketplace: 'flipkart', job_type: 'RATE_CARD_SYNC', idempotency_key: 'schedule:flipkart:default:2026-12-20:1:x' };
    expect(await (await post('/worker-jobs', body)).json()).toMatchObject({ existing: true, job: { id: 9 } });
    expect((await post('/worker-jobs', { ...body, marketplace: 'shopsy' })).status).toBe(409);
    expect((await post('/worker-jobs', { ...body, parameters: { source: 'desktop_manual' } })).status).toBe(409);
  });

  it('stores only allow-listed agent fields from a heartbeat', () => {
    const metadata = safeWorkerMetadata({ arch: 'x64', agent: {
      version: '1.8.31', nextRunAt: '2026-12-21T06:30:00Z', token: 'SECRET',
      accounts: [{ account: 'myntra_vb', state: 'needs_login', since: 's', message: 'Sign in', cookie: 'SECRET' }],
      outbox: { pending: '2', oldestAt: null, lastError: 'offline', payload: 'SECRET' }
    } });
    expect(metadata).toEqual({ arch: 'x64', agent: {
      version: '1.8.31', nextRunAt: '2026-12-21T06:30:00Z',
      accounts: [{ account: 'myntra_vb', state: 'needs_login', since: 's', message: 'Sign in' }],
      outbox: { pending: 2, oldestAt: null, lastError: 'offline' }
    } });
    expect(safeWorkerMetadata({ agent: 'junk' })).toEqual({});
  });
});
