import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const query = vi.hoisted(() => vi.fn(async sql => ({
  rows: [{ id: 1, event_type: 'test', status: /INSERT/.test(sql) ? 'skipped' : 'accepted' }],
})));
vi.mock('../db/index.js', () => ({ getPool: () => ({ query }), isDbConfigured: async () => true }));

const { default: router } = await import('../routes/rateCard.js');

let server;
let base;
beforeAll(async () => {
  vi.stubEnv('RESEND_API_KEY', '');
  const app = express();
  app.use((req, _res, next) => { req.user = { email: 'a@example.test', role: req.headers['x-role'] }; next(); });
  app.use(router);
  server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => { server.close(); vi.unstubAllEnvs(); });

describe('rate-card email status', () => {
  it('answers in the shape the Rate Cards panel reads, to admins only', async () => {
    const status = await (await fetch(`${base}/notifications`, { headers: { 'x-role': 'admin' } })).json();
    expect(status.configured).toBe(false);
    expect(status.missing).toContain('RESEND_API_KEY');
    expect(status.events).toHaveLength(1);
    expect((await fetch(`${base}/notifications`, { headers: { 'x-role': 'viewer' } })).status).toBe(403);
  });

  it('runs the real delivery test and reports its outcome', async () => {
    const result = await (await fetch(`${base}/notifications/test`, { method: 'POST', headers: { 'x-role': 'admin' } })).json();
    expect(result.event.status).toBe('skipped');
  });
});
