import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';

vi.mock('../db/index.js', () => ({
  isDbConfigured: async () => false,
  getPool: () => { throw new Error('the compare endpoint must not read the database'); },
}));

vi.mock('../services/rateCard.js', async importOriginal => ({
  ...(await importOriginal()),
  getRateCard: vi.fn(async (marketplace = 'flipkart') => ({ marketplace })),
  calculateFees: vi.fn((rateCard, params) => ({ card: rateCard.marketplace, category: params.category })),
}));

const { default: router } = await import('../routes/rateCard.js');
const { getRateCard } = await import('../services/rateCard.js');

async function compare(baseUrl, body) {
  return fetch(`${baseUrl}/api/rate-card/compare`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('POST /api/rate-card/compare', () => {
  let server;
  let baseUrl;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/rate-card', router);
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(() => new Promise(resolve => server.close(resolve)));

  it('prices the Shopsy side from the Shopsy rate card, not from the Flipkart card', async () => {
    const res = await compare(baseUrl, { category: 'kurta', price: 500 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      flipkart: { card: 'flipkart', category: 'kurta' },
      shopsy: { card: 'shopsy', category: 'shopsy_kurta' },
    });
    expect(getRateCard).toHaveBeenCalledWith('shopsy');
  });

  it('keeps a category that already carries the Shopsy prefix', async () => {
    const res = await compare(baseUrl, { category: 'shopsy_sari', price: 900 });
    expect((await res.json()).shopsy).toEqual({ card: 'shopsy', category: 'shopsy_sari' });
  });
});
