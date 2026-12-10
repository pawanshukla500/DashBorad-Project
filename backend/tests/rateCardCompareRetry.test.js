import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ connect: vi.fn(), plan: vi.fn() }));

vi.mock('../db/index.js', () => ({ getPool: () => ({ connect: state.connect }) }));
vi.mock('../services/rateCardObservationPlan.js', () => ({ planRateCardChanges: state.plan }));

import { compareScrapedRatesWithActive } from '../services/rateCardCanonicalEngine.js';

const broken = message => Object.assign(new Error(message), { name: 'DatabaseUnavailableError' });

beforeEach(() => {
  state.connect.mockReset();
  state.plan.mockReset();
  state.connect.mockImplementation(async () => ({ release: vi.fn() }));
});

describe('read-only comparison survives a broken connection', () => {
  it('replays the comparison on a new connection after a transient break, and discards the broken one', async () => {
    const releases = [];
    state.connect.mockImplementation(async () => ({ release: vi.fn(arg => releases.push(arg || null)) }));
    state.plan
      .mockRejectedValueOnce(broken('Connection terminated unexpectedly'))
      .mockResolvedValueOnce({ hasChanges: false, diffs: [], fingerprint: 'f' });
    const plan = await compareScrapedRatesWithActive([], { marketplace: 'flipkart', effectiveDate: '2026-12-04' });
    expect(plan.fingerprint).toBe('f');
    expect(state.connect).toHaveBeenCalledTimes(2);
    expect(releases[0]).toBeInstanceOf(Error);
    expect(releases[1]).toBeNull();
  });

  it('does not replay an error that is not a broken connection', async () => {
    state.plan.mockRejectedValue(new Error('Invalid price scope.'));
    await expect(compareScrapedRatesWithActive([], { marketplace: 'flipkart' })).rejects.toThrow('Invalid price scope.');
    expect(state.connect).toHaveBeenCalledTimes(1);
  });

  it('gives up after its retries and reports the broken connection', async () => {
    state.plan.mockRejectedValue(broken('connection terminated unexpectedly'));
    await expect(compareScrapedRatesWithActive([], { marketplace: 'flipkart' })).rejects.toMatchObject({ name: 'DatabaseUnavailableError' });
    expect(state.connect).toHaveBeenCalledTimes(3);
  });

  it('uses the caller\'s client without retrying or releasing it', async () => {
    const dbClient = { release: vi.fn() };
    state.plan.mockRejectedValueOnce(broken('read ECONNRESET'));
    await expect(compareScrapedRatesWithActive([], { marketplace: 'flipkart', dbClient })).rejects.toMatchObject({ name: 'DatabaseUnavailableError' });
    expect(state.connect).not.toHaveBeenCalled();
    expect(dbClient.release).not.toHaveBeenCalled();
  });
});
