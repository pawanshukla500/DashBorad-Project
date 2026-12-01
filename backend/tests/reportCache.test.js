import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let versionRows;
let versionError;

vi.mock('../db/index.js', () => ({
  getPool: () => ({
    query: vi.fn(async () => {
      if (versionError) throw versionError;
      return { rows: versionRows };
    }),
  }),
}));

const {
  invalidateReportCache,
  reportCacheMiddleware,
  reportCacheSize,
  reportGateStats,
} = await import('../services/reportCache.js');

const cacheEverything = reportCacheMiddleware(() => true);

function fakeRequest(path, query = {}) {
  return { method: 'GET', baseUrl: '/api', path, query };
}

function fakeResponse() {
  const res = {
    statusCode: 200,
    headers: {},
    body: undefined,
    writableEnded: false,
    closeHandlers: [],
    finishHandlers: [],
    set(name, value) { this.headers[name] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) {
      this.body = body;
      this.writableEnded = true;
      for (const handler of this.finishHandlers.splice(0)) handler();
      return this;
    },
    on(event, handler) {
      if (event === 'close') this.closeHandlers.push(handler);
      if (event === 'finish') this.finishHandlers.push(handler);
      return this;
    },
    once(event, handler) { return this.on(event, handler); },
  };
  return res;
}

// Runs the middleware; when it calls next(), the "route handler" responds.
async function request(path, query, handler) {
  const req = fakeRequest(path, query);
  const res = fakeResponse();
  let handled = false;
  await cacheEverything(req, res, async () => {
    handled = true;
    await handler(req, res);
  });
  return { res, handled };
}

async function advanceVersion(value) {
  versionRows = [{ version: value }];
  // Let the 1.5 s version memo expire.
  vi.advanceTimersByTime(2_000);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  versionRows = [{ version: '100' }];
  versionError = null;
  invalidateReportCache();
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.REPORT_CACHE_TTL_MS;
});

describe('report cache', () => {
  it('serves a second identical request from cache while the data version is unchanged', async () => {
    const handler = vi.fn((req, res) => res.json({ total: 1 }));

    const first = await request('/summary', { marketplace: 'amazon' }, handler);
    const second = await request('/summary', { marketplace: 'amazon' }, handler);

    expect(first.res.headers['X-Report-Cache']).toBe('MISS');
    expect(second.handled).toBe(false);
    expect(second.res.headers['X-Report-Cache']).toBe('HIT');
    expect(second.res.body).toEqual({ total: 1 });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('keys on the query string, ignoring _refresh and empty values', async () => {
    const handler = vi.fn((req, res) => res.json({ marketplace: req.query.marketplace || 'all' }));

    await request('/summary', { marketplace: 'amazon', brand: '' }, handler);
    const other = await request('/summary', { marketplace: 'flipkart' }, handler);
    const same = await request('/summary', { marketplace: 'amazon' }, handler);

    expect(other.res.body).toEqual({ marketplace: 'flipkart' });
    expect(same.res.headers['X-Report-Cache']).toBe('HIT');
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it('recomputes after any database write changes the version, even one this process did not make', async () => {
    let total = 1;
    const handler = vi.fn((req, res) => res.json({ total }));

    await request('/summary', {}, handler);
    total = 2;
    await advanceVersion('101');
    const after = await request('/summary', {}, handler);

    expect(after.handled).toBe(true);
    expect(after.res.body).toEqual({ total: 2 });
  });

  it('always recomputes for an explicit _refresh and replaces the cached entry', async () => {
    let total = 1;
    const handler = vi.fn((req, res) => res.json({ total }));

    await request('/summary', {}, handler);
    total = 5;
    const refreshed = await request('/summary', { _refresh: '3' }, handler);
    const next = await request('/summary', {}, handler);

    expect(refreshed.res.headers['X-Report-Cache']).toBe('REFRESHED');
    expect(refreshed.res.body).toEqual({ total: 5 });
    expect(next.res.headers['X-Report-Cache']).toBe('HIT');
    expect(next.res.body).toEqual({ total: 5 });
  });

  it('does not store a response that was computing when the cache was invalidated', async () => {
    const handler = vi.fn((req, res) => {
      invalidateReportCache(); // a write finishes while this read is running
      res.json({ total: 'stale' });
    });

    await request('/summary', {}, handler);

    expect(reportCacheSize()).toBe(0);
  });

  it('never caches error responses', async () => {
    const handler = vi.fn((req, res) => res.status(500).json({ error: 'boom' }));

    await request('/summary', {}, handler);
    const second = await request('/summary', {}, handler);

    expect(second.handled).toBe(true);
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it('expires entries after REPORT_CACHE_TTL_MS', async () => {
    process.env.REPORT_CACHE_TTL_MS = '60000';
    const handler = vi.fn((req, res) => res.json({ total: 1 }));

    await request('/summary', {}, handler);
    vi.advanceTimersByTime(61_000);
    const later = await request('/summary', {}, handler);

    expect(later.handled).toBe(true);
  });

  it('keeps serving a cached report when the version cannot be read', async () => {
    const handler = vi.fn((req, res) => res.json({ total: 1 }));

    await request('/summary', {}, handler);
    versionError = new Error('database reconnecting');
    vi.advanceTimersByTime(2_000);
    const second = await request('/summary', {}, handler);

    expect(second.res.headers['X-Report-Cache']).toBe('HIT');
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('shares one computation between identical concurrent requests', async () => {
    let finish;
    const handler = vi.fn((req, res) => new Promise(resolve => {
      finish = () => { res.json({ total: 7 }); resolve(); };
    }));

    const first = request('/summary', {}, handler);
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    const second = request('/summary', {}, handler);
    // Let the second request get past its version lookup and join the first.
    await new Promise(resolve => setImmediate(resolve));
    finish();
    const [a, b] = await Promise.all([first, second]);

    expect(handler).toHaveBeenCalledTimes(1);
    expect(a.res.body).toEqual({ total: 7 });
    expect(b.res.body).toEqual({ total: 7 });
    expect(b.res.headers['X-Report-Cache']).toBe('COALESCED');
  });

  it('passes through non-GET requests and paths the predicate rejects', async () => {
    const onlySummary = reportCacheMiddleware(req => req.path === '/summary');
    const next = vi.fn();

    await onlySummary({ method: 'POST', path: '/summary', query: {} }, fakeResponse(), next);
    await onlySummary({ method: 'GET', path: '/orders', query: {} }, fakeResponse(), next);

    expect(next).toHaveBeenCalledTimes(2);
    expect(reportCacheSize()).toBe(0);
  });
});

describe('report computation gate', () => {
  function deferred() {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return { promise, resolve };
  }

  it('runs at most REPORT_MAX_CONCURRENCY uncached reports at once and queues the rest', async () => {
    vi.stubEnv('REPORT_MAX_CONCURRENCY', '2');
    versionRows = [{ version: 'gate-1' }];
    const gates = [deferred(), deferred(), deferred(), deferred()];
    let running = 0;
    let peak = 0;
    const calls = gates.map((gate, i) => request(`/gate-${i}`, {}, async (_req, res) => {
      running += 1;
      peak = Math.max(peak, running);
      await gate.promise;
      running -= 1;
      res.json({ i });
    }));

    // Let the first two acquire their slots.
    await vi.waitFor(() => expect(running).toBe(2));
    expect(reportGateStats()).toMatchObject({ active: 2, waiting: 2, limit: 2 });

    gates[0].resolve();
    await vi.waitFor(() => expect(reportGateStats().waiting).toBe(1));
    gates[1].resolve();
    gates[2].resolve();
    gates[3].resolve();
    const results = await Promise.all(calls);

    expect(results.every(r => r.handled)).toBe(true);
    expect(peak).toBe(2);
    expect(reportGateStats()).toMatchObject({ active: 0, waiting: 0 });
    vi.unstubAllEnvs();
  });

  it('skips the computation for a client that disconnected while queued', async () => {
    vi.stubEnv('REPORT_MAX_CONCURRENCY', '1');
    versionRows = [{ version: 'gate-2' }];
    const first = deferred();
    const busy = request('/gate-busy', {}, async (_req, res) => { await first.promise; res.json({}); });
    await vi.waitFor(() => expect(reportGateStats().active).toBe(1));

    const req = fakeRequest('/gate-abandoned', {});
    const res = fakeResponse();
    let handled = false;
    const queued = cacheEverything(req, res, () => { handled = true; });
    await vi.waitFor(() => expect(reportGateStats().waiting).toBe(1));
    for (const handler of res.closeHandlers) handler();

    first.resolve();
    await busy;
    await queued;
    expect(handled).toBe(false);
    expect(reportGateStats()).toMatchObject({ active: 0, waiting: 0 });
    vi.unstubAllEnvs();
  });

  it('never gates cache hits', async () => {
    vi.stubEnv('REPORT_MAX_CONCURRENCY', '1');
    versionRows = [{ version: 'gate-3' }];
    await request('/gate-hit', {}, (_req, res) => res.json({ v: 1 }));
    const blocker = deferred();
    const busy = request('/gate-other', {}, async (_req, res) => { await blocker.promise; res.json({}); });
    await vi.waitFor(() => expect(reportGateStats().active).toBe(1));

    const hit = await request('/gate-hit', {}, () => { throw new Error('should be served from cache'); });
    expect(hit.handled).toBe(false);
    expect(hit.res.headers['X-Report-Cache']).toBe('HIT');

    blocker.resolve();
    await busy;
    vi.unstubAllEnvs();
  });
});

describe('database outage', () => {
  it('does not store a result computed while the data version is unreadable', async () => {
    versionError = new Error('connection terminated');
    const first = await request('/outage-empty', {}, (_req, res) => res.json({ configured: false }));
    expect(first.handled).toBe(true);
    expect(reportCacheSize()).toBe(0);

    // Database back: the real data is computed, not the outage answer.
    versionError = null;
    await advanceVersion('after-outage');
    const second = await request('/outage-empty', {}, (_req, res) => res.json({ configured: true, rows: 3 }));
    expect(second.handled).toBe(true);
    expect(second.res.body).toEqual({ configured: true, rows: 3 });
  });

  it('keeps serving a verified entry while the version cannot be read', async () => {
    versionError = null;
    versionRows = [{ version: 'before-outage' }];
    await request('/outage-good', {}, (_req, res) => res.json({ rows: 7 }));

    versionError = new Error('connection terminated');
    vi.advanceTimersByTime(2_000);
    const during = await request('/outage-good', {}, () => { throw new Error('must not recompute'); });
    expect(during.handled).toBe(false);
    expect(during.res.body).toEqual({ rows: 7 });
    versionError = null;
  });
});
