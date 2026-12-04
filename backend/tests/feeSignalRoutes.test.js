import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rateCardAccessGuard } from '../utils/authMiddleware.js';

const state = vi.hoisted(() => ({ query: null }));
vi.mock('../db/index.js', () => ({ isDbConfigured: async () => true, getPool: () => ({ query: (...args) => state.query(...args) }) }));

const { default: rateCardRouter } = await import('../routes/rateCard.js');

let server;
let base;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { email: 'admin@example.com', role: 'admin' }; next(); });
  app.use('/api/rate-card', rateCardRouter);
  server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}/api/rate-card`;
});
afterAll(() => new Promise(resolve => server.close(resolve)));
beforeEach(() => { state.query = vi.fn(async () => ({ rows: [] })); });

describe('fee-signal routes', () => {
  it('lists signals filtered by status', async () => {
    state.query.mockResolvedValueOnce({ rows: [{ id: '1', label: 'Penalties', status: 'open' }] });
    const res = await fetch(`${base}/fee-signals?status=open`);
    expect(res.status).toBe(200);
    expect((await res.json()).signals).toEqual([expect.objectContaining({ label: 'Penalties' })]);
    expect(state.query.mock.calls[0][1]).toContain('open');
  });

  it.each(['0', '-3', 'abc', '1.5', '99999999999999999999'])('refuses id %s with 400 and no query', async id => {
    const res = await fetch(`${base}/fee-signals/${id}/acknowledge`, { method: 'POST' });
    expect(res.status).toBe(400);
    expect(state.query).not.toHaveBeenCalled();
  });

  it('answers 404 for an unknown id and acknowledges a known one as the signed-in admin', async () => {
    expect((await fetch(`${base}/fee-signals/77/acknowledge`, { method: 'POST' })).status).toBe(404);
    state.query.mockResolvedValueOnce({ rows: [{ id: '78', status: 'acknowledged', acknowledged_by: 'admin@example.com' }] });
    const res = await fetch(`${base}/fee-signals/78/acknowledge`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect((await res.json()).signal.status).toBe('acknowledged');
    expect(state.query.mock.calls.at(-1)[1]).toEqual(['78', 'admin@example.com']);
  });

  it('only an admin may acknowledge; anyone signed in may read', () => {
    const status = (method, path, role) => {
      let code = 200;
      rateCardAccessGuard({ method, path, user: { role } }, { status(c) { code = c; return this; }, json() { return this; } }, () => {});
      return code;
    };
    expect(status('POST', '/fee-signals/1/acknowledge', 'operator')).toBe(403);
    expect(status('GET', '/fee-signals', 'viewer')).toBe(200);
  });
});
