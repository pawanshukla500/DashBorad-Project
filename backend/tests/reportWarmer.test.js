// The default Profit & Loss report is computed in the background, so a visitor's request is a cache hit.
import { readFileSync } from 'node:fs';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

let version = '1';
let storeCurrent = true;
vi.mock('../db/index.js', () => ({
  getPool: () => ({ query: async () => ({ rows: [{ version }] }) }),
}));
const { invalidateReportCache, reportCacheMiddleware, reportGateStats } = await import('../services/reportCache.js');
const { WARMED_REPORTS, startReportWarmer } = await import('../services/reportWarmer.js');

let computed = 0;
let status = 200;
let broken = false;
let partial = false;
const router = express.Router();
router.use(reportCacheMiddleware(req => req.path === '/profit-analysis'));
router.get('/profit-analysis', (req, res, next) => {
  computed += 1;
  if (broken) return next(new Error('route failed'));
  if (partial) res.locals.reportCacheSkip = true;
  res.status(status).json({ groupBy: req.query.groupBy, computed });
});
const pool = { query: async () => ({ rows: [{ fresh: storeCurrent }] }) };

let server, warmer;
// What the browser sends with no filter set, through a real HTTP server mounted like the API's.
const visit = async () => {
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/profit-analysis?groupBy=month`);
  return { cache: response.headers.get('x-report-cache'), body: await response.json() };
};
// The version is memoized for 1.5 s.
const later = (ms = 2_000) => vi.advanceTimersByTime(ms);
const tick = async () => { later(); await warmer.tick(); };
const write = () => { version = String(Number(version) + 1); };

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const app = express();
  app.use('/api', router);
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
});
afterAll(() => { warmer?.stop(); server.close(); vi.useRealTimers(); });
beforeEach(() => {
  warmer?.stop();
  warmer = startReportWarmer(pool, router, { intervalMs: 3_600_000 });
  invalidateReportCache();
  computed = 0;
  status = 200;
  broken = false;
  partial = false;
  storeCurrent = true;
});

describe('report warmer', () => {
  it('computes once the data is quiet, and the visitor reads that answer', async () => {
    await tick();
    expect(computed).toBe(0); // first look: not known to be quiet yet
    await tick();
    expect(computed).toBe(1);
    expect(await visit()).toEqual({ cache: 'HIT', body: { groupBy: 'month', computed: 1 } });
    await tick();
    expect(computed).toBe(1);
  });

  it('keeps the answer until the data changes, then computes it again', async () => {
    await tick();
    await tick();
    later(60 * 60_000); // past the 10 minute TTL of an ordinary entry
    expect((await visit()).cache).toBe('HIT');
    write();
    await tick();
    expect(computed).toBe(1); // still being written
    await tick();
    expect(computed).toBe(2);
    expect((await visit()).body.computed).toBe(2);
  });

  it('waits for the stored totals to be rebuilt', async () => {
    storeCurrent = false;
    await tick();
    await tick();
    expect(computed).toBe(0);
    storeCurrent = true;
    await tick();
    expect(computed).toBe(1);
  });

  it('backs off for five minutes after a failed report', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    status = 500;
    await tick();
    await tick();
    await tick();
    expect(computed).toBe(1);
    status = 200;
    later(5 * 60_000);
    await tick();
    expect(computed).toBe(2);
    warn.mockRestore();
  });

  it('frees its compute slot when the route passes an error on instead of answering', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    later(5 * 60_000);
    broken = true;
    await tick();
    await tick();
    expect(computed).toBe(1);
    expect(reportGateStats().active).toBe(0);
    warn.mockRestore();
  });

  it('does not recompute a partial report, which is never stored, at every look', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    later(5 * 60_000);
    partial = true;
    await tick();
    await tick();
    await tick();
    expect(computed).toBe(1);
    warn.mockRestore();
  });

  it('does nothing when the report cache is off', async () => {
    vi.stubEnv('REPORT_CACHE_TTL_MS', '0');
    later(5 * 60_000);
    await tick();
    await tick();
    expect(computed).toBe(0);
    vi.unstubAllEnvs();
  });

  it('asks for the grouping the page starts with', () => {
    const context = readFileSync(new URL('../../frontend/src/context/FilterContext.jsx', import.meta.url), 'utf8');
    const { groupBy } = WARMED_REPORTS.find(report => report.path === '/profit-analysis').query;
    expect(context).toContain(`groupBy: '${groupBy}'`);
  });
});
