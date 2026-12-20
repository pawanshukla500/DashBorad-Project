import express from 'express';
import fs from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// GET /status and DELETE /clear run against a mocked pool; nothing reaches PostgreSQL.
const mocks = vi.hoisted(() => ({
  pool: { query: vi.fn(), connect: vi.fn() },
  refreshOrderSettlementTotals: vi.fn(),
  rebuildAjioSorLedger: vi.fn(),
  refreshMeeshoDerived: vi.fn(),
}));
vi.mock('../db/index.js', async (importOriginal) => ({
  ...(await importOriginal()),
  isDbConfigured: async () => true,
  getPool: () => mocks.pool,
}));
vi.mock('../services/orderSettlementTotals.js', async (importOriginal) => ({
  ...(await importOriginal()),
  refreshOrderSettlementTotals: mocks.refreshOrderSettlementTotals,
}));
vi.mock('../services/meesho/rollup.js', async (importOriginal) => ({
  ...(await importOriginal()),
  refreshMeeshoDerived: mocks.refreshMeeshoDerived,
}));
vi.mock('../services/sorMirror.js', async (importOriginal) => ({
  ...(await importOriginal()),
  rebuildAjioSorLedger: mocks.rebuildAjioSorLedger,
}));

const { buildDataCoverage, COVERAGE_SOURCES, default: uploadRouter } = await import('../routes/upload.js');
const { failedUploadRoute } = await import('../routes/exceptions.js');
const { invalidateReportCache } = await import('../services/reportCache.js');
const { DATA_TYPE_KEYS_BY_MARKETPLACE } = await import('../../frontend/src/utils/uploadLinks.js');

const uploadRoutes = fs.readFileSync(new URL('../routes/upload.js', import.meta.url), 'utf8');
const dataCenter = fs.readFileSync(new URL('../../frontend/src/pages/UploadPage.jsx', import.meta.url), 'utf8');
const adminCenter = fs.readFileSync(new URL('../../frontend/src/pages/AdminCenterPage.jsx', import.meta.url), 'utf8');
const statusRoute = uploadRoutes.slice(
  uploadRoutes.indexOf("router.get('/status'"),
  uploadRoutes.indexOf("router.get('/history'"),
);

describe('current data coverage', () => {
  it('returns current business-date ranges for each active marketplace feed', () => {
    expect(uploadRoutes).toContain("SELECT 'amazon_sale_orders', order_date");
    expect(uploadRoutes).toContain("SELECT 'amazon_settlement', posted_date");
    expect(uploadRoutes).toContain("SELECT 'myntra_ej_invoices', COALESCE(payment_date, invoice_date)");
    expect(uploadRoutes).toContain('dataCoverage: buildDataCoverage(');
  });

  it('shows upload time separately from the latest business-data date', () => {
    expect(dataCenter).toContain('Current data coverage');
    expect(dataCenter).toContain('Updated through {through}');
    expect(dataCenter).toContain('>Uploaded at</th>');
    expect(dataCenter).toContain('↻ Refresh dates');
  });
});

describe('buildDataCoverage', () => {
  const upload = (marketplace, dataType, at) => ({ marketplace, data_type: dataType, last_uploaded: at });

  it('returns every coverage source, empty, when nothing is stored', () => {
    const coverage = buildDataCoverage([], []);
    expect(Object.keys(coverage)).toEqual(Object.keys(COVERAGE_SOURCES));
    for (const [key, source] of Object.entries(COVERAGE_SOURCES)) {
      expect(coverage[key]).toEqual({
        marketplace: source.marketplace,
        logTypes: source.logTypes,
        rows: 0,
        periodStart: null,
        periodEnd: null,
        lastUploadedAt: null,
      });
    }
    expect(coverage.meesho_settlement).toMatchObject({ marketplace: 'meesho', logTypes: ['meesho_settlements'] });
    expect(coverage.meesho_orders).toMatchObject({ marketplace: 'meesho', logTypes: ['meesho_orders', 'orders'] });
    expect(coverage.meesho_returns).toMatchObject({ marketplace: 'meesho', logTypes: ['meesho_returns', 'returns'] });
    expect(coverage.ajio_invoices).toMatchObject({ marketplace: 'ajio', logTypes: ['ajio_invoices'] });
  });

  it('names an Uploads importer that the marketplace allows for every source', () => {
    for (const { marketplace, dataset } of Object.values(COVERAGE_SOURCES)) {
      expect(DATA_TYPE_KEYS_BY_MARKETPLACE[marketplace]).toContain(dataset);
    }
  });

  it('turns the SQL row count into a number and keeps the business-date range', () => {
    const coverage = buildDataCoverage(
      [{ key: 'orders', row_count: '1234', period_start: '2026-04-01', period_end: '2026-11-30' }],
      [],
    );
    expect(coverage.orders).toMatchObject({ rows: 1234, periodStart: '2026-04-01', periodEnd: '2026-11-30' });
  });

  it('scopes the last upload to the source marketplace', () => {
    const coverage = buildDataCoverage([], [
      upload('flipkart', 'orders', '2026-11-01T10:00:00Z'),
      upload('meesho', 'meesho_orders', '2026-11-20T10:00:00Z'),
    ]);
    expect(coverage.orders.lastUploadedAt).toBe('2026-11-01T10:00:00Z');
    expect(coverage.meesho_orders.lastUploadedAt).toBe('2026-11-20T10:00:00Z');
  });

  it('dates the Meesho tiles from the native upload types and still from an older generic upload', () => {
    const coverage = buildDataCoverage([], [
      upload('meesho', 'orders', '2026-09-01T10:00:00Z'),
      upload('meesho', 'meesho_returns', '2026-11-12T10:00:00Z'),
      upload('meesho', 'meesho_settlements', '2026-11-13T10:00:00Z'),
    ]);
    expect(coverage.meesho_orders.lastUploadedAt).toBe('2026-09-01T10:00:00Z');
    expect(coverage.meesho_returns.lastUploadedAt).toBe('2026-11-12T10:00:00Z');
    expect(coverage.meesho_settlement.lastUploadedAt).toBe('2026-11-13T10:00:00Z');
  });

  it('takes the newest of every log type that loads a source', () => {
    const coverage = buildDataCoverage([], [
      upload('amazon', 'amazon_sale_orders', '2026-10-01T10:00:00Z'),
      upload('amazon', 'amazon_order_summary', '2026-11-05T10:00:00Z'),
      upload('amazon', 'amazon_order_reports', '2026-11-02T10:00:00Z'),
    ]);
    expect(coverage.amazon_sale_orders.lastUploadedAt).toBe('2026-11-05T10:00:00Z');
  });

  it('does not date AJIO invoices from a ledger import, which writes mp_ledger_entries', () => {
    const coverage = buildDataCoverage([], [
      upload('ajio', 'ajio_invoices', '2026-11-10T10:00:00Z'),
      upload('ajio', 'ajio_ledger', '2026-11-15T10:00:00Z'),
    ]);
    expect(coverage.ajio_invoices.lastUploadedAt).toBe('2026-11-10T10:00:00Z');
  });

  it('only lets Myntra uploads load the Myntra account sources', () => {
    const coverage = buildDataCoverage([], [
      upload('flipkart', 'myntra_ej_orders', '2026-11-20T10:00:00Z'),
      upload('myntra', 'myntra_vb_orders', '2026-11-10T10:00:00Z'),
    ]);
    expect(coverage.myntra_ej_orders.lastUploadedAt).toBeNull();
    expect(coverage.myntra_vb_orders.lastUploadedAt).toBe('2026-11-10T10:00:00Z');
  });
});

describe('GET /api/upload/status source', () => {
  it('scopes Flipkart coverage like linkage health and covers Meesho and AJIO', () => {
    expect(statusRoute).toContain("FROM orders WHERE (marketplace = 'flipkart' OR marketplace IS NULL)");
    expect(statusRoute).toContain("FROM returns WHERE (marketplace = 'flipkart' OR marketplace IS NULL)");
    expect(statusRoute).toContain('AS row_count');
    // Meesho coverage reads the native tables (rows = event / posting rows, period = their business date) for one seller account;
    // the legacy settlement rows only count until a native posting supersedes them.
    expect(statusRoute).toMatch(/SELECT 'meesho_orders', event_date\s+FROM meesho_order_events WHERE seller_account = \$1::text/);
    expect(statusRoute).toMatch(/SELECT 'meesho_returns', return_created_date\s+FROM meesho_return_events WHERE seller_account = \$1::text/);
    expect(statusRoute).toMatch(/SELECT 'meesho_settlement', payment_date\s+FROM meesho_payment_postings WHERE seller_account = \$1::text/);
    expect(statusRoute).toMatch(/SELECT 'meesho_settlement', deduction_date\s+FROM meesho_ads_cost/);
    expect(statusRoute).toMatch(/SELECT 'meesho_settlement', l\.payment_date\s+FROM meesho_settlement_items l/);
    expect(statusRoute).toContain("FROM mp_invoices WHERE marketplace = 'ajio'");
    expect(statusRoute).not.toContain('WHERE data_date IS NOT NULL');
    expect(statusRoute).toContain('(SELECT COUNT(*) FROM fk_google_ads)     AS fk_google_ads');
  });

  it('no longer returns the fields only the Admin data-health badge read', () => {
    expect(statusRoute).not.toContain('fkSettlementPeriod');
    expect(statusRoute).not.toContain('lastUploads:');
    expect(statusRoute).not.toContain('dbConnected');
    expect(uploadRoutes).not.toContain('neft_count');
    expect(uploadRoutes).not.toContain('isDbOffline');
  });

  it('opts the status aggregate into the report cache', () => {
    expect(uploadRoutes).toContain("router.use(reportCacheMiddleware(req => req.method === 'GET' && req.path === '/status'));");
  });

  it('leaves data health to Uploads alone', () => {
    expect(adminCenter).not.toContain('fetchUploadStatus');
    expect(adminCenter).not.toContain('Database Health');
  });
});

describe('GET /api/upload/status', () => {
  let server;
  let baseUrl;

  const coverageRows = [
    { key: 'orders', row_count: '1234', period_start: '2026-04-01', period_end: '2026-11-30' },
    { key: 'amazon_sale_orders', row_count: '40', period_start: '2026-05-01', period_end: '2026-11-29' },
    { key: 'meesho_orders', row_count: '56', period_start: null, period_end: null },
  ];
  const lastUploadRows = [
    { marketplace: 'flipkart', data_type: 'orders', last_uploaded: '2026-12-01T09:00:00.000Z' },
    { marketplace: 'meesho', data_type: 'meesho_orders', last_uploaded: '2026-12-02T09:00:00.000Z' },
  ];

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/upload', uploadRouter);
    server = app.listen(0);
    await new Promise(resolve => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}/api/upload`;
  });

  afterAll(() => new Promise(resolve => server.close(resolve)));

  beforeEach(() => {
    invalidateReportCache();
    mocks.pool.query.mockReset();
    mocks.pool.query.mockImplementation(async (sql) => {
      if (sql.includes('pg_stat_user_tables')) return { rows: [{ version: '7' }] };
      if (sql.includes('GROUP BY key')) return { rows: coverageRows };
      if (sql.includes('GROUP BY 1, 2')) return { rows: lastUploadRows };
      if (sql.includes('AS fk_spf_claims')) {
        return { rows: [{ settlements: '9', fk_spf_claims: '3', fk_storage_recall: '2', fk_ads: '1', fk_google_ads: '4' }] };
      }
      if (sql.includes('FROM upload_log WHERE data_cleared_at IS NULL')) return { rows: [{ id: 1, data_type: 'orders' }] };
      throw new Error(`unexpected SQL: ${sql}`);
    });
  });

  it('answers with scoped coverage, aux counts and the one-release legacy counts', async () => {
    const res = await fetch(`${baseUrl}/status`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(['configured', 'counts', 'dataCoverage', 'logs']);
    expect(body.dataCoverage.orders).toMatchObject({ rows: 1234, lastUploadedAt: '2026-12-01T09:00:00.000Z' });
    expect(body.dataCoverage.meesho_orders).toMatchObject({ rows: 56, lastUploadedAt: '2026-12-02T09:00:00.000Z' });
    expect(body.counts).toMatchObject({
      settlements: '9', fk_spf_claims: '3', fk_storage_recall: '2', fk_ads: '1', fk_google_ads: '4',
      orders: 1234, amazon_orders: 40, amazon_settlement_lines: 0, myntra_ej_invoices: 0,
    });
    expect(body.logs).toEqual([{ id: 1, data_type: 'orders' }]);
  });

  it('serves a repeat read from the report cache', async () => {
    await fetch(`${baseUrl}/status`);
    const repeat = await fetch(`${baseUrl}/status`);
    expect(repeat.headers.get('x-report-cache')).toBe('HIT');
    const coverageQueries = mocks.pool.query.mock.calls.filter(([sql]) => sql.includes('GROUP BY key'));
    expect(coverageQueries).toHaveLength(1);
  });
});

describe('failed upload deep link', () => {
  it('opens Uploads on the failed file source and importer, with the Myntra account', () => {
    expect(failedUploadRoute({ marketplace: 'Meesho', data_type: 'orders' })).toBe('/upload?marketplace=meesho&dataset=orders');
    expect(failedUploadRoute({ marketplace: 'Meesho', data_type: 'meesho_orders' })).toBe('/upload?marketplace=meesho&dataset=orders');
    expect(failedUploadRoute({ marketplace: 'meesho', data_type: 'meesho_returns' })).toBe('/upload?marketplace=meesho&dataset=returns');
    expect(failedUploadRoute({ marketplace: null, data_type: 'fk_settlement' }))
      .toBe('/upload?marketplace=flipkart&dataset=fk-settlement');
    expect(failedUploadRoute({ marketplace: 'flipkart', data_type: 'returns' })).toBe('/upload?marketplace=flipkart&dataset=returns');
    expect(failedUploadRoute({ marketplace: 'meesho', data_type: 'meesho_settlements' }))
      .toBe('/upload?marketplace=meesho&dataset=meesho-settlement');
    expect(failedUploadRoute({ marketplace: 'amazon', data_type: 'amazon_order_summary' }))
      .toBe('/upload?marketplace=amazon&dataset=amazon-sale-orders');
    expect(failedUploadRoute({ marketplace: 'ajio', data_type: 'ajio_invoices' })).toBe('/upload?marketplace=ajio&dataset=mp-invoices');
    expect(failedUploadRoute({ marketplace: 'myntra', data_type: 'myntra_ej_returns' }))
      .toBe('/upload?marketplace=myntra&account=myntra_ej&dataset=myntra-returns');
  });

  it('names no importer when the log type does not load that marketplace', () => {
    expect(failedUploadRoute({ marketplace: 'meesho', data_type: 'fk_settlement' })).toBe('/upload?marketplace=meesho');
    expect(failedUploadRoute({ marketplace: 'zepto', data_type: 'zepto_ledger' })).toBe('/upload?marketplace=zepto');
  });

  it('opens the importer page for files Uploads does not take', () => {
    // SOR uploads are mirrored into upload_log with marketplace = portal id.
    expect(failedUploadRoute({ marketplace: 'cocoblu', data_type: 'sor_invoice' })).toBe('/sor/cocoblu');
    expect(failedUploadRoute({ marketplace: 'reliance-ajio', data_type: 'sor_invoice' })).toBe('/sor/reliance-ajio');
    expect(failedUploadRoute({ marketplace: 'flipkart', data_type: 'statement_pdf' })).toBe('/statement');
    expect(failedUploadRoute({ marketplace: 'flipkart', data_type: 'return_tracking' })).toBe('/return-tracking');
    expect(failedUploadRoute({ marketplace: 'flipkart', data_type: 'returns_received' })).toBe('/return-tracking');
    expect(failedUploadRoute({ marketplace: 'all', data_type: 'sku_master' })).toBe('/profit-analysis');
    expect(failedUploadRoute({ marketplace: 'flipkart', data_type: 'constructor' })).toBe('/upload?marketplace=flipkart');
  });
});

describe('DELETE /api/upload/clear for Meesho payments and AJIO invoices', () => {
  let server;
  let baseUrl;
  let calls;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/upload', uploadRouter);
    server = app.listen(0);
    await new Promise(resolve => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}/api/upload`;
  });

  afterAll(() => new Promise(resolve => server.close(resolve)));

  beforeEach(() => {
    calls = [];
    const client = {
      query: vi.fn(async (sql, params = []) => {
        calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
        return { rows: [], rowCount: 2 };
      }),
      release: vi.fn(),
    };
    mocks.pool.connect.mockReset();
    mocks.pool.connect.mockResolvedValue(client);
    mocks.pool.query.mockReset();
    mocks.pool.query.mockResolvedValue({ rows: [] });
    mocks.refreshOrderSettlementTotals.mockReset();
    mocks.refreshOrderSettlementTotals.mockImplementation(async () => { calls.push({ sql: 'refreshOrderSettlementTotals' }); });
    mocks.refreshMeeshoDerived.mockReset();
    mocks.refreshMeeshoDerived.mockImplementation(async () => { calls.push({ sql: 'refreshMeeshoDerived' }); return {}; });
    mocks.rebuildAjioSorLedger.mockReset();
    mocks.rebuildAjioSorLedger.mockImplementation(async () => {
      calls.push({ sql: 'rebuildAjioSorLedger' });
      return { mirrored: 0, removed: 3, errors: [] };
    });
  });

  // The Status Board sends the card's own marketplace (UploadPage handleClear).
  const clear = (type, marketplace) => fetch(`${baseUrl}/clear/${type}?marketplace=${marketplace}`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ reason: 'Corrected file' }),
  });

  it('clears Meesho payments for one account, rebuilds the read models and settlement totals and keeps the upload records', async () => {
    const res = await clear('meesho_settlements', 'meesho');
    expect(res.status).toBe(200);
    const sqls = calls.map(call => call.sql);
    // the merge lock first, the order-settlement-totals lock only later (inside refreshOrderSettlementTotals)
    expect(sqls[0]).toBe('BEGIN');
    expect(calls[1]).toEqual({ sql: 'SELECT pg_advisory_xact_lock($1)', params: [7_140_231_121] });
    // payments before transactions (foreign key), ads / referral / compensation after, then the legacy rows of the default account
    const deletes = calls.filter(call => call.sql.startsWith('DELETE FROM')).map(call => call.sql.split(' WHERE ')[0]);
    expect(deletes).toEqual([
      'DELETE FROM meesho_payment_postings', 'DELETE FROM meesho_transactions', 'DELETE FROM meesho_ads_cost',
      'DELETE FROM meesho_referral_payments', 'DELETE FROM meesho_compensation_recovery', 'DELETE FROM meesho_source_revisions',
      'DELETE FROM meesho_settlement_items',
    ]);
    expect(calls.find(call => call.sql.startsWith('DELETE FROM meesho_payment_postings')).params).toEqual(['default']);
    expect(calls.find(call => call.sql.startsWith('DELETE FROM meesho_source_revisions')).params)
      .toEqual(['default', ['payment_posting', 'ads_cost', 'referral_payment', 'compensation_recovery']]);
    expect(mocks.refreshMeeshoDerived).toHaveBeenCalledWith(expect.anything(), { account: 'default', keys: null });
    expect(sqls.indexOf('refreshMeeshoDerived')).toBeLessThan(sqls.indexOf('refreshOrderSettlementTotals'));
    expect(sqls.indexOf('refreshOrderSettlementTotals')).toBeLessThan(sqls.indexOf('COMMIT'));
    const logUpdate = calls.find(call => call.sql.startsWith('UPDATE upload_log'));
    expect(logUpdate.sql).toContain('data_type = ANY($5::text[])');
    expect(logUpdate.params.slice(4)).toEqual([['meesho_settlements']]);
    expect(mocks.rebuildAjioSorLedger).not.toHaveBeenCalled();
  });

  it('clears Meesho orders and returns of one account only, through the same locked transaction', async () => {
    for (const [type, table, projected, revisions] of [
      ['meesho_orders', 'meesho_order_events', 'orders', ['order_event']],
      ['meesho_returns', 'meesho_return_events', 'returns', ['return_event']],
    ]) {
      calls.length = 0;
      const res = await clear(type, 'meesho');
      expect(res.status).toBe(200);
      const sqls = calls.map(call => call.sql);
      expect(calls[1].params).toEqual([7_140_231_121]);
      expect(sqls).toContain(`DELETE FROM ${table} WHERE seller_account = $1`);
      expect(calls.find(call => call.sql.startsWith('DELETE FROM meesho_source_revisions')).params).toEqual(['default', revisions]);
      expect(calls.find(call => call.sql.startsWith(`DELETE FROM ${projected} `)).sql).toBe(`DELETE FROM ${projected} WHERE marketplace = 'meesho' AND seller_account = $1`);
      // neither clear touches the payment tables, the legacy rows or the other dataset's events
      expect(sqls.some(sql => /meesho_payment_postings|meesho_settlement_items|meesho_transactions/.test(sql) && sql.startsWith('DELETE'))).toBe(false);
      expect(mocks.refreshOrderSettlementTotals).not.toHaveBeenCalled();
      expect(sqls.indexOf('refreshMeeshoDerived')).toBeLessThan(sqls.indexOf('COMMIT'));
    }
  });

  it('refuses a malformed seller account before any delete', async () => {
    const res = await fetch(`${baseUrl}/clear/meesho_orders?marketplace=meesho&seller_account=Bad%20Account`, {
      method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'Corrected file' }),
    });
    expect(res.status).toBe(400);
    expect(calls.some(call => call.sql.startsWith('DELETE'))).toBe(false);
  });

  it('requires a reason for a Meesho clear', async () => {
    const res = await fetch(`${baseUrl}/clear/meesho_orders?marketplace=meesho`, { method: 'DELETE' });
    expect(res.status).toBe(400);
    expect(mocks.pool.connect).not.toHaveBeenCalled();
  });

  it('clears only AJIO invoices and rebuilds the SOR ledger after commit', async () => {
    const res = await clear('ajio_invoices', 'ajio');
    expect(res.status).toBe(200);
    const body = await res.json();
    const deletes = calls.filter(call => call.sql.startsWith('DELETE FROM mp_invoices'));
    expect(deletes).toEqual([{ sql: "DELETE FROM mp_invoices WHERE COALESCE(marketplace,'flipkart') = $1", params: ['ajio'] }]);
    const logUpdate = calls.find(call => call.sql.startsWith('UPDATE upload_log'));
    expect(logUpdate.params.slice(4)).toEqual(['ajio_invoices', 'ajio']);
    const sqls = calls.map(call => call.sql);
    expect(sqls.indexOf('rebuildAjioSorLedger')).toBeGreaterThan(sqls.indexOf('COMMIT'));
    expect(mocks.refreshOrderSettlementTotals).not.toHaveBeenCalled();
    expect(body).toMatchObject({ ok: true, marketplace: 'ajio', sor: { removed: 3, errors: 0 } });
  });
});
