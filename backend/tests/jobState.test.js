// Upload job progress in Redis, with an in-memory stand-in for Redis.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JOB_STALE_MS, runTrackedJob, sharedJob } from '../services/jobState.js';
import { redisStatus } from '../services/redisClient.js';

const { store } = vi.hoisted(() => ({ store: new Map() }));

vi.mock('../services/redisClient.js', async importOriginal => ({
  ...await importOriginal(),
  redisConfig: () => ({ namespace: 'test' }),
  redisCall: async command => command({
    set: async (key, value) => { store.set(key, value); },
    get: async key => store.get(key) ?? null,
  }),
}));

beforeEach(() => store.clear());
afterEach(() => vi.useRealTimers());

describe('upload job progress', () => {
  it('can be read by the next process once the job has finished', async () => {
    const job = { status: 'processing', percent: 0 };
    await runTrackedJob('test', 'a', job, async () => Object.assign(job, { status: 'done', percent: 100 }));
    expect(await sharedJob('a')).toEqual({ status: 'done', percent: 100 });
    expect(await sharedJob('unknown')).toBeNull();
  });

  it('reports a job whose process stopped as interrupted, never as running for ever', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    store.set('test:job:b', JSON.stringify({ status: 'processing', heartbeatAt: Date.now() }));
    expect((await sharedJob('b')).status).toBe('processing');
    vi.setSystemTime(Date.now() + JOB_STALE_MS + 1);
    expect(await sharedJob('b')).toMatchObject({ status: 'error', error: expect.stringContaining('upload history') });
  });
});

describe('redisStatus', () => {
  it('says off when Redis is not configured', () => expect(redisStatus({})).toBe('off'));
  it('says unavailable when configured but not connected', () => {
    expect(redisStatus({ REDIS_DATABASE_URL: 'redis://127.0.0.1:1' })).toBe('unavailable');
  });
});
