import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

// Sales Analysis (/sales) owns the sales reports; the Dashboard shows a
// values-only snapshot of the same /api/summary. The dashboard-only aggregates
// (/category-breakdown, data.js /marketplace-summary, /platform/summary) were
// removed and must not come back. Nothing here reaches PostgreSQL.
vi.mock('../db/index.js', async (importOriginal) => ({
  ...(await importOriginal()),
  isDbConfigured: async () => true,
  getPool: () => ({ query: async () => ({ rows: [] }) }),
}));

const { default: dataRouter } = await import('../routes/data.js');
const { default: insightsRouter } = await import('../routes/insights.js');

const dataSource = fs.readFileSync(new URL('../routes/data.js', import.meta.url), 'utf8');
const insightsSource = fs.readFileSync(new URL('../routes/insights.js', import.meta.url), 'utf8');

const getPaths = router => router.stack
  .filter(layer => layer.route?.methods?.get)
  .map(layer => layer.route.path);

function reportCachePaths() {
  const block = dataSource.match(/const REPORT_CACHE_PATHS = new Set\(\[([\s\S]*?)\]\);/);
  expect(block, 'REPORT_CACHE_PATHS block').toBeTruthy();
  return [...block[1].matchAll(/'([^']+)'/g)].map(match => match[1]);
}

const REMOVED = ['/category-breakdown', '/marketplace-summary', '/platform/summary'];

describe('data.js serves no dashboard-only sales aggregates', () => {
  it('registers no GET /category-breakdown, /marketplace-summary or /platform/summary', () => {
    const paths = getPaths(dataRouter);
    expect(paths).toContain('/summary');
    for (const removed of REMOVED) expect(paths).not.toContain(removed);
    expect(dataSource).not.toContain("router.get('/category-breakdown'");
    expect(dataSource).not.toContain("router.get('/marketplace-summary'");
    expect(dataSource).not.toContain("router.get('/platform/summary'");
  });

  it('keeps the Sales reports in the report cache and drops the removed paths', () => {
    const cached = reportCachePaths();
    for (const kept of ['/summary', '/sales-trend', '/top-products', '/brand-sales', '/brand-top-skus']) {
      expect(cached).toContain(kept);
    }
    for (const removed of REMOVED) expect(cached).not.toContain(removed);
  });

  it('drops buildDimensionWhere, the helper only /platform/summary used', () => {
    expect(dataSource).not.toMatch(/function buildDimensionWhere\b/);
    expect(dataSource).not.toContain('buildDimensionWhere(');
  });

  it('keeps /api/insights/marketplace-summary for Fulfilment P&L', () => {
    expect(getPaths(insightsRouter)).toContain('/marketplace-summary');
    expect(insightsSource).toContain("router.get('/marketplace-summary'");
  });
});
