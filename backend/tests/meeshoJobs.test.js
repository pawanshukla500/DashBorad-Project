// Meesho import jobs, unit level: progress mapping, status vocabulary, job creation / dedupe against a scripted pool.
// The real-database lifecycle (claim, run, retry, recovery) is in meeshoIngestPostgres.test.js.
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  MeeshoJobError, apiStatus, createJob, createProgressWriter, csvCell, getJobProgress, messageFor, percentFor, rejectsCsv, resolveMeeshoAccount,
  toProgress,
} from '../services/meesho/jobs.js';

const JOB_ID = '6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
const sha = buffer => createHash('sha256').update(buffer).digest('hex');

/** A pool whose query() answers by the first handler whose pattern matches the SQL; every call is recorded. */
function scriptedPool(handlers) {
  const calls = [];
  const answer = async (sql, params = []) => {
    calls.push({ sql, params });
    for (const [pattern, reply] of handlers) {
      if (pattern.test(sql)) {
        const value = typeof reply === 'function' ? await reply(sql, params) : reply;
        if (value instanceof Error) throw value;
        return value;
      }
    }
    return { rows: [], rowCount: 0 };
  };
  return {
    calls,
    query: answer,
    connect: async () => ({ query: answer, release: vi.fn() }),
  };
}

const ACCOUNT_OK = [/FROM marketplace_accounts/, { rows: [{ account_id: 'default' }] }];

describe('percentFor (percent comes from real counts, 100 only after commit)', () => {
  it('maps every stage into its range', () => {
    expect(percentFor({ stage: 'parsing' })).toBe(0);
    expect(percentFor({ stage: 'validating' })).toBe(10);
    expect(percentFor({ stage: 'importing', done: 0, total: 1000 })).toBe(10);
    expect(percentFor({ stage: 'importing', done: 500, total: 1000 })).toBe(47);
    expect(percentFor({ stage: 'importing', done: 1000, total: 1000 })).toBe(84);
    expect(percentFor({ stage: 'importing', done: 0, total: 0 })).toBe(10);
    expect(percentFor({ stage: 'linking' })).toBe(85);
    expect(percentFor({ stage: 'refreshing' })).toBe(92);
    expect(percentFor({ stage: 'committing' })).toBe(98);
  });

  it('is monotonic through a whole import and never reaches 100', () => {
    const events = [
      { stage: 'parsing' }, { stage: 'validating' },
      ...[0, 250, 500, 750, 1000].map(done => ({ stage: 'importing', done, total: 1000 })),
      { stage: 'linking' }, { stage: 'refreshing' }, { stage: 'committing' },
    ];
    const percents = events.map(percentFor);
    expect([...percents].sort((a, b) => a - b)).toEqual(percents);
    expect(Math.max(...percents)).toBeLessThan(100);
  });

  it('describes the importing stage with the sheet and the row counts', () => {
    expect(messageFor({ stage: 'importing', sheet: 'Order Payments', done: 1200, total: 30647 })).toBe('Saving Order Payments: 1,200 of 30,647 rows');
    expect(messageFor({ stage: 'done' })).toBeNull();
  });
});

describe('status vocabulary (what the poller sees vs the stored status)', () => {
  it.each([
    ['queued', 'processing'], ['processing', 'processing'], ['done', 'done'], ['partial', 'done'], ['failed', 'error'], ['interrupted', 'error'],
  ])('%s is reported as %s', (db, api) => {
    expect(apiStatus(db)).toBe(api);
    expect(toProgress({ job_id: JOB_ID, seller_account: 'default', dataset: 'orders', status: db, percent: 0 })).toMatchObject({ status: api, jobStatus: db });
  });

  const row = over => ({
    job_id: JOB_ID, seller_account: 'default', dataset: 'payment', file_name: 'Payment.xlsx', file_size: '6328269', status: 'processing', stage: 'importing',
    sheet: 'Order Payments', rows_done: '1200', rows_total: '3000', percent: 33, message: 'Saving', has_file: true, attempts: 1,
    sheets: { 'Order Payments': { status: 'importing', done: 1200, total: 3000 } }, created_at: '2026-12-20T10:00:00Z', ...over,
  });

  it('carries the progress contract with numbers (BIGINT columns arrive as text)', () => {
    expect(toProgress(row())).toMatchObject({
      jobId: JOB_ID, marketplace: 'meesho', sellerAccount: 'default', dataset: 'payment', status: 'processing', jobStatus: 'processing',
      stage: 'importing', sheet: 'Order Payments', percent: 33, sheetDone: 1200, sheetTotal: 3000, totalDataRows: 3000, msg: 'Saving',
      fileName: 'Payment.xlsx', fileSize: 6328269,
    });
  });

  it('marks a finished job done with its outcome, and a failed one as an error with retryable', () => {
    expect(toProgress(row({ status: 'done', percent: 100 }))).toMatchObject({ status: 'done', outcome: 'success' });
    expect(toProgress(row({ status: 'partial', percent: 100 }))).toMatchObject({ status: 'done', outcome: 'partial' });
    expect(toProgress(row({ status: 'done' }))).not.toHaveProperty('error');

    const failed = toProgress(row({ status: 'failed', message: 'Sheet missing', result: { retryable: false } }));
    expect(failed).toMatchObject({ status: 'error', jobStatus: 'failed', error: 'Sheet missing', retryable: false, needsReview: false });
    expect(toProgress(row({ status: 'failed', result: { retryable: true } })).retryable).toBe(true);
    expect(toProgress(row({ status: 'failed', has_file: false, result: { retryable: true } })).retryable).toBe(false); // the file is gone
    expect(toProgress(row({ status: 'failed', result: { needsReview: true, retryable: false } }))).toMatchObject({ retryable: true, needsReview: true });
    expect(toProgress(row({ status: 'interrupted', message: 'Restarted' }))).toMatchObject({ status: 'error', jobStatus: 'interrupted', retryable: true, error: 'Restarted' });
  });
});

describe('progress writer', () => {
  it('writes at most every 500 ms inside a stage, always on a stage change, one at a time', async () => {
    let clock = 1000;
    const pool = scriptedPool([]);
    const writer = createProgressWriter(pool, JOB_ID, { now: () => clock });
    writer.push({ stage: 'importing', done: 1, total: 100 });
    clock += 100;
    writer.push({ stage: 'importing', done: 2, total: 100 }); // throttled
    clock += 100;
    writer.push({ stage: 'importing', done: 3, total: 100 }); // throttled
    clock += 100;
    writer.push({ stage: 'linking' }); // stage change: written at once
    clock += 600;
    writer.push({ stage: 'linking' }); // 500 ms passed: written
    await writer.idle();
    expect(pool.calls).toHaveLength(3);
    expect(pool.calls.map(c => c.params[1])).toEqual(['importing', 'linking', 'linking']);
    expect(pool.calls[0].params[3]).toBe(10); // percent of 1/100 staged
    expect(pool.calls[1].params[3]).toBe(85);
  });

  it('only updates a job that is still processing, and survives a failing write', async () => {
    const pool = scriptedPool([[/UPDATE meesho_import_jobs/, () => new Error('connection reset')]]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const writer = createProgressWriter(pool, JOB_ID, { now: () => 5000 });
      writer.push({ stage: 'parsing' });
      await expect(writer.idle()).resolves.toBeUndefined();
      expect(pool.calls[0].sql).toMatch(/WHERE job_id = \$1 AND status = 'processing'/);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('createJob', () => {
  const buffer = Buffer.from('PK synthetic workbook bytes');

  it('rejects an unknown dataset, an empty file and an unknown account before writing anything', async () => {
    const pool = scriptedPool([[/FROM marketplace_accounts/, { rows: [] }]]);
    await expect(createJob(pool, { account: 'default', dataset: 'ads', buffer })).rejects.toThrow(/Unknown Meesho dataset/);
    await expect(createJob(pool, { account: 'default', dataset: 'orders', buffer: Buffer.alloc(0) })).rejects.toThrow(/empty/);
    const error = await createJob(pool, { account: 'nobody', dataset: 'orders', buffer }).catch(e => e);
    expect(error).toBeInstanceOf(MeeshoJobError);
    expect(error.status).toBe(400);
    expect(error.message).toMatch(/"nobody" is not set up/);
    expect(pool.calls.some(c => /INSERT/.test(c.sql))).toBe(false);
  });

  it('validates the account against active Meesho accounts and returns the stored spelling', async () => {
    const pool = scriptedPool([[/FROM marketplace_accounts/, { rows: [{ account_id: 'Brand_A' }] }]]);
    await expect(resolveMeeshoAccount(pool, ' brand_a ')).resolves.toBe('Brand_A');
    expect(pool.calls[0].sql).toMatch(/marketplace = 'meesho'[\s\S]*is_active = TRUE/);
    expect(pool.calls[0].params).toEqual(['brand_a']);
    await expect(resolveMeeshoAccount(pool, 'x'.repeat(65))).rejects.toThrow(/too long/);
    await expect(resolveMeeshoAccount(scriptedPool([[/FROM marketplace_accounts/, { rows: [{ account_id: 'default' }] }]]), '')).resolves.toBe('default');
  });

  it('stores the job and its file in one statement, hashing the bytes', async () => {
    const pool = scriptedPool([ACCOUNT_OK, [/INSERT INTO meesho_import_jobs/, { rows: [{ job_id: JOB_ID, status: 'queued' }] }]]);
    const job = await createJob(pool, { account: 'default', dataset: 'orders', fileName: 'Orders.xlsx', buffer, uploadedBy: 'ops@example.test' });
    expect(job).toEqual({ jobId: JOB_ID, reused: false, status: 'queued' });
    const insert = pool.calls.find(c => /INSERT INTO meesho_import_jobs/.test(c.sql));
    expect(insert.sql).toMatch(/INSERT INTO meesho_import_files/);
    expect(insert.params.slice(0, 5)).toEqual(['default', 'orders', 'Orders.xlsx', buffer.length, sha(buffer)]);
    expect(insert.params[7]).toBe('{"acceptPartial":false}');
    expect(insert.params[8]).toBe(buffer);
  });

  it('returns the active job for the same file instead of creating another', async () => {
    const pool = scriptedPool([
      ACCOUNT_OK,
      [/FROM meesho_import_jobs/, { rows: [{ job_id: JOB_ID, status: 'processing', created_at: new Date(), heartbeat_at: new Date() }] }],
    ]);
    const job = await createJob(pool, { account: 'default', dataset: 'payment', buffer });
    expect(job).toEqual({ jobId: JOB_ID, reused: true, status: 'processing' });
    expect(pool.calls.find(c => /FROM meesho_import_jobs/.test(c.sql)).params).toEqual(['default', 'payment', sha(buffer), ['queued', 'processing']]);
    expect(pool.calls.some(c => /INSERT/.test(c.sql))).toBe(false);
  });

  it('survives the race of two identical uploads: the unique index refuses the second, which gets the winner', async () => {
    let lookups = 0;
    const pool = scriptedPool([
      ACCOUNT_OK,
      [/INSERT INTO meesho_import_jobs/, () => Object.assign(new Error('duplicate key value violates unique constraint "ux_meesho_import_jobs_active"'), { code: '23505' })],
      [/FROM meesho_import_jobs/, () => ({ rows: ++lookups === 1 ? [] : [{ job_id: JOB_ID, status: 'queued', created_at: new Date() }] })],
    ]);
    await expect(createJob(pool, { account: 'default', dataset: 'returns', buffer })).resolves.toEqual({ jobId: JOB_ID, reused: true, status: 'queued' });
  });

  it('does not hide other database errors', async () => {
    const pool = scriptedPool([ACCOUNT_OK, [/INSERT INTO meesho_import_jobs/, () => Object.assign(new Error('disk full'), { code: '53100' })]]);
    await expect(createJob(pool, { account: 'default', dataset: 'orders', buffer })).rejects.toThrow('disk full');
  });

  it('treats a processing job with a dead heartbeat as interrupted and creates a fresh one', async () => {
    const old = new Date(Date.now() - 10 * 60_000);
    const pool = scriptedPool([
      ACCOUNT_OK,
      [/FROM meesho_import_jobs/, { rows: [{ job_id: '11111111-2222-4333-8444-555555555555', status: 'processing', created_at: old, heartbeat_at: old }] }],
      [/INSERT INTO meesho_import_jobs/, { rows: [{ job_id: JOB_ID, status: 'queued' }] }],
    ]);
    const job = await createJob(pool, { account: 'default', dataset: 'orders', buffer });
    expect(job).toMatchObject({ jobId: JOB_ID, reused: false });
    const interrupt = pool.calls.find(c => /SET status = 'interrupted'/.test(c.sql));
    expect(interrupt.params[0]).toEqual(['11111111-2222-4333-8444-555555555555']);
  });
});

describe('job lookups', () => {
  it('answers null for an id that is not a uuid, an unknown job, or another account\'s job', async () => {
    const pool = scriptedPool([[/FROM meesho_import_jobs/, { rows: [{ job_id: JOB_ID, seller_account: 'brand_a', dataset: 'orders', status: 'done', percent: 100 }] }]]);
    await expect(getJobProgress(pool, 'not-a-uuid')).resolves.toBeNull();
    expect(pool.calls).toHaveLength(0); // never reaches the database
    await expect(getJobProgress(pool, JOB_ID, { account: 'other' })).resolves.toBeNull();
    await expect(getJobProgress(pool, JOB_ID, { account: 'BRAND_A' })).resolves.toMatchObject({ jobId: JOB_ID, status: 'done' });
    await expect(getJobProgress(scriptedPool([]), JOB_ID)).resolves.toBeNull();
  });
});

describe('rejected rows download', () => {
  it('neutralizes spreadsheet formulas and quotes separators', () => {
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('+1')).toBe("'+1");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell(null)).toBe('');
    expect(csvCell(42)).toBe('42');
  });

  it('streams a header then the rows with the reason in words and the source row as JSON text', async () => {
    const pool = scriptedPool([
      [/FROM meesho_import_jobs/, { rows: [{ job_id: JOB_ID, seller_account: 'default', dataset: 'payment', status: 'failed', percent: 0 }] }],
      [/FROM meesho_import_rejects/, (sql, [, after]) => ({
        rows: after === 0
          ? [{ id: 7, sheet: 'Order Payments', row_no: 12, kind: 'rejected', reason: 'invalid_money:sale_amount', raw: ['316000000000000001_1', '=2+2'] }]
          : [],
      })],
    ]);
    const csv = await rejectsCsv(pool, JOB_ID);
    expect(csv.fileName).toBe('meesho-payment-rejected-rows-6f1c2d3e.csv');
    const text = [];
    for await (const chunk of csv.chunks()) text.push(chunk);
    expect(text[0]).toBe('sheet,row,kind,reason,message,raw\n');
    expect(text[1]).toBe('Order Payments,12,rejected,invalid_money:sale_amount,Sale amount is not a readable number,"[""316000000000000001_1"",""=2+2""]"\n');
    await expect(rejectsCsv(scriptedPool([]), JOB_ID)).resolves.toBeNull();
  });
});
