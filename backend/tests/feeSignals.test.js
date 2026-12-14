import { beforeEach, describe, expect, it, vi } from 'vitest';

const alertMock = vi.hoisted(() => vi.fn());
vi.mock('../services/rateCardAlerts.js', () => ({ sendAdminRateCardAlert: alertMock }));

const { acknowledgeFeeSignal, alertPendingFeeSignals, listFeeSignals, recordFeeSignals } = await import('../services/feeSignals.js');

// An in-memory marketplace_fee_signals / worker_jobs pair that answers the queries the service sends.
function mockPool() {
  const signals = [];
  const jobs = new Map();
  const query = vi.fn(async (sql, params = []) => {
    const text = String(sql);
    if (text.includes('INSERT INTO marketplace_fee_signals')) {
      const rows = [];
      for (let i = 3; i < params.length; i += 3) {
        const existing = signals.find(s => s.marketplace === params[0] && s.seller_account === params[1] && s.source === params[2]
          && s.location === params[i] && s.label === params[i + 1]);
        if (existing) { existing.occurrences += 1; rows.push({ ...existing, inserted: false }); continue; }
        const row = { id: signals.length + 1, marketplace: params[0], seller_account: params[1], source: params[2], location: params[i],
          label: params[i + 1], sample: JSON.parse(params[i + 2]), occurrences: 1, status: 'open', alerted_at: null, worker_job_id: null };
        signals.push(row);
        rows.push({ ...row, inserted: true });
      }
      return { rows };
    }
    if (text.includes('FROM marketplace_fee_signals WHERE alerted_at IS NULL')) {
      const [mp, account, source] = params;
      return { rows: signals.filter(s => s.alerted_at == null && s.status === 'open'
        && (mp === undefined || s.marketplace === mp) && (account === undefined || s.seller_account === account)
        && (source === undefined || s.source === source)) };
    }
    if (text.includes('INSERT INTO worker_jobs')) {
      if (jobs.has(params[0])) return { rows: [] };
      jobs.set(params[0], 900 + jobs.size);
      return { rows: [{ id: jobs.get(params[0]) }] };
    }
    if (text.includes('SELECT id FROM worker_jobs')) return { rows: [{ id: jobs.get(params[0]) }] };
    if (text.includes('SET worker_job_id')) { for (const s of signals) if (params[1].includes(s.id)) s.worker_job_id = params[0]; return { rows: [] }; }
    if (text.includes('SET alerted_at')) { for (const s of signals) if (params[0].includes(s.id)) s.alerted_at = 'now'; return { rows: [] }; }
    throw new Error(`unexpected query: ${text}`);
  });
  return { query, signals, jobs };
}

const sample = [
  { location: 'Orders', label: 'Marketplace Fee Adjustment', sample: { sheet: 'Orders', header: 'Marketplace Fee Adjustment (Rs.)', nonZeroRows: 3, total: -42 } },
  { location: 'workbook', label: 'Penalties', sample: { sheet: 'Penalties', header: null } },
];

beforeEach(() => { alertMock.mockReset(); alertMock.mockResolvedValue({}); });

describe('recordFeeSignals', () => {
  it('a first sighting alerts the admin once and queues one scrape job keyed by marketplace and account', async () => {
    const pool = mockPool();
    const result = await recordFeeSignals(pool, { marketplace: 'Flipkart', source: 'settlement_upload', signals: [...sample, sample[0]] });
    expect(result).toMatchObject({ ok: true, jobId: 900, alerted: 2, open: ['Marketplace Fee Adjustment', 'Penalties'] });
    expect(result.created.map(s => s.label)).toEqual(['Marketplace Fee Adjustment', 'Penalties']);
    const jobInsert = pool.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO worker_jobs'));
    expect(jobInsert[1][0]).toMatch(/^newfee:flipkart:default:[0-9a-f]{16}$/);
    expect(JSON.parse(jobInsert[1][3])).toEqual({ reason: 'new_fee_signal', fees: ['Marketplace Fee Adjustment', 'Penalties'] });
    expect(pool.signals.map(s => [s.worker_job_id, s.alerted_at])).toEqual([[900, 'now'], [900, 'now']]);
    expect(alertMock).toHaveBeenCalledTimes(1);
    const alert = alertMock.mock.calls[0][1];
    expect(alert).toMatchObject({ marketplace: 'flipkart', sellerAccount: 'default', validationStatus: 'anomalies_detected', requiresApproval: true });
    expect(alert.anomalies[0]).toMatchObject({ type: 'new_fee_type', severity: 'high' });
    expect(alert.anomalies[0].reason).toContain('settlement upload');
    expect(alert.anomalies[0].reason).toContain('Marketplace Fee Adjustment');
    expect(alert.anomalies[0].reason).toContain('scrape job 900');
    expect(alert.changes).toEqual([
      expect.objectContaining({ type: 'new_fee', category: 'Orders', slab: 'Marketplace Fee Adjustment', changeType: 'ADDED' }),
      expect.objectContaining({ type: 'new_fee', category: 'workbook', slab: 'Penalties', changeType: 'ADDED' }),
    ]);
  });

  it('a repeat sighting only counts: no alert, no job', async () => {
    const pool = mockPool();
    await recordFeeSignals(pool, { marketplace: 'flipkart', source: 'settlement_upload', signals: sample });
    alertMock.mockClear();
    const again = await recordFeeSignals(pool, { marketplace: 'flipkart', source: 'settlement_upload', signals: sample });
    expect(again).toMatchObject({ ok: true, created: [], jobId: null, alerted: 0 });
    expect(alertMock).not.toHaveBeenCalled();
    expect(pool.jobs.size).toBe(1);
    expect(pool.signals.map(r => r.occurrences)).toEqual([2, 2]);
  });

  it('a failed alert is not lost: the signal stays unalerted and the next sweep alerts it with the same job', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const pool = mockPool();
    alertMock.mockRejectedValueOnce(new Error('outbox down'));
    const first = await recordFeeSignals(pool, { marketplace: 'flipkart', source: 'seller_hub', signals: [sample[0]] });
    expect(first).toMatchObject({ ok: true, alerted: 0 });
    expect(pool.signals[0]).toMatchObject({ alerted_at: null, worker_job_id: 900 });

    const swept = await alertPendingFeeSignals(pool);
    expect(swept).toEqual({ alerted: 1, jobIds: [900] });
    expect(pool.signals[0].alerted_at).toBe('now');
    expect(pool.jobs.size).toBe(1); // the job queued the first time is reused, not duplicated
    expect(await alertPendingFeeSignals(pool)).toEqual({ alerted: 0, jobIds: [] });
    warn.mockRestore();
  });

  it('the same new fee on another seller account gets its own scrape job', async () => {
    const pool = mockPool();
    await recordFeeSignals(pool, { marketplace: 'flipkart', source: 'seller_hub', signals: [sample[0]] });
    const other = await recordFeeSignals(pool, { marketplace: 'flipkart', sellerAccount: 'second', source: 'seller_hub', signals: [sample[0]] });
    expect(other.jobId).toBe(901);
    expect([...pool.jobs.keys()]).toEqual([expect.stringMatching(/^newfee:flipkart:default:/), expect.stringMatching(/^newfee:flipkart:second:/)]);
  });

  it('an acknowledged fee is reported as no longer open', async () => {
    const pool = mockPool();
    await recordFeeSignals(pool, { marketplace: 'flipkart', source: 'seller_hub', signals: sample });
    pool.signals[0].status = 'acknowledged';
    const again = await recordFeeSignals(pool, { marketplace: 'flipkart', source: 'seller_hub', signals: sample });
    expect(again.open).toEqual(['Penalties']);
  });

  it('queues no scrape job for a marketplace without a scraper, but still alerts', async () => {
    const pool = mockPool();
    const result = await recordFeeSignals(pool, { marketplace: 'myntra', source: 'settlement_upload', signals: [sample[1]] });
    expect(result.jobId).toBeNull();
    expect(pool.query.mock.calls.some(([sql]) => sql.includes('worker_jobs'))).toBe(false);
    expect(alertMock).toHaveBeenCalledTimes(1);
  });

  it('never throws: a database or scope failure is logged and the caller carries on', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const broken = { query: vi.fn().mockRejectedValue(new Error('relation "marketplace_fee_signals" does not exist')) };
    await expect(recordFeeSignals(broken, { marketplace: 'flipkart', source: 'seller_hub', signals: sample })).resolves.toMatchObject({ ok: false, created: [] });
    await expect(recordFeeSignals(mockPool(), { marketplace: 'flipkart', source: 'bogus', signals: sample })).resolves.toMatchObject({ ok: false });
    await expect(alertPendingFeeSignals(broken)).resolves.toEqual({ alerted: 0, jobIds: [] });

    const pool = mockPool();
    const original = pool.query.getMockImplementation();
    pool.query.mockImplementation(async (sql, params) => {
      if (String(sql).includes('worker_jobs')) throw new Error('worker_jobs missing');
      return original(sql, params);
    });
    const result = await recordFeeSignals(pool, { marketplace: 'flipkart', source: 'seller_hub', signals: [sample[0]] });
    expect(result).toMatchObject({ ok: true, jobId: null, alerted: 1 }); // no job, but the admin still hears about it
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('ignores signals without a label and returns without touching the database', async () => {
    const pool = mockPool();
    expect(await recordFeeSignals(pool, { marketplace: 'flipkart', source: 'seller_hub', signals: [{ location: 'settlement', label: '  ' }] }))
      .toMatchObject({ created: [], jobId: null });
    expect(pool.query).not.toHaveBeenCalled();
  });
});

describe('listFeeSignals / acknowledgeFeeSignal', () => {
  it('filters by a known status only and caps the limit', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    await listFeeSignals({ query }, { status: 'open', limit: '9999' });
    expect(query.mock.calls[0][1]).toEqual([500, 'open']);
    await listFeeSignals({ query }, { status: "open' OR 1=1" });
    expect(query.mock.calls[1][0]).not.toContain('WHERE');
    expect(query.mock.calls[1][1]).toEqual([100]);
  });

  it('returns the acknowledged row, or null for an unknown id', async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [{ id: 4, status: 'acknowledged' }] }).mockResolvedValueOnce({ rows: [] });
    expect(await acknowledgeFeeSignal({ query }, '4', 'admin@test')).toMatchObject({ status: 'acknowledged' });
    expect(query.mock.calls[0][1]).toEqual(['4', 'admin@test']);
    expect(await acknowledgeFeeSignal({ query }, '5', 'admin@test')).toBeNull();
  });
});
