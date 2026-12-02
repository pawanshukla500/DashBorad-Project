import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Both APIs that create accounts must refuse ids the Rate Cards URL parser
// (frontend/src/utils/rateCardLinks.js: no control characters, <= 256 chars)
// cannot carry back; otherwise the account is created but can never be selected.
let inserts;

vi.mock('../db/index.js', () => ({
  isDbConfigured: async () => true,
  getPool: () => ({
    query: vi.fn(async (sql, params) => {
      if (/INSERT INTO marketplace_accounts/i.test(sql)) {
        inserts.push(params);
        return { rows: [{ id: inserts.length, marketplace: params[0], account_id: params[1], display_name: params[2] }] };
      }
      return { rows: [] };
    }),
  }),
}));

vi.mock('../utils/authMiddleware.js', () => ({
  requireRole: () => (req, res, next) => {
    req.user = { role: 'admin', username: 'tester' };
    next();
  },
  requireAdmin: (req, res, next) => next(),
}));

const { default: rateCardRouter } = await import('../routes/rateCard.js');
const { default: marketplaceAccountsRouter } = await import('../routes/marketplaceAccounts.js');

let server;
let baseUrl;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/rate-card', rateCardRouter);
  app.use('/api/marketplace-accounts', marketplaceAccountsRouter);
  server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => new Promise(resolve => server.close(resolve)));

beforeEach(() => {
  inserts = [];
});

const APIS = [
  ['POST /api/rate-card/accounts', '/api/rate-card/accounts'],
  ['POST /api/marketplace-accounts', '/api/marketplace-accounts'],
];

describe.each(APIS)('%s account id validation', (_label, path) => {
  async function create(accountId) {
    const res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ marketplace: 'amazon', account_id: accountId, display_name: 'Test account' }),
    });
    return { status: res.status, body: await res.json() };
  }

  it('stores free-text ids up to 128 characters, trimmed', async () => {
    for (const accountId of ['VB Exports', 'A&B (North) / West #2', 'इंडो एरा', 'x'.repeat(128)]) {
      expect((await create(accountId)).status).toBe(200);
    }
    expect((await create('  Indo Era  ')).status).toBe(200);
    expect(inserts.map(params => params[1])).toEqual(['VB Exports', 'A&B (North) / West #2', 'इंडो एरा', 'x'.repeat(128), 'Indo Era']);
  });

  // Regression: a 300-character id was saved, but the Rate Cards link parser
  // dropped it, so clicking that account showed the default rate card.
  it('rejects ids longer than 128 characters with a 400 and saves nothing', async () => {
    for (const accountId of ['x'.repeat(129), 'x'.repeat(300)]) {
      expect(await create(accountId)).toEqual({ status: 400, body: { error: 'Account id must be 128 characters or fewer' } });
    }
    expect(inserts).toEqual([]);
  });

  it('rejects control characters with a 400 and saves nothing', async () => {
    for (const accountId of ['a\u0000b', 'line\nbreak', 'tab\there', 'del\u007f', 'c1\u0085']) {
      expect(await create(accountId)).toEqual({ status: 400, body: { error: 'Account id must not contain control characters' } });
    }
    expect(inserts).toEqual([]);
  });

  it('rejects a non-text id with a 400 and saves nothing', async () => {
    for (const accountId of [42, { id: 'x' }, ['x']]) {
      const { status, body } = await create(accountId);
      expect(status).toBe(400);
      expect(body.error).toMatch(/^Account id /);
    }
    expect(inserts).toEqual([]);
  });
});

describe('blank account ids', () => {
  it('Rate Cards "Add Account" requires an id', async () => {
    for (const account_id of [undefined, '', '   ']) {
      const res = await fetch(`${baseUrl}/api/rate-card/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ marketplace: 'amazon', account_id, display_name: 'Test account' }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Account id is required' });
    }
    expect(inserts).toEqual([]);
  });

  it('the Marketplace Accounts centre saves a blank id as "default", never as an empty id', async () => {
    for (const account_id of [undefined, '', '   ']) {
      const res = await fetch(`${baseUrl}/api/marketplace-accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ marketplace: 'amazon', account_id }),
      });
      expect(res.status).toBe(200);
    }
    expect(inserts.map(params => params[1])).toEqual(['default', 'default', 'default']);
  });
});
