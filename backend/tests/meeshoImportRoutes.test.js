// Meesho import routes: upload validation, 202 job response, role gates, error shape. Jobs and the database are mocked.
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createJob: vi.fn(),
  startMeeshoJob: vi.fn(),
  getJobProgress: vi.fn(),
  listJobs: vi.fn(),
  retryJob: vi.fn(),
  rejectsCsv: vi.fn(),
}));

vi.mock('../db/index.js', async importOriginal => ({
  ...(await importOriginal()),
  isDbConfigured: async () => true,
  getPool: () => ({ marker: 'pool' }),
}));
vi.mock('../services/meesho/jobs.js', async importOriginal => ({
  ...(await importOriginal()),
  createJob: (...a) => mocks.createJob(...a),
  startMeeshoJob: (...a) => mocks.startMeeshoJob(...a),
  getJobProgress: (...a) => mocks.getJobProgress(...a),
  listJobs: (...a) => mocks.listJobs(...a),
  retryJob: (...a) => mocks.retryJob(...a),
  rejectsCsv: (...a) => mocks.rejectsCsv(...a),
}));

const { default: importRouter, contentProblem } = await import('../routes/meeshoImport.js');
const { default: aliasRouter } = await import('../routes/meeshoUpload.js');
const { MeeshoJobError } = await import('../services/meesho/jobs.js');
const { publicApiError } = await import('../utils/apiError.js');
const { mountApiRoutes } = await import('../routes/index.js');

const JOB_ID = '6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
const XLSX_BYTES = Buffer.concat([Buffer.from('PK\u0003\u0004'), Buffer.from('synthetic workbook body')]);

let server;
let base;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { email: 'ops@example.test', role: req.get('x-role') ?? 'operator' }; next(); });
  app.use('/meesho', importRouter);
  app.use('/legacy', aliasRouter);
  app.use((error, _req, res, _next) => { const { status, body } = publicApiError(error); res.status(status).json(body); });
  server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise(resolve => server.close(resolve)));
beforeEach(() => {
  vi.clearAllMocks();
  mocks.createJob.mockResolvedValue({ jobId: JOB_ID, reused: false, status: 'queued' });
});

const upload = (path, { name = 'Orders.xlsx', bytes = XLSX_BYTES, fields = {}, role } = {}) => {
  const form = new FormData();
  if (bytes) form.append('file', new Blob([bytes]), name);
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  return fetch(`${base}${path}`, { method: 'POST', body: form, headers: role ? { 'x-role': role } : {} });
};

describe('POST /meesho/{orders,returns,payment}', () => {
  it.each(['orders', 'returns', 'payment'])('accepts a workbook for %s and answers 202 with the job', async dataset => {
    const res = await upload(`/meesho/${dataset}`, { fields: { seller_account: 'brand_a' } });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, marketplace: 'meesho', dataset, jobId: JOB_ID, status: 'processing', jobStatus: 'queued', reused: false });
    const [, args] = mocks.createJob.mock.calls[0];
    expect(args).toMatchObject({ account: 'brand_a', dataset, fileName: 'Orders.xlsx', uploadedBy: 'ops@example.test', options: { acceptPartial: false } });
    expect(args.buffer.equals(XLSX_BYTES)).toBe(true);
    expect(mocks.startMeeshoJob).toHaveBeenCalledWith({ marker: 'pool' }, JOB_ID);
  });

  it('does not start a second run for an identical file that is already queued or running', async () => {
    mocks.createJob.mockResolvedValue({ jobId: JOB_ID, reused: true, status: 'processing' });
    const res = await upload('/meesho/payment', { name: 'Payment.xlsx' });
    expect(await res.json()).toMatchObject({ jobId: JOB_ID, status: 'processing', jobStatus: 'processing', reused: true });
    expect(mocks.startMeeshoJob).not.toHaveBeenCalled();
  });

  it('passes accept_partial, and leaves a missing account for createJob to default', async () => {
    await upload('/meesho/payment', { name: 'Payment.xlsx', fields: { accept_partial: 'true' } });
    expect(mocks.createJob.mock.calls[0][1]).toMatchObject({ account: undefined, options: { acceptPartial: true } });
  });

  it('refuses a file whose content does not match its name or dataset, before creating a job', async () => {
    const cases = [
      ['/meesho/orders', { bytes: null }, /No file provided/],
      ['/meesho/orders', { name: 'Orders.xlsx', bytes: Buffer.from('plain text pretending to be xlsx') }, /not a real \.xlsx/],
      ['/meesho/orders', { name: 'Orders.xls', bytes: XLSX_BYTES }, /\.xls files are not supported/],
      ['/meesho/payment', { name: 'Payment.csv', bytes: Buffer.from('a,b\n1,2\n') }, /must be the \.xlsx workbook/],
      ['/meesho/returns', { name: 'Returns.csv', bytes: XLSX_BYTES }, /zipped workbook/],
      ['/meesho/returns', { name: 'Returns.csv', bytes: Buffer.from([0x61, 0x2c, 0x00, 0x62]) }, /not a text file/],
      ['/meesho/orders', { name: 'Orders.exe', bytes: Buffer.from('MZ') }, /Unsupported file type/],
    ];
    for (const [path, opts, message] of cases) {
      const res = await upload(path, opts);
      expect(res.status, `${path} ${opts.name}`).toBe(400);
      expect((await res.json()).error).toMatch(message);
    }
    expect(mocks.createJob).not.toHaveBeenCalled();
  });

  it('takes csv and tsv text for orders and returns', async () => {
    expect((await upload('/meesho/orders', { name: 'Orders.csv', bytes: Buffer.from('Reason for Credit Entry,Sub Order No\nDELIVERED,1_1\n') })).status).toBe(202);
    expect((await upload('/meesho/returns', { name: 'Returns.tsv', bytes: Buffer.from('S No\tSuborder Number\n1\t1_1\n') })).status).toBe(202);
  });

  it('needs operator or admin to upload', async () => {
    for (const role of ['analyst', 'viewer']) expect((await upload('/meesho/orders', { role })).status, role).toBe(403);
    expect((await upload('/meesho/orders', { role: 'admin' })).status).toBe(202);
    expect(mocks.createJob).toHaveBeenCalledTimes(1);
  });

  it('answers a bad request with the reason and an unexpected failure with a generic message', async () => {
    mocks.createJob.mockRejectedValueOnce(new MeeshoJobError('The Meesho account "x" is not set up or is not active. Choose an active Meesho account.'));
    const bad = await upload('/meesho/orders');
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatch(/not set up/);

    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mocks.createJob.mockRejectedValueOnce(Object.assign(new Error('relation "meesho_import_jobs" does not exist at character 14'), { code: '42P01' }));
      const res = await upload('/meesho/orders');
      expect(res.status).toBe(500);
      const text = await res.text();
      expect(text).not.toMatch(/meesho_import_jobs|character 14/);
      expect(JSON.parse(text)).toHaveProperty('error');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('deprecated alias POST /legacy (was /api/upload/meesho-settlement)', () => {
  it('creates the payment job and says it is deprecated', async () => {
    const res = await upload('/legacy/', { name: 'Payment.xlsx' });
    expect(res.status).toBe(202);
    expect(res.headers.get('deprecation')).toBe('true');
    expect(await res.json()).toMatchObject({ dataset: 'payment', jobId: JOB_ID, status: 'processing' });
    expect(mocks.createJob.mock.calls[0][1].dataset).toBe('payment');
  });
});

describe('job reads', () => {
  it('returns the progress of a job for analysts, 404 for an unknown one, and passes the account for the ownership check', async () => {
    mocks.getJobProgress.mockResolvedValueOnce({ jobId: JOB_ID, status: 'done' });
    const res = await fetch(`${base}/meesho/jobs/${JOB_ID}?account=brand_a`, { headers: { 'x-role': 'analyst' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ jobId: JOB_ID, status: 'done' });
    expect(mocks.getJobProgress).toHaveBeenCalledWith({ marker: 'pool' }, JOB_ID, { account: 'brand_a' });

    mocks.getJobProgress.mockResolvedValueOnce(null);
    const missing = await fetch(`${base}/meesho/jobs/${JOB_ID}`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'Import job not found.' });
    expect((await fetch(`${base}/meesho/jobs/${JOB_ID}`, { headers: { 'x-role': 'viewer' } })).status).toBe(403);
  });

  it('lists jobs with the dataset, account and active filters and refuses an unknown dataset', async () => {
    mocks.listJobs.mockResolvedValueOnce([{ jobId: JOB_ID }]);
    const res = await fetch(`${base}/meesho/jobs?dataset=payment&account=default&active=1&limit=3`);
    expect(await res.json()).toEqual({ jobs: [{ jobId: JOB_ID }] });
    expect(mocks.listJobs).toHaveBeenCalledWith({ marker: 'pool' }, { account: 'default', dataset: 'payment', activeOnly: true, limit: '3' });
    expect((await fetch(`${base}/meesho/jobs?dataset=ads`)).status).toBe(400);
  });

  it('retries a job (operator+), passing accept_partial, and reports why a job cannot be retried', async () => {
    mocks.getJobProgress.mockResolvedValue({ jobId: JOB_ID });
    mocks.retryJob.mockResolvedValueOnce({ jobId: JOB_ID, status: 'queued' });
    const res = await fetch(`${base}/meesho/jobs/${JOB_ID}/retry`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ accept_partial: true }) });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, jobId: JOB_ID, status: 'processing', jobStatus: 'queued' });
    expect(mocks.retryJob).toHaveBeenCalledWith({ marker: 'pool' }, JOB_ID, { acceptPartial: true });

    mocks.retryJob.mockRejectedValueOnce(new MeeshoJobError('Only a failed or interrupted import can be retried.', 409));
    const conflict = await fetch(`${base}/meesho/jobs/${JOB_ID}/retry`, { method: 'POST' });
    expect(conflict.status).toBe(409);
    expect((await fetch(`${base}/meesho/jobs/${JOB_ID}/retry`, { method: 'POST', headers: { 'x-role': 'analyst' } })).status).toBe(403);
  });

  it('downloads the rejected rows as CSV', async () => {
    mocks.rejectsCsv.mockResolvedValueOnce({
      fileName: 'meesho-payment-rejected-rows-6f1c2d3e.csv',
      async* chunks() { yield 'sheet,row\n'; yield 'Order Payments,5\n'; },
    });
    const res = await fetch(`${base}/meesho/jobs/${JOB_ID}/rejects?account=default`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/csv/);
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="meesho-payment-rejected-rows-6f1c2d3e.csv"');
    expect(await res.text()).toBe('sheet,row\nOrder Payments,5\n');
    mocks.rejectsCsv.mockResolvedValueOnce(null);
    expect((await fetch(`${base}/meesho/jobs/${JOB_ID}/rejects`)).status).toBe(404);
  });
});

describe('contentProblem', () => {
  it('accepts a real workbook and a plain text csv, for the right dataset only', () => {
    expect(contentProblem('payment', { originalname: 'P.xlsx', buffer: XLSX_BYTES })).toBeNull();
    expect(contentProblem('orders', { originalname: 'O.csv', buffer: Buffer.from('a,b\n') })).toBeNull();
    expect(contentProblem('payment', { originalname: 'P.csv', buffer: Buffer.from('a,b\n') })).toMatch(/must be the \.xlsx/);
    expect(contentProblem('orders', { originalname: 'O.xlsx', buffer: Buffer.alloc(0) })).toMatch(/empty/);
  });
});

describe('mounting', () => {
  it('mounts the import jobs before the generic upload routes and the alias after them, and guards the read-model mutations', () => {
    const app = { use: vi.fn() };
    mountApiRoutes(app);
    const paths = app.use.mock.calls.map(([path]) => path);
    expect(paths.indexOf('/api/upload/meesho')).toBeGreaterThan(paths.indexOf('/api/upload'));
    expect(paths.indexOf('/api/upload/meesho')).toBeLessThan(paths.lastIndexOf('/api/upload'));
    expect(paths).toContain('/api/upload/meesho-settlement');
    const meesho = app.use.mock.calls.filter(([path]) => path === '/api/meesho');
    expect(meesho).toHaveLength(2); // mutation guard, then the router
  });
});
