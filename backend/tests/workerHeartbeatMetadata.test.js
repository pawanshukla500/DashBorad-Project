import { describe, expect, it, vi } from 'vitest';

vi.mock('../db/index.js', () => ({ getPool: () => ({ query: vi.fn() }) }));

import { sanitizeWorkerMetadata } from '../routes/workerJobs.js';

describe('worker heartbeat metadata', () => {
  it('keeps states, counts, cookie names and expiries, and drops anything else', () => {
    const out = sanitizeWorkerMetadata({ sellerHub: {
      profileState: 'authenticated',
      checkedAt: '2026-12-10T08:00:00.000Z',
      cookieCount: 1,
      cookies: [{ name: 'connect.sid', domain: 'seller.flipkart.com', expires: '2026-12-12T07:26:58.000Z', session: false, value: 'SECRET' }],
      backfill: { total: 7, done: 2, pending: 5, running: 0, waitingSignIn: 0, failed: 0, extra: 'x' },
      stray: 'drop me'
    } });
    expect(out.sellerHub.profileState).toBe('authenticated');
    expect(out.sellerHub.cookies[0]).toEqual({ name: 'connect.sid', domain: 'seller.flipkart.com', expires: '2026-12-12T07:26:58.000Z', session: false });
    expect(out.sellerHub.backfill).toEqual({ total: 7, done: 2, pending: 5, running: 0, waitingSignIn: 0, failed: 0 });
    expect(JSON.stringify(out)).not.toContain('SECRET');
    expect(out.sellerHub.stray).toBeUndefined();
  });

  it('caps the cookie list at 60 entries', () => {
    const cookies = Array.from({ length: 100 }, (_, index) => ({ name: `c${index}`, session: true }));
    expect(sanitizeWorkerMetadata({ sellerHub: { cookies } }).sellerHub.cookies).toHaveLength(60);
  });

  it('drops an oversized report and metadata without a report', () => {
    expect(sanitizeWorkerMetadata({ sellerHub: { checkedAt: 'x'.repeat(30000) } })).toEqual({});
    expect(sanitizeWorkerMetadata(undefined)).toEqual({});
    expect(sanitizeWorkerMetadata({ arch: 'x64' })).toEqual({});
  });
});
