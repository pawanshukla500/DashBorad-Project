// The Redis copy of the report cache, with an in-memory stand-in for Redis.
// Each load() is a fresh module instance: a second API process or a restart.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let version;
let up;
let store;

const redis = {
  incr: async key => { const next = Number(store.get(key) || 0) + 1; store.set(key, String(next)); return next; },
  mGet: async keys => keys.map(key => store.get(key) ?? null),
  pSetEx: async (key, _ttl, value) => { store.set(key, value); },
};

vi.mock('../db/index.js', () => ({
  getPool: () => ({ query: async () => ({ rows: [{ version }] }) }),
}));
vi.mock('../services/redisClient.js', () => ({
  getRedis: () => (up ? redis : null),
  redisStarted: () => true,
  redisCall: async (command, fallback = null) => (up ? command(redis) : fallback),
  redisConfig: () => ({ namespace: 'test' }),
}));

async function load() {
  vi.resetModules();
  const cache = await import('../services/reportCache.js');
  const middleware = cache.reportCacheMiddleware(() => true);
  // `compute` runs on a miss; the result says where the body came from.
  const get = async (compute = () => 'computed', query = {}) => {
    const res = {
      statusCode: 200,
      headers: {},
      writableEnded: false,
      set(name, value) { this.headers[name] = value; return this; },
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; this.writableEnded = true; return this; },
      on() { return this; },
      once(event, handler) { if (event === 'finish') this.finish = handler; return this; },
    };
    await middleware({ method: 'GET', baseUrl: '/api', path: '/summary', query }, res, async () => {
      res.json({ value: await compute(cache) });
      res.finish?.();
    });
    await new Promise(resolve => setImmediate(resolve));
    return { body: res.body.value, source: res.headers['X-Report-Cache'] };
  };
  return { cache, get };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-25T06:00:00Z'));
  version = '100';
  up = true;
  store = new Map();
});
afterEach(() => vi.useRealTimers());

describe('shared report cache', () => {
  it('serves another process from Redis, then from its own copy', async () => {
    expect(await (await load()).get(() => 'first')).toEqual({ body: 'first', source: 'MISS' });
    const second = await load();
    expect(await second.get()).toEqual({ body: 'first', source: 'SHARED_HIT' });
    expect(await second.get()).toEqual({ body: 'first', source: 'HIT' });
  });

  it('drops the shared copy when the data version or the IST day changes', async () => {
    await (await load()).get(() => 'old');
    version = '101';
    expect((await (await load()).get(() => 'new')).body).toBe('new');
    vi.setSystemTime(new Date('2026-12-25T18:31:00Z')); // 00:01 on the 26th in India
    expect((await (await load()).get(() => 'next day')).body).toBe('next day');
  });

  it('retires shared entries on invalidation, even before the write counters move', async () => {
    const writer = await load();
    await writer.get(() => 'old');
    writer.cache.invalidateReportCache();
    expect((await (await load()).get(() => 'new')).body).toBe('new');
  });

  it('does not share a result computed across another process’s invalidation', async () => {
    const reader = await load();
    await reader.get(async () => {
      await redis.incr('test:report:generation');
      return 'possibly stale';
    });
    expect((await (await load()).get(() => 'fresh')).body).toBe('fresh');
  });

  it('publishes an invalidation made while Redis was down before reading it again', async () => {
    const api = await load();
    await api.get(() => 'old');
    up = false;
    api.cache.invalidateReportCache();
    up = true;
    // Its own local copy is gone and Redis still holds the old entry.
    expect((await api.get(() => 'new')).body).toBe('new');
    expect(store.get('test:report:generation')).toBe('1');
  });

  it('keeps answering from PostgreSQL without Redis', async () => {
    up = false;
    const api = await load();
    expect((await api.get(() => 'db')).source).toBe('MISS');
    expect(store.size).toBe(0);
  });

  it('refreshes the shared copy on the Refresh token', async () => {
    await (await load()).get(() => 'old');
    expect((await (await load()).get(() => 'refreshed', { _refresh: '1' })).source).toBe('REFRESHED');
    expect((await (await load()).get()).body).toBe('refreshed');
  });
});
