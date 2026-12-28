// GET /api/order/:id for an Amazon order that only settlements know: it gets a statement, priced from the same
// snapshot (the drawer's own client, before COMMIT) as the rest of the response. All ids and amounts are synthetic.
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const log = [];
const client = {
  release: () => {},
  query: vi.fn(async (sql) => {
    const text = String(sql.text || sql);
    log.push(text.trim().split(/\s+/)[0]);
    if (!/FROM unified_settlements\s+WHERE order_item_id = \$1/.test(text)) return { rows: [] };
    // Only what the query selects comes back.
    return { rows: [{ marketplace: 'amazon', sellerAccount: 'default', ...(/order_id\s+AS "orderId"/.test(text) ? { orderId: '403-1' } : {}) }] };
  }),
};
const compareAmazonRows = vi.fn(async () => { log.push('COMPARE'); return { rows: [] }; });
vi.mock('../db/index.js', async (importOriginal) => ({
  ...(await importOriginal()),
  isDbConfigured: async () => true,
  getPool: () => ({ connect: async () => client, query: async () => ({ rows: [] }) }),
}));
vi.mock('../routes/amazonUpload.js', async (importOriginal) => ({ ...(await importOriginal()), compareAmazonRows }));

const { default: dataRouter } = await import('../routes/data.js');

describe('order drawer, settlement-only Amazon order', () => {
  let server;
  beforeAll(async () => {
    const app = express();
    app.use('/api', dataRouter);
    await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  });
  afterAll(() => server?.close());

  it('prices the statement inside the drawer snapshot', async () => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/order/403-1`);
    expect(res.status).toBe(200);
    expect(compareAmazonRows).toHaveBeenCalledWith(client, { order_id: '403-1', seller_account: 'default' });
    expect(log.indexOf('COMPARE')).toBeGreaterThan(log.indexOf('BEGIN'));
    expect(log.indexOf('COMPARE')).toBeLessThan(log.indexOf('COMMIT'));
  });
});
