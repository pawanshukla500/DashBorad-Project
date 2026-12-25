// The desktop agent's SQL against a real server: migration, gaps, dashboard status, idempotent runs,
// documents and job creation. Runs only against the loopback ratecard_fixture database
// (RATECARD_TEST_DATABASE_URL), in an isolated schema.
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import express from 'express';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ pool: null }));
vi.mock('../db/index.js', () => ({ getPool: () => db.pool }));
vi.mock('../utils/firebaseAdmin.js', () => ({ auth: {}, getStorageBucket: () => ({ file: () => ({ save: async () => {} }) }) }));

const { applyDesktopAgentSchema } = await import('../db/desktopAgentMigration.js');
const { default: agentRoutes } = await import('../routes/desktopAgent.js');
const { workerJobsRouter } = await import('../routes/workerJobs.js');
const { agentAlerts, agentStatus, findGaps, istDate } = await import('../services/desktopAgent.js');

const url = process.env.RATECARD_TEST_DATABASE_URL;
const day = offset => istDate(new Date(Date.now() - offset * 86400000));

// Columns the agent reads and writes, as initDb.js creates them.
const TABLES = `
  CREATE TABLE workers (id TEXT PRIMARY KEY, name TEXT NOT NULL, version TEXT NOT NULL, platform TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'online', last_heartbeat TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    capabilities JSONB NOT NULL DEFAULT '[]'::jsonb, metadata JSONB NOT NULL DEFAULT '{}'::jsonb);
  CREATE TABLE worker_jobs (id BIGSERIAL PRIMARY KEY, idempotency_key TEXT UNIQUE, marketplace TEXT NOT NULL,
    seller_account TEXT NOT NULL DEFAULT 'default', job_type TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
    priority INT NOT NULL DEFAULT 0, lease_worker_id TEXT, progress_pct INT NOT NULL DEFAULT 0, progress_message TEXT,
    parameters JSONB NOT NULL DEFAULT '{}'::jsonb, error_code TEXT, error_message TEXT, created_by TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), completed_at TIMESTAMPTZ);
  CREATE TABLE rate_card_extractions (id BIGSERIAL PRIMARY KEY, marketplace TEXT NOT NULL, seller_account TEXT NOT NULL,
    extraction_date DATE NOT NULL, extracted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), status TEXT NOT NULL, error_message TEXT);
  CREATE TABLE rate_card_versions (id BIGSERIAL PRIMARY KEY, marketplace TEXT NOT NULL, seller_account TEXT NOT NULL,
    version_name TEXT NOT NULL, status TEXT NOT NULL, effective_from DATE, effective_to DATE,
    created_at TIMESTAMPTZ DEFAULT NOW(), published_at TIMESTAMPTZ)`;

describe.skipIf(!url)('desktop agent on PostgreSQL', () => {
  let admin, server, base, schema;

  beforeAll(async () => {
    const target = new URL(url);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) || target.pathname !== '/ratecard_fixture') {
      throw new Error('Integration tests require an isolated loopback ratecard_fixture database.');
    }
    admin = new Pool({ connectionString: url });
    schema = `agent_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    db.pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await db.pool.query(TABLES);
    await applyDesktopAgentSchema(db.pool);
    await applyDesktopAgentSchema(db.pool);

    const app = express();
    app.use(express.json({ limit: '50mb' }));
    app.use((req, _res, next) => { req.user = { email: 'agent@example.com', role: 'operator' }; next(); });
    app.use('/api/agent', agentRoutes);
    app.use('/api/worker-jobs', workerJobsRouter);
    server = createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}/api`;
  });

  afterAll(async () => {
    await new Promise(resolve => (server ? server.close(resolve) : resolve()));
    await db.pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  });

  const post = async (path, body) => {
    const response = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const count = async table => Number((await db.pool.query(`SELECT COUNT(*) AS n FROM ${table}`)).rows[0].n);

  it('finds missed dates and builds the dashboard from stored rows', async () => {
    for (const [offset, status] of [[5, 'validated'], [3, 'published'], [2, 'failed']]) {
      await db.pool.query(
        `INSERT INTO rate_card_extractions (marketplace, seller_account, extraction_date, status, error_message)
         VALUES ('flipkart', 'default', $1, $2, $3)`, [day(offset), status, status === 'failed' ? 'timeout' : null]);
    }
    // The failed day counts as missing; today is not missing yet.
    expect((await findGaps(db.pool, 'default')).flipkart).toEqual([day(4), day(2), day(1)]);

    await db.pool.query(
      `INSERT INTO workers (id, name, version, platform, metadata) VALUES ('pc-1', 'Office', '1.8.31', 'linux', $1)`,
      [JSON.stringify({ agent: { accounts: [{ account: 'myntra_ej', state: 'needs_login', since: 's' }] } })]);
    const status = await agentStatus(db.pool);
    expect(status.agents[0]).toMatchObject({ id: 'pc-1', online: true });
    expect(status.streams[0]).toMatchObject({ marketplace: 'flipkart', report_type: 'rate_card', last_success_date: day(3) });
    expect(status.streams[0].missing).toEqual([{ from: day(4), to: day(4), days: 1 }, { from: day(2), to: day(1), days: 2 }]);
    expect(status.failedRuns).toHaveLength(1);
    expect((await agentAlerts(db.pool)).signInRequired).toEqual([{ account: 'myntra_ej', since: 's', worker: 'Office' }]);
  });

  it('keeps one job, run and document however often they are sent', async () => {
    const job = { marketplace: 'myntra_vb', seller_account: 'myntra_vb', job_type: 'RATE_CARD_SCRAPE', idempotency_key: 'web-1' };
    const first = await post('/worker-jobs', job);
    const again = await post('/worker-jobs', job);
    expect(again.body).toMatchObject({ existing: true, job: { id: first.body.job.id } });
    expect(await count('worker_jobs')).toBe(1);

    const run = { run_key: 'b'.repeat(64), worker_id: 'pc-1', marketplace: 'myntra_vb', seller_account: 'myntra_vb',
      report_type: 'myntra_logistics', run_date: day(0), status: 'success', job_id: Number(first.body.job.id) };
    expect((await post('/agent/runs', run)).body.duplicate).toBe(false);
    expect((await post('/agent/runs', run)).body.duplicate).toBe(true);
    expect(await count('agent_runs')).toBe(1);
    expect((await db.pool.query('SELECT status FROM worker_jobs')).rows[0].status).toBe('completed');

    const bytes = Buffer.from('%PDF-1.7 card');
    const document = { marketplace: 'myntra_vb', seller_account: 'myntra_vb', doc_type: 'logistics_rate_card', seller_id: '10708',
      external_id: 'c1', file_name: 'c1.pdf', content_base64: bytes.toString('base64'), checksum: createHash('sha256').update(bytes).digest('hex') };
    expect((await post('/agent/documents', document)).body.duplicate).toBe(false);
    expect((await post('/agent/documents', document)).body.duplicate).toBe(true);
    expect(await count('agent_documents')).toBe(1);

    const status = await agentStatus(db.pool);
    expect(status.documents).toHaveLength(1);
    expect(status.streams.find(stream => stream.report_type === 'myntra_logistics')).toMatchObject({ last_status: 'success', seller_account: 'myntra_vb' });
  });
});
