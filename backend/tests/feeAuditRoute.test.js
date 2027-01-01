import express from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cursorConnection } from './helpers/cursorConnection.js';

// GET /api/rate-card/reconcile against a mocked pool; nothing reaches PostgreSQL.
const mocks = vi.hoisted(() => ({ pool: { query: vi.fn() }, role: 'viewer', version: 1 }));
vi.mock('../db/index.js', async (importOriginal) => ({
  ...(await importOriginal()),
  isDbConfigured: async () => true,
  getPool: () => mocks.pool,
}));

mocks.pool.connect = async () => cursorConnection((...args) => mocks.pool.query(...args));

const RULE = { start_date: '2026-01-01', end_date: null, price_min: 0, price_max: 999999 };
const auditRows = Array.from({ length: 5 }, (_, index) => ({
  order_item_id: `OI-${index + 1}`,
  order_date: '2026-10-05',
  month: '2026-10',
  marketplace: 'flipkart',
  seller_account: 'default',
  rate_category: 'Kurta',
  master_category: 'Kurta Sets',
  order_type: 'prepaid',
  qty: 1,
  final_invoice_amount: 1000,
  has_settlement: true,
  settled_row_count: 1,
  settled_sale_amount: 1000,
  settled_quantity: 1,
  // Expected commission is 100; every order is overcharged by 10 × its index.
  commission: -(100 + 10 * (index + 1)),
  net_bank: 800,
  refund_amount: 0,
}));

function respond(sql, params = []) {
  if (/pg_stat_user_tables/.test(sql)) return { rows: [{ version: String(mocks.version) }] };
  if (/WITH disputes AS/.test(sql)) return { rows: auditRows };
  if (/FROM rc_commission/.test(sql) && params[0] === 'flipkart') {
    return { rows: [{ category: 'Kurta', brand_name: '', ...RULE, rate: 0.1 }] };
  }
  return { rows: [] };
}

const { default: rateCardRouter } = await import('../routes/rateCard.js');
const { clearFeeAuditMemo, computeFeeAudit } = await import('../services/feeAudit.js');
const { invalidateReportCache, reportCacheSize } = await import('../services/reportCache.js');
const { MASTER_CATEGORY_SQL } = await import('../services/categorySql.js');

function app() {
  const server = express();
  server.use((req, res, next) => { req.user = { role: mocks.role }; next(); });
  server.use('/api/rate-card', rateCardRouter);
  return server;
}

async function get(path) {
  const server = app().listen(0);
  try {
    const { port } = server.address();
    const response = await fetch(`http://127.0.0.1:${port}${path}`);
    return { status: response.status, body: await response.json() };
  } finally {
    server.close();
  }
}

const auditCalls = () => mocks.pool.query.mock.calls.filter(([sql]) => /WITH disputes AS/.test(sql));

beforeEach(() => {
  mocks.pool.query.mockReset();
  mocks.pool.query.mockImplementation(async (sql, params) => respond(sql, params));
  mocks.role = 'viewer';
  mocks.version += 1;
  clearFeeAuditMemo();
  invalidateReportCache();
});

describe('GET /api/rate-card/reconcile', () => {
  it('returns the audit shape with paged issues', async () => {
    const { status, body } = await get('/api/rate-card/reconcile?marketplace=flipkart&issuesPageSize=2');
    expect(status).toBe(200);
    expect(body).toMatchObject({
      marketplace: 'flipkart',
      sellerAccount: 'all',
      rulesConfigured: true,
      summary: { checkedOrders: 5, issueCount: 5, overchargedCount: 5, totalOvercharged: 150 },
      issues: { total: 5, page: 1, pageSize: 2 },
    });
    expect(Array.isArray(body.byFee)).toBe(true);
    expect(body.byMonth.map(month => month.month)).toEqual(['2026-10']);
    // Largest overcharge first.
    expect(body.issues.rows.map(row => row.orderItemId)).toEqual(['OI-5', 'OI-4']);
  });

  it('binds Myntra accounts, adds no account filter when absent and ignores malformed dates', async () => {
    await get('/api/rate-card/reconcile?marketplace=myntra_vb&startDate=2026-10-01&endDate=31-10-2026');
    const [myntraSql, myntraValues] = auditCalls()[0];
    expect(myntraValues).toEqual(['myntra', 'myntra_vb', '2026-10-01']);
    expect(myntraSql).toContain("COALESCE(NULLIF(TRIM(o.seller_account), ''), 'myntra_vb')");
    expect(myntraSql).not.toContain('o.order_date <=');

    await get('/api/rate-card/reconcile?marketplace=flipkart');
    const [flipkartSql, flipkartValues] = auditCalls()[1];
    expect(flipkartValues).toEqual(['flipkart']);
    expect(flipkartSql).not.toMatch(/END = \$\d/);
  });

  it('binds the category against the master expression while rates use o.category', async () => {
    await get('/api/rate-card/reconcile?marketplace=flipkart&category=Kurta%20Sets');
    const [sql, values] = auditCalls()[0];
    expect(values).toEqual(['flipkart', 'Kurta Sets']);
    expect(sql).toContain(`${MASTER_CATEGORY_SQL} = $2`);
    expect(sql).toContain('o.category AS rate_category');
  });

  it('serves every page and status filter from one computation per data version', async () => {
    const first = await get('/api/rate-card/reconcile?marketplace=flipkart&issuesPageSize=2&issuesPage=1');
    const second = await get('/api/rate-card/reconcile?marketplace=flipkart&issuesPageSize=2&issuesPage=3');
    const over = await get('/api/rate-card/reconcile?marketplace=flipkart&status=overcharged');
    const noRule = await get('/api/rate-card/reconcile?marketplace=flipkart&status=no_rule');
    expect(second.body.issues.rows.map(row => row.orderItemId)).toEqual(['OI-1']);
    expect(first.body.issues.total).toBe(5);
    expect(over.body.issues.total).toBe(5);
    expect(noRule.body.issues.total).toBe(0);
    expect(auditCalls()).toHaveLength(1);
  });

  it('rejects unknown status filters and marketplace ids', async () => {
    expect((await get('/api/rate-card/reconcile?marketplace=flipkart&status=everything')).status).toBe(400);
    expect((await get("/api/rate-card/reconcile?marketplace=flip'kart")).status).toBe(400);
  });

  it('returns the full issue list on export=1 for analysts and refuses viewers', async () => {
    expect((await get('/api/rate-card/reconcile?marketplace=flipkart&export=1')).status).toBe(403);
    mocks.role = 'analyst';
    const { status, body } = await get('/api/rate-card/reconcile?marketplace=flipkart&export=1&issuesPageSize=2');
    expect(status).toBe(200);
    expect(body.issues.rows).toHaveLength(5);
    expect(body).toMatchObject({ summary: { issueCount: 5 }, issues: { total: 5, page: 1, pageSize: 5, status: 'issues' } });
    // The full list is not stored in the report cache too; a normal page is.
    expect(reportCacheSize()).toBe(0);
    await get('/api/rate-card/reconcile?marketplace=flipkart');
    expect(reportCacheSize()).toBe(1);
  });

  it('sends a long export in pieces as one valid answer, and an empty one too', async () => {
    mocks.role = 'analyst';
    const many = Array.from({ length: 1201 }, (_, index) => ({ ...auditRows[index % 5], order_item_id: `OI-${index}` }));
    mocks.pool.query.mockImplementation(async (sql, params) => (/WITH disputes AS/.test(sql) ? { rows: many } : respond(sql, params)));
    const { body } = await get('/api/rate-card/reconcile?marketplace=flipkart&export=1');
    expect(new Set(body.issues.rows.map(row => row.orderItemId)).size).toBe(1201);
    expect((await get('/api/rate-card/reconcile?marketplace=flipkart&export=1&status=no_rule')).body.issues).toMatchObject({ total: 0, rows: [] });
  });

  it('answers 500 when a rate card cannot be read, and neither memoises nor caches it', async () => {
    let failures = 1;
    mocks.pool.query.mockImplementation(async (sql, params) => {
      if (/FROM rc_fixed_fee/.test(sql) && failures > 0) {
        failures -= 1;
        throw new Error('Connection terminated unexpectedly');
      }
      return respond(sql, params);
    });
    const failed = await get('/api/rate-card/reconcile?marketplace=flipkart');
    expect(failed.status).toBe(500);
    expect(failed.body).not.toHaveProperty('rulesConfigured');
    expect(reportCacheSize()).toBe(0);

    const retried = await get('/api/rate-card/reconcile?marketplace=flipkart');
    expect(retried.status).toBe(200);
    expect(retried.body).toMatchObject({ rulesConfigured: true, summary: { checkedOrders: 5 } });
    // The card is read first, so the failed try never read the orders.
    expect(auditCalls()).toHaveLength(1);
  });

  it('drops memoised audits of an older data version', async () => {
    const now = vi.spyOn(Date, 'now');
    const at = start => now.mockReturnValue(start);
    const scope = { marketplace: 'flipkart', sellerAccount: null, startDate: null, endDate: null, category: null };
    try {
      const first = mocks.version;
      at(1_000_000);
      await computeFeeAudit(mocks.pool, scope);
      // Past the 1.5 s version memo, the data version moves on, then (in this test only) back.
      at(1_010_000);
      mocks.version += 1;
      await computeFeeAudit(mocks.pool, scope);
      at(1_020_000);
      mocks.version = first;
      await computeFeeAudit(mocks.pool, scope);
      expect(auditCalls()).toHaveLength(3);
    } finally {
      now.mockRestore();
    }
  });

  it('removed the old fee endpoints', async () => {
    for (const path of ['/fee-summary', '/intelligence', '/rc-entry-reco', '/rc-entry-orders']) {
      expect((await fetchStatus(`/api/rate-card${path}?marketplace=flipkart`))).toBe(404);
    }
  });
});

async function fetchStatus(path) {
  const server = app().listen(0);
  try {
    const { port } = server.address();
    return (await fetch(`http://127.0.0.1:${port}${path}`)).status;
  } finally {
    server.close();
  }
}
