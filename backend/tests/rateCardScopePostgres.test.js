// A new rate period replaces only the same brand, fulfilment or weight band. Grouping by category alone
// called other brands' current rows "overlapping" and the page's buttons ended them. Runs only against
// the loopback ratecard_fixture database (RATECARD_TEST_DATABASE_URL), in an isolated schema.
import express from 'express';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ pool: null }));
vi.mock('../db/index.js', async (importOriginal) => ({
  ...(await importOriginal()),
  isDbConfigured: async () => true,
  getPool: () => db.pool,
}));

const { default: rateCardRouter } = await import('../routes/rateCard.js');

const url = process.env.RATECARD_TEST_DATABASE_URL;

const BASE = `id BIGSERIAL PRIMARY KEY, category TEXT NOT NULL, start_date DATE, end_date DATE, updated_at TIMESTAMPTZ DEFAULT NOW(),
  marketplace TEXT NOT NULL DEFAULT 'flipkart', seller_account TEXT NOT NULL DEFAULT 'default',
  price_min NUMERIC(12,2) DEFAULT 0, price_max NUMERIC(12,2) DEFAULT 999999`;
// Column defaults as the dimensional migration leaves them.
const DIMENSIONS = `weight_min NUMERIC(10,3) DEFAULT 0, weight_max NUMERIC(10,3) DEFAULT 999999,
  base_weight NUMERIC(10,3) DEFAULT 0, increment_weight NUMERIC(10,3) DEFAULT 0,
  local_fee NUMERIC(10,2) DEFAULT 0, zonal_fee NUMERIC(10,2) DEFAULT 0, national_fee NUMERIC(10,2) DEFAULT 0,
  local_additional_fee NUMERIC(10,2) DEFAULT 0, zonal_additional_fee NUMERIC(10,2) DEFAULT 0,
  national_additional_fee NUMERIC(10,2) DEFAULT 0`;

describe.skipIf(!url)('rate periods are replaced per brand, fulfilment and weight band (PostgreSQL)', () => {
  let admin, schema, server, base;

  beforeAll(async () => {
    const target = new URL(url);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) || target.pathname !== '/ratecard_fixture') {
      throw new Error('Integration tests require an isolated loopback ratecard_fixture database.');
    }
    schema = `rcscope_${randomUUID().replaceAll('-', '')}`;
    admin = new Pool({ connectionString: url });
    await admin.query(`CREATE SCHEMA ${schema}`);
    db.pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await db.pool.query(`CREATE TABLE rc_commission (${BASE}, brand_name TEXT, rate NUMERIC(8,6) NOT NULL DEFAULT 0)`);
    await db.pool.query(`CREATE TABLE rc_pick_pack (${BASE}, fulfilment_type TEXT NOT NULL DEFAULT 'ALL',
      rate NUMERIC(10,2) NOT NULL DEFAULT 0, price_scope TEXT DEFAULT 'range', ${DIMENSIONS})`);
    await db.pool.query(`CREATE TABLE rc_reverse_shipping (${BASE}, weight_slab TEXT, ${DIMENSIONS})`);
    const app = express();
    app.use(express.json());
    app.use('/api/rate-card', rateCardRouter);
    server = app.listen(0);
    await new Promise(resolve => server.once('listening', resolve));
    base = `http://127.0.0.1:${server.address().port}/api/rate-card/config`;
  });

  beforeEach(() => db.pool.query('TRUNCATE rc_commission, rc_pick_pack, rc_reverse_shipping'));

  afterAll(async () => {
    server?.close();
    await db.pool?.end().catch(() => {});
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await admin?.end().catch(() => {});
  });

  const post = async (path, body) => {
    const response = await fetch(`${base}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ marketplace: 'flipkart', seller_account: 'default', category: 'ethnic_set', ...body }),
    });
    const data = await response.json();
    expect(response.status, data.error).toBe(200);
    return data;
  };
  const insert = async (table, row) => {
    const full = { category: 'ethnic_set', ...row };
    const cols = Object.keys(full);
    const { rows } = await db.pool.query(
      `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
      cols.map(c => full[c]),
    );
    return rows[0].id;
  };
  // Sorted here: the database's collation orders punctuation differently from machine to machine.
  const state = async (table, extra) => (await db.pool.query(
    `SELECT ${extra} AS k, TO_CHAR(start_date, 'MM-DD') AS s, TO_CHAR(end_date, 'MM-DD') AS e FROM ${table}`,
  )).rows.map(r => `${r.k} ${r.s}..${r.e || ''}`).sort();

  it('a later period for one brand leaves every other brand running', async () => {
    await insert('rc_commission', { brand_name: 'Youthnic', start_date: '2026-12-09', rate: 0.1 });
    await insert('rc_commission', { brand_name: 'SZN', start_date: '2026-12-09', rate: 0.11 });

    const saved = await post('/commission/save-period', {
      start_date: '2026-12-16', auto_close: true, rows: [{ brand_name: 'SZN', rate: 0.1289 }],
    });
    expect(saved.closed.rows).toBe(1);
    const after = ['SZN 12-09..12-15', 'SZN 12-16..', 'Youthnic 12-09..'];
    expect(await state('rc_commission', 'brand_name')).toEqual(after);
    expect((await post('/commission/auto-close-superseded', {})).closedRows).toBe(0);
    expect(await state('rc_commission', 'brand_name')).toEqual(after);

    // A real overlap of one brand is still closed, and only that brand.
    await insert('rc_commission', { brand_name: 'Youthnic', start_date: '2026-12-20', rate: 0.12 });
    expect((await post('/commission/auto-close-superseded', {})).closedRows).toBe(1);
    expect(await state('rc_commission', 'brand_name'))
      .toEqual(['SZN 12-09..12-15', 'SZN 12-16..', 'Youthnic 12-09..12-19', 'Youthnic 12-20..']);
  });

  it('a new rate for one price band leaves the other bands of that brand running', async () => {
    await insert('rc_commission', { brand_name: 'SZN', start_date: '2026-12-09', price_min: 10000, price_max: 10000000, rate: 0 });
    await insert('rc_commission', { brand_name: 'SZN', start_date: '2026-12-16', price_min: 1, price_max: 9999, rate: 0.1289 });
    expect((await post('/commission/auto-close-superseded', {})).closedRows).toBe(0);

    const saved = await post('/commission/save-period', {
      start_date: '2026-12-20', auto_close: true, rows: [{ brand_name: 'SZN', price_min: 1, price_max: 9999, rate: 0.13 }],
    });
    expect(saved.closed).toMatchObject({ rows: 1, period_starts: ['2026-12-16'] });
    expect(await state('rc_commission', 'price_min::int')).toEqual(['1 12-16..12-19', '1 12-20..', '10000 12-09..']);
  });

  it('keeps a row a new period only partly covers, and ends it when the bands together cover it', async () => {
    await insert('rc_commission', { brand_name: 'SZN', start_date: '2026-12-09', rate: 0.1 });

    const partly = await post('/commission/save-period', {
      start_date: '2026-12-16', auto_close: true, rows: [{ brand_name: 'SZN', price_min: 0, price_max: 500, rate: 0.12 }],
    });
    expect(partly.closed.rows).toBe(0);
    expect((await post('/commission/auto-close-superseded', {})).closedRows).toBe(0);

    await post('/commission/save-period', {
      start_date: '2026-12-20', rows: [{ brand_name: 'SZN', price_max: 500, rate: 0.13 }, { brand_name: 'SZN', price_min: 501, rate: 0.14 }],
    });
    // The 0-500 row of 16 December and the all-price row of 9 December are both covered from the 20th.
    expect((await post('/commission/auto-close-superseded', {})).closedRows).toBe(2);
    expect(await state('rc_commission', 'price_max::int'))
      .toEqual(['500 12-16..12-19', '500 12-20..', '999999 12-09..12-19', '999999 12-20..']);
  });

  it('saving one brand with the same dates keeps the other brands rows, and close-period closes only given ids', async () => {
    await insert('rc_commission', { brand_name: 'Youthnic', start_date: '2026-12-09', rate: 0.1 });
    await post('/commission/save-period', { start_date: '2026-12-09', rows: [{ brand_name: 'SZN', rate: 0.11 }] });
    expect(await state('rc_commission', 'brand_name')).toEqual(['SZN 12-09..', 'Youthnic 12-09..']);

    const { rows: [szn] } = await db.pool.query(`SELECT id FROM rc_commission WHERE brand_name = 'SZN'`);
    await post('/commission/close-period', { start_date: '2026-12-09', close_on: '2026-12-15', ids: [szn.id] });
    expect(await state('rc_commission', 'brand_name')).toEqual(['SZN 12-09..12-15', 'Youthnic 12-09..']);
  });

  it('a hand-entered pick and pack fee covers every weight band and is priced, not zero', async () => {
    const band = { fulfilment_type: 'FBF', start_date: '2026-12-09', rate: 15 };
    await insert('rc_pick_pack', { ...band, weight_min: 0, weight_max: 1 });
    await insert('rc_pick_pack', { ...band, weight_min: 1, weight_max: 50000 });

    await post('/pick_pack/save-period', { start_date: '2026-12-16', auto_close: true, rows: [{ fulfilment_type: 'FBF', rate: 18 }] });

    const { rows } = await db.pool.query(
      `SELECT weight_min::float8 AS wmin, TO_CHAR(end_date, 'MM-DD') AS e, local_fee::float8 AS local, national_fee::float8 AS national
         FROM rc_pick_pack ORDER BY start_date, weight_min`);
    expect(rows.map(r => r.e)).toEqual(['12-15', '12-15', null]);
    expect(rows[2]).toMatchObject({ wmin: null, local: 18, national: 18 });
  });

  it('editing a weight-banded period keeps its bands', async () => {
    const band = { fulfilment_type: 'FBF', start_date: '2026-12-09', rate: 15 };
    const ids = [
      await insert('rc_pick_pack', { ...band, weight_min: 0, weight_max: 1 }),
      await insert('rc_pick_pack', { ...band, weight_min: 1, weight_max: 50000 }),
    ];
    const read = await (await fetch(`${base}/pick_pack?marketplace=flipkart&seller_account=default`)).json();

    await post('/pick_pack/save-period', { start_date: '2026-12-09', replaceIds: ids, rows: read.rows.map(r => ({ ...r, rate: 20 })) });

    const { rows } = await db.pool.query(
      `SELECT weight_min::float8 AS wmin, weight_max::float8 AS wmax, rate::float8 AS rate, local_fee::float8 AS local FROM rc_pick_pack ORDER BY weight_min`);
    expect(rows).toEqual([{ wmin: 0, wmax: 1, rate: 20, local: 20 }, { wmin: 1, wmax: 50000, rate: 20, local: 20 }]);
  });

  it('auto-close ends banded pick and pack rows that a later row with no band replaces', async () => {
    const band = { fulfilment_type: 'FBF', rate: 15 };
    await insert('rc_pick_pack', { ...band, start_date: '2026-12-09', weight_min: 0, weight_max: 1 });
    await insert('rc_pick_pack', { ...band, start_date: '2026-12-09', weight_min: 1, weight_max: 50000 });
    await insert('rc_pick_pack', { ...band, start_date: '2026-12-16' });

    expect((await post('/pick_pack/auto-close-superseded', {})).closedRows).toBe(2);
    expect(await state('rc_pick_pack', 'fulfilment_type')).toEqual(['FBF 12-09..12-15', 'FBF 12-09..12-15', 'FBF 12-16..']);
  });

  it('saving a pick and pack row that carries its own zone fees keeps them', async () => {
    await post('/pick_pack/save-period', {
      start_date: '2026-12-09', rows: [{ fulfilment_type: 'FBF', rate: 15, local_fee: 12, zonal_fee: 15, national_fee: 20 }],
    });
    const { rows } = await db.pool.query('SELECT local_fee::float8 AS l, zonal_fee::float8 AS z, national_fee::float8 AS n FROM rc_pick_pack');
    expect(rows).toEqual([{ l: 12, z: 15, n: 20 }]);
  });

  it('a reverse shipping slab replaces the same slab however it is spelled, and no other', async () => {
    await insert('rc_reverse_shipping', { weight_slab: '0kg-0.5kg', start_date: '2026-12-09', weight_min: 0, weight_max: 0.5 });
    await insert('rc_reverse_shipping', { weight_slab: '0.5kg-1kg', start_date: '2026-12-09', weight_min: 0.5, weight_max: 1 });

    await post('/reverse_shipping/save-period', {
      start_date: '2026-12-16', auto_close: true, rows: [{ weight_slab: '0–0.5 kg', local_fee: 60, zonal_fee: 70, national_fee: 80 }],
    });
    expect(await state('rc_reverse_shipping', `REPLACE(REPLACE(weight_slab, 'kg', ''), ' ', '')`))
      .toEqual(['0-0.5 12-09..12-15', '0.5-1 12-09..', '0–0.5 12-16..']);
  });
});
