import express from 'express';
import { createHash } from 'node:crypto';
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
  // Records the overview call; the real engine still builds the response.
  buildPortfolioOverview: vi.fn(),
  // Records whether the upload was parsed; the real worker still parses it.
  parseSpreadsheet: vi.fn(),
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
vi.mock('../services/marketplaceAnalysis.js', async (importOriginal) => {
  const actual = await importOriginal();
  mocks.buildPortfolioOverview.mockImplementation(actual.buildPortfolioOverview);
  return { ...actual, buildPortfolioOverview: (...a) => mocks.buildPortfolioOverview(...a) };
});
vi.mock('../services/spreadsheetWorker.js', async (importOriginal) => {
  const actual = await importOriginal();
  mocks.parseSpreadsheet.mockImplementation(actual.parseSpreadsheet);
  return { ...actual, parseSpreadsheet: (...a) => mocks.parseSpreadsheet(...a) };
});

const XLSX = createRequire(import.meta.url)('xlsx');
const { DatabaseUnavailableError } = await import('../db/index.js');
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
  it('stores header names PostgreSQL can accept when a header contains a NUL', async () => {
    const nul = String.fromCharCode(0);
    const csv = `Seller SKU,Qty${nul}Shipped,Sales
A,1,100
`;
    const { status } = await importReport({ marketplace: 'flipkart', reportType: 'sales' }, csvFile(csv));
    expect(status).toBe(201);
    const saved = mocks.saveReport.mock.calls[0][1];
    expect(JSON.stringify(saved.headers)).not.toContain('\u0000');
    expect(saved.headers.some(h => h.includes(nul))).toBe(false);
    // The stored row keys are the same cleaned names.
    expect(Object.keys(saved.rows[0].data)).toEqual(saved.headers);
  });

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

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])('rejects the inherited key %s as a report type before parsing the file', async (reportType) => {
    const { status, body } = await importReport({ marketplace: 'flipkart', reportType }, csvFile('SKU\nA'));
    expect(status).toBe(400);
    expect(body.error).toMatch(/report type/i);
    expect(mocks.parseSpreadsheet).not.toHaveBeenCalled();
    expect(mocks.saveReport).not.toHaveBeenCalled();
  });

  it('stores the mapping with the date column a returns report was dated by', async () => {
    // The only date column is a returns-specific one, unknown to the generic aliases.
    const only = await importReport({ marketplace: 'myntra', reportType: 'returns' },
      csvFile('Return Request Date,SKU,Return Qty\n2026-03-04,A,1\n2026-03-09,B,2'));
    expect(only.status).toBe(201);
    expect(only.body.mappedFields).toContain('date');
    const first = mocks.saveReport.mock.calls[0][1];
    expect(first.mapping.date).toBe('Return Request Date');
    expect(first.summary).toMatchObject({ dateColumn: 'Return Request Date', periodStart: '2026-03-04' });

    // Order Date and Return Date: the stored mapping names the one the analysis used.
    expect((await importReport({ marketplace: 'myntra', reportType: 'returns' },
      csvFile('Order Date,Return Date,SKU\n2026-02-20,2026-03-04,A'))).status).toBe(201);
    const both = mocks.saveReport.mock.calls[1][1];
    expect(both.mapping.date).toBe('Return Date');
    expect(both.summary.dateColumn).toBe('Return Date');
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

  it('stores the SHA-256 of the uploaded bytes, not of the buffer the parse worker emptied', async () => {
    // Over 64 KB, so multer's buffer owns its whole ArrayBuffer and the parse
    // really transfers (detaches) it; tiny files are copied and hid the bug.
    const bigCsv = month => ['Order Date,Order Item ID,Seller SKU,Quantity,Final Invoice Amount',
      ...Array.from({ length: 3_000 }, (_, i) => `2026-${month}-01,OI-${month}-${i},KURTA-L,1,799`)].join('\n');
    const march = bigCsv('03');
    const april = bigCsv('04');
    expect(Buffer.byteLength(march)).toBeGreaterThan(64 * 1024);

    expect((await importReport({ marketplace: 'flipkart', reportType: 'sales' }, csvFile(march, 'march.csv'))).status).toBe(201);
    expect((await importReport({ marketplace: 'flipkart', reportType: 'sales' }, csvFile(april, 'april.csv'))).status).toBe(201);

    const [marchHash, aprilHash] = mocks.saveReport.mock.calls.map(call => call[1].fileSha256);
    const sha256 = text => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
    expect(marchHash).toBe(sha256(march));
    expect(aprilHash).toBe(sha256(april));
    expect(marchHash).not.toBe(aprilHash);
    expect(marchHash).not.toBe(sha256(''));
    // The parse still saw every row.
    expect(mocks.saveReport.mock.calls[0][1].rows).toHaveLength(3_000);
  });

  it('keeps a database outage a retryable 503 instead of a generic 500', async () => {
    mocks.saveReport.mockRejectedValue(new DatabaseUnavailableError(new Error('Connection terminated unexpectedly')));
    const { status, body } = await importReport({ marketplace: 'flipkart', reportType: 'sales' }, csvFile('SKU\nA'));
    expect(status).toBe(503);
    expect(body).toMatchObject({ code: 'DB_UNAVAILABLE' });
    expect(body.error).toMatch(/database connection is temporarily unavailable/i);
    expect(body.error).not.toMatch(/terminated/);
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

  it('rejects inherited keys as a report type filter', async () => {
    for (const type of ['toString', 'constructor', '__proto__']) {
      const res = await fetch(`${base}/reports?type=${type}`);
      expect(res.status, type).toBe(400);
      expect((await res.json()).error).toMatch(/report type/i);
    }
    expect(mocks.listReports).not.toHaveBeenCalled();
  });

  it('rejects from/to dates that are not on the calendar instead of failing in PostgreSQL', async () => {
    for (const query of ['from=2026-02-30', 'to=2026-02-29', 'from=2026-13-01', 'to=2026-04-31', 'from=0000-01-01']) {
      const res = await fetch(`${base}/reports?${query}`);
      expect(res.status, query).toBe(400);
      expect((await res.json()).error).toMatch(/real calendar date/);
    }
    expect(mocks.listReports).not.toHaveBeenCalled();
    // A real leap day still passes through.
    mocks.listReports.mockResolvedValue({ reports: [], total: 0 });
    expect((await fetch(`${base}/reports?from=2028-02-29&to=2028-12-31`)).status).toBe(200);
    expect(mocks.listReports.mock.calls[0][1]).toMatchObject({ from: '2028-02-29', to: '2028-12-31' });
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

  it('counts every stored report for "Reports on file", not just the latest per marketplace and type', async () => {
    // reportsForOverview returns only the latest report of each group; the
    // library holds 640 reports, far past the old 500-row cap.
    const latest = [
      { id: 9, marketplace: 'myntra', seller_account: 'default', report_type: 'sales', uploaded_at: '2026-03-01', summary: { totals: { revenue: 1000, quantity: 10 } }, insights: [] },
    ];
    mocks.reportsForOverview.mockResolvedValue(latest);
    mocks.distinctMarketplaces.mockResolvedValue([{ marketplace: 'ajio', reports: 140 }, { marketplace: 'myntra', reports: 500 }]);

    expect((await fetch(`${base}/overview`)).status).toBe(200);
    expect(mocks.reportsForOverview.mock.calls[0][1]).toEqual({ marketplace: '' });
    expect(mocks.buildPortfolioOverview).toHaveBeenLastCalledWith(latest, { totalReports: 640 });

    // A marketplace filter counts only that marketplace's reports.
    expect((await fetch(`${base}/overview?marketplace=Myntra`)).status).toBe(200);
    expect(mocks.reportsForOverview.mock.calls[1][1]).toEqual({ marketplace: 'myntra' });
    expect(mocks.buildPortfolioOverview).toHaveBeenLastCalledWith(latest, { totalReports: 500 });
  });

  it('passes database outages through as 503 on reads so the client retries them', async () => {
    mocks.getReport.mockRejectedValue(new DatabaseUnavailableError(new Error('ECONNRESET')));
    const res = await fetch(`${base}/reports/5`);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'DB_UNAVAILABLE', error: expect.stringMatching(/temporarily unavailable/i) });

    // Any other 503-class error keeps its status and message too.
    mocks.listReports.mockRejectedValue(Object.assign(new Error('Too many searches; retry shortly.'), { status: 503, code: 'BUSY' }));
    const list = await fetch(`${base}/reports?q=kurta`);
    expect(list.status).toBe(503);
    expect(await list.json()).toEqual({ error: 'Too many searches; retry shortly.', code: 'BUSY' });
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
