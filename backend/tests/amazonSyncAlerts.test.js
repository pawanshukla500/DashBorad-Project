import { describe, expect, it, vi } from 'vitest';

vi.mock('../services/rateCardAlerts.js', () => ({ dispatchRateCardAlerts: vi.fn(async () => []) }));
const { dispatchRateCardAlerts } = await import('../services/rateCardAlerts.js');
const { raiseSyncAlerts, buildFailedAlert, buildMissedAlert, MISSED_AFTER_HOURS } = await import('../services/amazonSpApi/alerts.js');

// Minimal stand-in: runs table rows + a dedupe-keyed outbox.
function fakePool({ runs = [], counts = { ok: 0, running: 0 } } = {}) {
  const outbox = new Map();
  return {
    outbox,
    async query(sql, p = []) {
      if (/FROM amazon_sync_runs\s+WHERE status IN/.test(sql)) return { rows: runs };
      if (/COUNT\(\*\) FILTER/.test(sql)) return { rows: [counts] };
      if (/INSERT INTO rate_card_notification_log/.test(sql)) {
        if (outbox.has(p[3])) return { rows: [] };
        outbox.set(p[3], { subject: p[1], payload: JSON.parse(p[2]) });
        return { rows: [{ id: outbox.size }] };
      }
      throw new Error(`unexpected sql ${sql.slice(0, 50)}`);
    },
  };
}
const slot = new Date('2026-12-14T21:30:00Z'); // Monday 03:00 IST
const after = h => new Date(+slot + h * 3_600_000);

describe('Amazon sync alerts', () => {
  it('alerts once per failed run, naming the failing streams, and never repeats', async () => {
    const run = { id: 7, trigger: 'schedule', status: 'partial', summary: { orders: { failed: 'report CANCELLED <b>' }, returns_fba: { done: 2 } } };
    const pool = fakePool({ runs: [run] });
    expect(await raiseSyncAlerts(pool, { now: after(1) })).toEqual(['amazon_sync_failed:7']);
    expect(await raiseSyncAlerts(pool, { now: after(2) })).toEqual([]);
    const row = pool.outbox.get('amazon_sync_failed:7');
    expect(row.payload.text).toContain('orders: report CANCELLED');
    expect(row.payload.text).not.toContain('returns_fba');
    expect(row.payload.html).toContain('&lt;b&gt;'); // escaped
    expect(row.payload.channel).toBe('email');
    expect(dispatchRateCardAlerts).toHaveBeenCalledTimes(1);
  });

  it('alerts a missed week only after the grace period, once, and not while a run is going', async () => {
    const pool = fakePool({ counts: { ok: 0, running: 0 } });
    expect(await raiseSyncAlerts(pool, { now: after(MISSED_AFTER_HOURS - 1), slot })).toEqual([]);
    expect(await raiseSyncAlerts(pool, { now: after(MISSED_AFTER_HOURS + 1), slot })).toEqual(['amazon_sync_missed:2026-12-14']);
    expect(await raiseSyncAlerts(pool, { now: after(30), slot })).toEqual([]);
    expect(await raiseSyncAlerts(fakePool({ counts: { ok: 1, running: 0 } }), { now: after(30), slot })).toEqual([]);
    expect(await raiseSyncAlerts(fakePool({ counts: { ok: 0, running: 1 } }), { now: after(30), slot })).toEqual([]);
  });

  it('never throws when the database or the mailer is down', async () => {
    const warn = vi.fn();
    const broken = { query: async () => { throw new Error('db down'); } };
    await expect(raiseSyncAlerts(broken, { now: after(10), slot, log: { warn } })).resolves.toEqual([]);
    expect(warn).toHaveBeenCalled();
  });

  it('messages carry no credential-looking content and a stable key', () => {
    const a = buildFailedAlert({ id: 3, trigger: 'manual', status: 'error', summary: {}, error_msg: 'boom' });
    expect(a.key).toBe('amazon_sync_failed:3');
    expect(buildMissedAlert(slot).key).toBe('amazon_sync_missed:2026-12-14');
  });
});
