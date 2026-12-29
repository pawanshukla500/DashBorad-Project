// The warmer runs the real Profit & Loss route on PostgreSQL, and a visitor's request then reads its answer.
// Needs RATECARD_TEST_DATABASE_URL (loopback fixture database); works in a database of its own, dropped afterwards.
import { randomUUID } from 'node:crypto';
import express from 'express';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const url = process.env.RATECARD_TEST_DATABASE_URL;

describe.skipIf(!url)('report warmer (PostgreSQL)', () => {
  const name = `warm_${randomUUID().replaceAll('-', '')}`;
  let admin, db, server, warmer;

  beforeAll(async () => {
    const target = new URL(url);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) || target.pathname !== '/ratecard_fixture') {
      throw new Error('Integration tests require an isolated loopback ratecard_fixture database.');
    }
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    target.pathname = `/${name}`;
    vi.stubEnv('DATABASE_URL', target.href);
    vi.stubEnv('PG_SSL', 'false');
    vi.stubEnv('RUN_SCHEMA_MIGRATIONS', 'true');
    vi.stubEnv('REDIS_DATABASE_URL', '');
    db = await import('../db/index.js');
    const { initDb } = await import('../db/initDb.js');
    await initDb();
    await db.getPool().query(`INSERT INTO orders (marketplace, order_id, order_item_id, sku, order_date, final_invoice_amount)
      VALUES ('flipkart', 'ORDER-1', 'ITEM-1', 'SKU-1', '2026-12-01', 500)`);
    const { buildStore, ORDER_FACTS } = await import('../services/reportStore.js');
    await buildStore(db.getPool(), ORDER_FACTS);

    const dataRoutes = (await import('../routes/data.js')).default;
    const app = express();
    app.use('/api', dataRoutes);
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const { startReportWarmer } = await import('../services/reportWarmer.js');
    warmer = startReportWarmer(db.getPool(), dataRoutes, { intervalMs: 3_600_000 });
  });

  afterAll(async () => {
    warmer?.stop();
    server?.close();
    await db?.getPool().end();
    vi.unstubAllEnvs();
    await admin?.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin?.end();
  });

  it('computes the default report before anyone asks for it', async () => {
    const log = vi.spyOn(console, 'log');
    const computed = () => log.mock.calls.some(([line]) => String(line).startsWith('[report warm] /profit-analysis'));
    // PostgreSQL publishes its write counters a moment after the writes, so the data takes a few looks to be quiet.
    for (let look = 0; look < 20 && !computed(); look += 1) {
      await new Promise(resolve => setTimeout(resolve, 1_600));
      await warmer.tick();
    }
    expect(computed()).toBe(true);
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/profit-analysis?groupBy=month`);
    expect(response.headers.get('x-report-cache')).toBe('HIT');
    expect((await response.json()).summary.totalOrders).toBe(1);
    log.mockRestore();
  }, 60_000);

  it('does not run the slow live report when the stored rows cannot be trusted', async () => {
    const { invalidateReportCache } = await import('../services/reportCache.js');
    await db.getPool().query('ALTER TABLE orders DISABLE TRIGGER report_mark_order_facts');
    invalidateReportCache();
    const log = vi.spyOn(console, 'log');
    for (let look = 0; look < 3; look += 1) {
      await new Promise(resolve => setTimeout(resolve, 1_600));
      await warmer.tick();
    }
    expect(log.mock.calls.some(([line]) => String(line).startsWith('[report warm]'))).toBe(false);
    log.mockRestore();
  }, 60_000);
});
