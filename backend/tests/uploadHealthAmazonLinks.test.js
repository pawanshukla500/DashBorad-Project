import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import http from 'node:http';

const query = vi.fn();
vi.mock('../db/index.js', () => ({ getPool: () => ({ query }), isDbConfigured: async () => true }));
vi.mock('../services/dataHealth.js', () => ({ collectDataHealth: vi.fn(), repairMyntraPaymentColumns: vi.fn() }));
vi.mock('../services/orderSettlementTotals.js', () => ({ refreshOrderSettlementTotals: vi.fn() }));

const { default: router } = await import('../routes/uploadHealth.js');

async function get(path) {
  const app = express(); app.use('/api/upload', router);
  const server = http.createServer(app); await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/upload${path}`);
    return { status: res.status, body: await res.json() };
  } finally { server.close(); }
}

const answer = (sql) => {
  if (/FROM amazon_reimbursements/.test(sql)) return { rows: [{ total: 4, linked: 3 }] };
  if (/COUNT\(payment_method\)/.test(sql)) return { rows: [{ orders: 200, with_payment_method: 150, with_warehouse: 100 }] };
  return { rows: [{ orders: 10, with_item_id: 10, missing_item_id: 0, settled: 0, returns: 0, matched_to_orders: 0 }] };
};

describe('GET /api/upload/linkage-health amazonLinks', () => {
  beforeEach(() => { query.mockReset(); query.mockImplementation(async (sql) => answer(sql)); });

  it('reports how complete the COD / warehouse / reimbursement links are, for Amazon only', async () => {
    const res = await get('/linkage-health?marketplace=amazon');
    expect(res.status).toBe(200);
    expect(res.body.amazonLinks).toEqual({ paymentMethodPct: 75, warehousePct: 50, reimbursements: 4, reimbursementsLinkedPct: 75 });
    expect((await get('/linkage-health?marketplace=flipkart')).body.amazonLinks).toBeUndefined();
  });

  it('still answers when the reimbursements table does not exist yet', async () => {
    query.mockImplementation(async (sql) => {
      if (/FROM amazon_reimbursements/.test(sql)) throw new Error('relation "amazon_reimbursements" does not exist');
      return answer(sql);
    });
    const res = await get('/linkage-health?marketplace=amazon');
    expect(res.status).toBe(200);
    expect(res.body.amazonLinks).toMatchObject({ reimbursements: 0, reimbursementsLinkedPct: 0 });
  });

  it('still answers, without link metrics, while the SP-API migration (orders.payment_method) is pending', async () => {
    query.mockImplementation(async (sql) => {
      if (/COUNT\(payment_method\)/.test(sql)) throw new Error('column "payment_method" does not exist');
      return answer(sql);
    });
    const res = await get('/linkage-health?marketplace=amazon');
    expect(res.status).toBe(200);
    expect(res.body.amazonLinks).toBeUndefined();
    expect(res.body.orders).toBe(10);
  });
});
