import express from 'express';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Routes run against a mocked database and store; nothing reaches PostgreSQL.
const mocks = vi.hoisted(() => ({
  state: { dbConfigured: true },
  pool: { query: vi.fn(async () => ({ rows: [] })) },
  saveReport: vi.fn(),
  listReports: vi.fn(),
  getReport: vi.fn(),
  getReportRows: vi.fn(),
  deleteReport: vi.fn(),
  reportsForOverview: vi.fn(),
  distinctMarketplaces: vi.fn(),
}));

vi.mock('../db/index.js', async (importOriginal) => ({
  ...(await importOriginal()),
  isDbConfigured: async () => mocks.state.dbConfigured,
  getPool: () => mocks.pool,
}));
vi.mock('../services/marketplaceAnalysisStore.js', async (importOriginal) => ({
  ...(await importOriginal()),
  saveReport: (...a) => mocks.saveReport(...a),
  listReports: (...a) => mocks.listReports(...a),
  getReport: (...a) => mocks.getReport(...a),
  getReportRows: (...a) => mocks.getReportRows(...a),
  deleteReport: (...a) => mocks.deleteReport(...a),
  reportsForOverview: (...a) => mocks.reportsForOverview(...a),
  distinctMarketplaces: (...a) => mocks.distinctMarketplaces(...a),
}));

const XLSX = createRequire(import.meta.url)('xlsx');
const { invalidateReportCache } = await import('../services/reportCache.js');
const { setFeatureReadiness } = await import('../services/featureReadiness.js');
const { default: router } = await import('../routes/marketplaceAnalysis.js');

let server;
let base;

beforeAll(async () => {
  const app = express();
  app.use((req, _res, next) => { req.user = { email: 'ops@example.test', role: 'operator' }; next(); });
  app.use('/mp-analysis', router);
  server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}/mp-analysis`;
});

afterAll(() => new Promise(resolve => server.close(resolve)));

beforeEach(() => {
  vi.clearAllMocks();
  invalidateReportCache();
  mocks.state.dbConfigured = true;
  mocks.saveReport.mockResolvedValue({ id: 7, duplicateOf: null });
});

function csvFile(text, name = 'flipkart-sales.csv') {
  return new File([text], name, { type: 'text/csv' });
}

function xlsxFile(aoa, name = 'report.xlsx') {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Sheet1');
  return new File([XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })], name);
}

async function importReport(fields, file) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  if (file) fd.append('file', file);
  const res = await fetch(`${base}/reports`, { method: 'POST', body: fd });
  return { status: res.status, body: await res.json() };
}

describe('POST /reports', () => {
  it('parses, analyses and stores a report with every row', async () => {
    const csv = [
      'Order Date,Order Item ID,Seller SKU,Quantity,Final Invoice Amount,Returned Units,Return Reason',
      '2026-03-01,OI-1,KURTA-L,1,799,1,Size too small',
      '2026-03-02,OI-2,KURTA-L,1,799,0,',
      '2026-03-03,OI-3,DUPATTA,2,598,0,',
    ].join('\n');
    const { status, body } = await importReport({ marketplace: 'Flipkart', reportType: 'sales', title: 'March sales' }, csvFile(csv));
    expect(status).toBe(201);
    expect(body).toMatchObject({ id: 7, rows: 3 });
    expect(body.mappedFields).toEqual(expect.arrayContaining(['date', 'order_id', 'sku', 'quantity', 'revenue', 'returns_qty', 'return_reason']));

    const saved = mocks.saveReport.mock.calls[0][1];
    expect(saved).toMatchObject({ marketplace: 'flipkart', sellerAccount: 'default', reportType: 'sales', title: 'March sales', uploadedBy: 'ops@example.test' });
    expect(saved.fileSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(saved.rows).toHaveLength(3);
    expect(saved.rows[0].data['Seller SKU']).toBe('KURTA-L');
    expect(saved.summary.totals).toMatchObject({ revenue: 2196, quantity: 4, returnsQty: 1 });
    expect(saved.summary.periodStart).toBe('2026-03-01');
  });

  it('reads XLSX files too', async () => {
    const file = xlsxFile([['Date', 'SKU', 'Spend', 'Ad Sales'], ['2026-03-01', 'A', 500, 400]]);
    const { status } = await importReport({ marketplace: 'amazon', reportType: 'ads' }, file);
    expect(status).toBe(201);
    expect(mocks.saveReport.mock.calls[0][1].summary.ratios.acos).toBe(1.25);
  });

  it('refuses a re-import of the same file with the existing report id', async () => {
    mocks.saveReport.mockResolvedValue({ id: 3, duplicateOf: 3 });
    const { status, body } = await importReport({ marketplace: 'myntra', reportType: 'returns' }, csvFile('Return Date,SKU\n2026-03-01,A'));
    expect(status).toBe(409);
    expect(body.reportId).toBe(3);
  });

  it.each([
    [{ reportType: 'sales' }, /marketplace/i],
    [{ marketplace: 'flip kart!', reportType: 'sales' }, /letters, digits/],
    [{ marketplace: 'flipkart', reportType: 'nonsense' }, /report type/i],
    [{ marketplace: 'flipkart', reportType: 'sales', sellerAccount: 'bad account' }, /Account/],
  ])('validates %j before storing anything', async (fields, message) => {
    const { status, body } = await importReport(fields, csvFile('SKU\nA'));
    expect(status).toBe(400);
    expect(body.error).toMatch(message);
    expect(mocks.saveReport).not.toHaveBeenCalled();
  });

  it('rejects a missing file and a header-only sheet', async () => {
    expect((await importReport({ marketplace: 'flipkart', reportType: 'sales' })).status).toBe(400);
    const empty = await importReport({ marketplace: 'flipkart', reportType: 'sales' }, csvFile('SKU,Quantity\n'));
    expect(empty.status).toBe(400);
    expect(empty.body.error).toMatch(/no data rows/);
  });

  it('answers 503 when the database is not configured', async () => {
    mocks.state.dbConfigured = false;
    const { status } = await importReport({ marketplace: 'flipkart', reportType: 'sales' }, csvFile('SKU\nA'));
    expect(status).toBe(503);
  });

  it('hides internal errors', async () => {
    mocks.saveReport.mockRejectedValue(new Error('relation "x" does not exist'));
    const { status, body } = await importReport({ marketplace: 'flipkart', reportType: 'sales' }, csvFile('SKU\nA'));
    expect(status).toBe(500);
    expect(body.error).not.toMatch(/relation/);
  });
});

describe('library reads', () => {
  it('searches with validated filters and paging', async () => {
    mocks.listReports.mockResolvedValue({ reports: [{ id: 1 }], total: 1 });
    const res = await fetch(`${base}/reports?q=%20KURTA-L%20&marketplace=Myntra&type=sales&from=2026-01-01&page=2&pageSize=10`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ reports: [{ id: 1 }], total: 1, page: 2, pageSize: 10 });
    expect(mocks.listReports.mock.calls[0][1]).toEqual({
      q: 'KURTA-L', marketplace: 'myntra', reportType: 'sales', from: '2026-01-01', to: '', limit: 10, offset: 10,
    });
  });

  it('rejects malformed filters', async () => {
    expect((await fetch(`${base}/reports?from=01-01-2026`)).status).toBe(400);
    expect((await fetch(`${base}/reports?type=bogus`)).status).toBe(400);
  });

  it('returns 404 for unknown or malformed ids', async () => {
    mocks.getReport.mockResolvedValue(null);
    expect((await fetch(`${base}/reports/99`)).status).toBe(404);
    expect((await fetch(`${base}/reports/abc`)).status).toBe(404);
    expect(mocks.getReport).toHaveBeenCalledTimes(1);
  });

  it('pages and searches stored rows', async () => {
    mocks.getReportRows.mockResolvedValue({ rows: [{ row_no: 1, data: {} }], total: 1 });
    const res = await fetch(`${base}/reports/5/rows?q=oi-1&pageSize=500`);
    expect(res.status).toBe(200);
    expect(mocks.getReportRows.mock.calls[0].slice(1)).toEqual([5, { q: 'oi-1', limit: 200, offset: 0 }]);
  });

  it('builds the portfolio overview from stored summaries', async () => {
    mocks.reportsForOverview.mockResolvedValue([
      { id: 1, marketplace: 'myntra', report_type: 'sales', uploaded_at: '2026-03-01', summary: { totals: { revenue: 1000, quantity: 100, returnsQty: 40 } }, insights: [] },
    ]);
    mocks.distinctMarketplaces.mockResolvedValue([{ marketplace: 'myntra', reports: 1 }]);
    const res = await fetch(`${base}/overview`);
    const body = await res.json();
    expect(body.marketplaces[0]).toMatchObject({ marketplace: 'myntra', returnRate: 0.4 });
    expect(body.availableMarketplaces).toEqual([{ marketplace: 'myntra', reports: 1 }]);
  });

  it('describes report types and recognised columns', async () => {
    const body = await (await fetch(`${base}/meta`)).json();
    expect(body.reportTypes.map(t => t.key)).toContain('ads');
    expect(body.fields.find(f => f.key === 'sku').aliases).toContain('seller sku');
  });
});

describe('pending schema migration', () => {
  it('answers 503 with a clear message on every endpoint, then recovers', async () => {
    setFeatureReadiness('marketplace-analysis', false, 'Marketplace Analysis is being set up.');
    try {
      for (const path of ['/meta', '/overview', '/reports', '/reports/1']) {
        const res = await fetch(`${base}${path}`);
        expect(res.status).toBe(503);
        expect((await res.json()).error).toMatch(/being set up/);
      }
      const imported = await importReport({ marketplace: 'flipkart', reportType: 'sales' }, csvFile('SKU' + String.fromCharCode(10) + 'A'));
      expect(imported.status).toBe(503);
      expect(mocks.saveReport).not.toHaveBeenCalled();
    } finally {
      setFeatureReadiness('marketplace-analysis', true);
    }
    expect((await fetch(`${base}/meta`)).status).toBe(200);
  });
});

describe('DELETE /reports/:id', () => {
  it('deletes or answers 404', async () => {
    mocks.deleteReport.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect((await fetch(`${base}/reports/4`, { method: 'DELETE' })).status).toBe(200);
    expect((await fetch(`${base}/reports/4`, { method: 'DELETE' })).status).toBe(404);
  });
});
