import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// GET /api/summary against a mocked pool: the Dashboard's Return Rate card
// shows "₹X refunded" from `totalRefunds`, which the endpoint never returned.
const mocks = vi.hoisted(() => ({ sql: [] }));

vi.mock('../db/index.js', async (importOriginal) => ({
  ...(await importOriginal()),
  isDbConfigured: async () => true,
  getPool: () => ({
    query: async (sql) => {
      mocks.sql.push(sql);
      if (/pg_stat_user_tables/.test(sql)) return { rows: [{ version: '1' }] };
      return {
        rows: [{
          totalOrders: '4', totalRevenue: '4000', totalSaleAmount: '4000', bankReceived: '3100',
          totalCommission: '400', totalRefunds: '450.50', totalFees: '500', unsettledCount: '0',
          unsettledAmount: '0', returnCount: '1', customerReturns: '1', courierReturns: '0',
          badReturns: '0', goodReturns: '1', pendingCondition: '0',
        }],
      };
    },
  }),
}));

const { default: dataRouter } = await import('../routes/data.js');

let server;
let base;

beforeAll(async () => {
  const app = express();
  app.use('/api', dataRouter);
  server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;
});

afterAll(() => new Promise(resolve => server.close(resolve)));

describe('GET /summary', () => {
  it('returns the refunds debited in settlements as a number', async () => {
    const res = await fetch(`${base}/summary`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.totalRefunds).toBe(450.5);
    expect(body.bankReceived).toBe(3100);
    const summarySql = mocks.sql.find(sql => /AS "totalRefunds"/.test(sql));
    expect(summarySql).toMatch(/SUM\(COALESCE\(s\.refund_amount,0\)\)/);
  });
});
