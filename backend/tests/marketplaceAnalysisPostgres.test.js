import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { analyzeReport, detectMapping, prepareStoredRows } from '../services/marketplaceAnalysis.js';
import {
  applyMarketplaceAnalysisSchema,
  deleteReport,
  getReport,
  getReportRows,
  listReports,
  reportsForOverview,
  saveReport,
} from '../services/marketplaceAnalysisStore.js';

// Runs in CI's isolated PostgreSQL service (see .github/workflows/
// ratecard-desktop-release.yml); skipped everywhere else.
const url = process.env.RATECARD_TEST_DATABASE_URL;

describe.skipIf(!url)('Marketplace Analysis store on real PostgreSQL', () => {
  let pool;
  let scoped;
  let schema;

  function report(overrides = {}) {
    const headers = ['Order Date', 'Order Item ID', 'Seller SKU', 'Quantity', 'Final Invoice Amount', 'Returned Units'];
    const rows = Array.from({ length: 7_000 }, (_, i) => ({
      'Order Date': `2026-03-${String((i % 28) + 1).padStart(2, '0')}`,
      'Order Item ID': `OI-${i}`,
      'Seller SKU': i % 2 ? 'KURTA-L' : 'DUPATTA-RED',
      Quantity: 1,
      'Final Invoice Amount': 500,
      'Returned Units': i % 10 === 0 ? 1 : 0,
    }));
    const mapping = detectMapping(headers);
    const analysis = analyzeReport({ rows, mapping, reportType: 'sales', marketplace: 'flipkart' });
    return {
      marketplace: 'flipkart', sellerAccount: 'default', reportType: 'sales', title: 'March sales',
      sourceFilename: 'march.csv', fileSha256: 'a'.repeat(64), notes: 'monsoon sale period',
      headers, mapping, ...analysis, rows: prepareStoredRows(rows, headers), uploadedBy: 'ops@example.test',
      ...overrides,
    };
  }

  beforeAll(async () => {
    const target = new URL(url);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) || target.pathname !== '/ratecard_fixture') {
      throw new Error('Integration tests require an isolated loopback ratecard_fixture database.');
    }
    pool = new Pool({ connectionString: url });
    schema = `mpa_${randomUUID().replaceAll('-', '')}`;
    await pool.query(`CREATE SCHEMA ${schema}`);
    const withPath = async () => {
      const client = await pool.connect();
      await client.query(`SET search_path TO ${schema}`);
      return client;
    };
    scoped = {
      connect: withPath,
      query: async (...args) => {
        const client = await withPath();
        try { return await client.query(...args); } finally { client.release(); }
      },
    };
    const client = await scoped.connect();
    try {
      await client.query('BEGIN');
      await applyMarketplaceAnalysisSchema(client);
      await client.query('COMMIT');
      // Idempotent: a second run (next boot) changes nothing.
      await applyMarketplaceAnalysisSchema(client);
    } finally {
      client.release();
    }
  });

  afterAll(async () => {
    if (pool) {
      if (schema) await pool.query(`DROP SCHEMA ${schema} CASCADE`);
      await pool.end();
    }
  });

  it('stores a report with all rows in batches and finds it by row content', async () => {
    const saved = await saveReport(scoped, report());
    expect(saved.duplicateOf).toBeNull();

    const stored = await getReport(scoped, saved.id);
    // BIGSERIAL ids come back from node-postgres as strings; the API uses numbers.
    expect(stored.id).toBe(saved.id);
    expect(stored).toMatchObject({ marketplace: 'flipkart', row_count: 7000, period_start: '2026-03-01', period_end: '2026-03-28' });
    expect(stored.summary.totals.revenue).toBe(3_500_000);
    expect(Array.isArray(stored.insights)).toBe(true);

    // An order id that only exists inside the rows finds the report.
    const byRow = await listReports(scoped, { q: 'OI-6999' });
    expect(byRow.total).toBe(1);
    expect(byRow.reports[0]).toMatchObject({ id: saved.id, title: 'March sales' });
    expect(Number(byRow.reports[0].totals.revenue)).toBe(3_500_000);
    // LIKE wildcards in the query are literal.
    expect((await listReports(scoped, { q: '100%' })).total).toBe(0);
    expect((await listReports(scoped, { q: 'monsoon' })).total).toBe(1);
    expect((await listReports(scoped, { marketplace: 'myntra' })).total).toBe(0);
    expect((await listReports(scoped, { from: '2026-04-01' })).total).toBe(0);
    expect((await listReports(scoped, { from: '2026-03-15', to: '2026-03-20' })).total).toBe(1);

    const page = await getReportRows(scoped, saved.id, { q: 'kurta-l', limit: 10, offset: 10 });
    expect(page.total).toBe(3500);
    expect(page.rows).toHaveLength(10);
    expect(page.rows[0].data['Seller SKU']).toBe('KURTA-L');

    const overview = await reportsForOverview(scoped);
    expect(overview).toHaveLength(1);
    expect(overview[0].id).toBe(saved.id);
    expect(overview[0]).not.toHaveProperty('rows');
  });

  it('refuses the same file twice for the same marketplace and type', async () => {
    const again = await saveReport(scoped, report());
    expect(again.duplicateOf).toBeGreaterThan(0);
    // The same file under a different report type is a separate report.
    const other = await saveReport(scoped, report({ reportType: 'returns' }));
    expect(other.duplicateOf).toBeNull();
  });

  it('deletes a report together with its rows', async () => {
    const saved = await saveReport(scoped, report({ fileSha256: 'b'.repeat(64) }));
    expect(await deleteReport(scoped, saved.id)).toBe(true);
    const { rows } = await scoped.query('SELECT COUNT(*)::int AS n FROM mp_analysis_report_rows WHERE report_id = $1', [saved.id]);
    expect(rows[0].n).toBe(0);
    expect(await deleteReport(scoped, saved.id)).toBe(false);
  });

  it('rejects an unknown report type at the database', async () => {
    await expect(saveReport(scoped, report({ reportType: 'bogus', fileSha256: 'c'.repeat(64) }))).rejects.toThrow(/check constraint/i);
  });
});
