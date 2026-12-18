// rc_myntra_logistics_fee migration (2026.12.myntra-logistics-fees-1):
// additive, idempotent, account-isolated, and readable through the real
// loadFromDb loader. Runs only against the loopback ratecard_fixture
// database (RATECARD_TEST_DATABASE_URL), in an isolated schema.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { randomUUID } from 'node:crypto';

const db = vi.hoisted(() => ({ client: null }));
vi.mock('../db/index.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getPool: () => db.client,
}));

const { ensureMyntraLogisticsSchema, ensureMyntraLogisticsZoneSchema, ensureRateCardLoaderColumns } = await import('../db/initDb.js');
const { loadFromDb, seedMyntraLogisticsToDb } = await import('../services/rateCard.js');
const { normalizeMyntraLogisticsRows } = await import('../services/myntraLogisticsRates.js');

const url = process.env.RATECARD_TEST_DATABASE_URL;

const OLD_RC_TABLES = [
  `CREATE TABLE rc_commission (id SERIAL PRIMARY KEY, category TEXT NOT NULL, start_date DATE, end_date DATE, price_min NUMERIC(12,2) DEFAULT 0, price_max NUMERIC(12,2) DEFAULT 999999, rate NUMERIC(8,6) NOT NULL DEFAULT 0)`,
  `CREATE TABLE rc_fixed_fee (id SERIAL PRIMARY KEY, category TEXT NOT NULL, start_date DATE, end_date DATE, price_min NUMERIC(12,2) DEFAULT 0, price_max NUMERIC(12,2) DEFAULT 999999, rate NUMERIC(10,2) NOT NULL DEFAULT 0)`,
  `CREATE TABLE rc_collection_fee (id SERIAL PRIMARY KEY, category TEXT NOT NULL, start_date DATE, end_date DATE, price_min NUMERIC(12,2) DEFAULT 0, price_max NUMERIC(12,2) DEFAULT 999999, prepaid NUMERIC(8,6) DEFAULT 0, postpaid NUMERIC(8,6) DEFAULT 0)`,
  `CREATE TABLE rc_pick_pack (id SERIAL PRIMARY KEY, category TEXT NOT NULL, start_date DATE, end_date DATE, price_min NUMERIC(12,2) DEFAULT 0, price_max NUMERIC(12,2) DEFAULT 999999, rate NUMERIC(10,2) NOT NULL DEFAULT 0)`,
  `CREATE TABLE rc_reverse_shipping (id SERIAL PRIMARY KEY, category TEXT NOT NULL, start_date DATE, end_date DATE, weight_slab TEXT, local_fee NUMERIC(10,2) DEFAULT 0, zonal_fee NUMERIC(10,2) DEFAULT 0, national_fee NUMERIC(10,2) DEFAULT 0)`,
  `CREATE TABLE rc_franchise_fee (id SERIAL PRIMARY KEY, category TEXT NOT NULL, start_date DATE, end_date DATE, price_min NUMERIC(12,2) DEFAULT 0, price_max NUMERIC(12,2) DEFAULT 999999, rate NUMERIC(10,2) NOT NULL DEFAULT 0)`,
];

const insertRow = (client, r) => client.query(
  `INSERT INTO rc_myntra_logistics_fee
     (marketplace, seller_account, fee_family, level_label, level_min, level_max, is_fallback, zone, amount, start_date, end_date, source_title, source_page, source_checksum, conditions)
   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
  [r.marketplace, r.sellerAccount, r.feeFamily, r.levelLabel, r.levelMin, r.levelMax, r.isFallback, r.zone, r.amount, r.startDate, r.endDate, r.sourceTitle, r.sourcePage, r.sourceChecksum, r.conditions],
);

describe.skipIf(!url)('Myntra logistics fee schema (PostgreSQL)', () => {
  let pool, client, scoped, schema;

  beforeAll(async () => {
    const target = new URL(url);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) || target.pathname !== '/ratecard_fixture') {
      throw new Error('Integration tests require an isolated loopback ratecard_fixture database.');
    }
    pool = new Pool({ connectionString: url });
    schema = `mynlog_${randomUUID().replaceAll('-', '')}`;
    await pool.query(`CREATE SCHEMA ${schema}`);
    const withPath = async () => {
      const c = await pool.connect();
      await c.query(`SET search_path TO ${schema}`);
      return c;
    };
    scoped = {
      connect: withPath,
      query: async (...args) => {
        const c = await withPath();
        try { return await c.query(...args); } finally { c.release(); }
      },
    };
    client = await withPath();
    db.client = client;
    await client.query('CREATE TABLE schema_version (id SERIAL PRIMARY KEY, version TEXT NOT NULL UNIQUE, applied_at TIMESTAMPTZ DEFAULT NOW())');
    for (const ddl of OLD_RC_TABLES) await client.query(ddl);
    await ensureRateCardLoaderColumns(client);
  });

  afterAll(async () => {
    if (client) client.release();
    if (pool) {
      if (schema) await pool.query(`DROP SCHEMA ${schema} CASCADE`).catch(() => {});
      await pool.end().catch(() => {});
    }
  });

  it('applies idempotently and records its version once', async () => {
    await expect(ensureMyntraLogisticsSchema(scoped)).resolves.toBe(true);
    await expect(ensureMyntraLogisticsSchema(scoped)).resolves.toBe(true);
    const { rows } = await client.query(
      `SELECT version FROM schema_version WHERE version = '2026.12.myntra-logistics-fees-1'`,
    );
    expect(rows).toHaveLength(1);
  });

  it('stores VB and EJ rows separately and enforces the active identity', async () => {
    const vb = normalizeMyntraLogisticsRows({
      sellerAccount: 'myntra_vb', verifiedSellerId: '10708', effectiveFrom: '2026-04-13', effectiveTo: null,
      sourceTitle: 'Logistics & Other Charges Rate Card', sourcePage: 1, sourceChecksum: 'vb-sample',
      reverse: [{ level: 'Level 1', L: 106, Z: 127, N: 182 }],
    }).rows;
    const ej = normalizeMyntraLogisticsRows({
      sellerAccount: 'myntra_ej', verifiedSellerId: '45833', effectiveFrom: '2026-04-13', effectiveTo: null,
      sourceTitle: 'Logistics & Other Charges Rate Card', sourcePage: 1, sourceChecksum: 'ej-sample',
      reverse: [{ level: 'Level 1', L: 200, Z: 210, N: 220 }],
    }).rows;
    for (const r of [...vb, ...ej]) await insertRow(client, r);

    const vbRows = await client.query(`SELECT amount FROM rc_myntra_logistics_fee WHERE seller_account = 'myntra_vb' AND zone = 'Z'`);
    expect(vbRows.rows).toEqual([{ amount: '127.00' }]);
    const ejRows = await client.query(`SELECT amount FROM rc_myntra_logistics_fee WHERE seller_account = 'myntra_ej' AND zone = 'Z'`);
    expect(ejRows.rows).toEqual([{ amount: '210.00' }]);

    await expect(insertRow(client, vb[0])).rejects.toThrow(/Overlapping Myntra logistics period|duplicate key|unique/i);
    await expect(client.query(
      `INSERT INTO rc_myntra_logistics_fee (seller_account, fee_family, level_label, zone, amount) VALUES ('myntra_vb','reverse','Level 9','X',10)`,
    )).rejects.toThrow(/check constraint/i);
    await expect(client.query(
      `INSERT INTO rc_myntra_logistics_fee (seller_account, fee_family, level_label, zone, amount) VALUES ('myntra_vb','bogus_family','Level 9','L',10)`,
    )).rejects.toThrow(/check constraint/i);
    // Overlapping effective periods are rejected by trigger, and
    // closed-period duplicates by the identity+period unique index, so
    // historical pricing can never be ambiguous. (Pricing still resolves
    // a legacy overlap deterministically by latest start — unit-tested.)
    const closed = { ...vb[0], sellerAccount: 'myntra_ej', startDate: '2026-05-01', endDate: '2026-05-31' };
    await expect(insertRow(client, closed)).rejects.toThrow(/Overlapping Myntra logistics period/);
    await expect(client.query(
      `INSERT INTO rc_myntra_logistics_fee (seller_account, fee_family, level_label, level_min, level_max, is_fallback, zone, amount) VALUES ('myntra_vb','reverse','Level 9',9,9,true,'L',10)`,
    )).rejects.toThrow(/check constraint/i);
    await expect(client.query(
      `INSERT INTO rc_myntra_logistics_fee (seller_account, fee_family, level_label, level_min, level_max, zone, amount) VALUES ('myntra_vb','collection','Level 1',1,1,'L',10)`,
    )).rejects.toThrow(/check constraint/i);
    await expect(client.query(
      `INSERT INTO rc_myntra_logistics_fee (seller_account, fee_family, level_label, level_min, level_max, zone, amount, start_date) VALUES ('myntra_vb','reverse','Level 3-8',3,8,NULL,10,'2026-06-01')`,
    )).rejects.toThrow(/check constraint/i);
    await expect(client.query(
      `INSERT INTO rc_myntra_logistics_fee (seller_account, fee_family, level_label, level_min, level_max, zone, amount, start_date) VALUES ('myntra_vb','pick_pack','Level 1',1,1,'L',10,'2026-06-01')`,
    )).rejects.toThrow(/check constraint/i);
    await expect(client.query(
      `INSERT INTO rc_myntra_logistics_fee (seller_account, fee_family, level_label, level_min, level_max, zone, amount, start_date) VALUES ('myntra_vb','reverse','Level 1-5',1,5,'L',10,'2026-06-01')`,
    )).rejects.toThrow(/Overlapping Myntra logistics period/);
    // Disjoint periods with an open (NULL) start are not overlaps: a row
    // ending 2026-04-12 sits beside the EJ row effective 2026-04-13 onward.
    const openStart = { ...vb[0], sellerAccount: 'myntra_ej', startDate: null, endDate: '2026-04-12' };
    await expect(insertRow(client, openStart)).resolves.toMatchObject({ rowCount: 1 });
    // An open-start row that does reach into the existing period still
    // overlaps and is rejected.
    const openStartOverlap = { ...vb[0], sellerAccount: 'myntra_ej', startDate: null, endDate: '2026-05-01' };
    await expect(insertRow(client, openStartOverlap)).rejects.toThrow(/Overlapping Myntra logistics period/);
  });

  it('loadFromDb returns the account-scoped logistics rows', async () => {
    const card = await loadFromDb('myntra', 'myntra_vb');
    expect(card.myntraLogisticsFees).toHaveLength(3);
    expect(card.myntraLogisticsFees.find(r => r.zone === 'Z')).toMatchObject({
      feeFamily: 'reverse', levelLabel: 'Level 1', levelMin: 1, levelMax: 1, isFallback: false, amount: 127,
    });
    const ejCard = await loadFromDb('myntra', 'myntra_ej');
    expect(ejCard.myntraLogisticsFees.find(r => r.zone === 'Z')?.amount).toBe(210);
  });

  it('seedMyntraLogisticsToDb writes a verified card atomically and rejects re-seeding its period', async () => {
    const input = {
      sellerAccount: 'myntra_vb', verifiedSellerId: '10708', effectiveFrom: '2026-04-13', effectiveTo: null,
      sourceTitle: 'Logistics & Other Charges Rate Card', sourcePage: 1, sourceChecksum: 'seed-sample',
      pickPack: [{ level: 'Level 3', amount: 25 }],
    };
    await expect(seedMyntraLogisticsToDb(input, scoped)).resolves.toMatchObject({ sellerAccount: 'myntra_vb', inserted: 1 });
    const card = await loadFromDb('myntra', 'myntra_vb');
    expect(card.myntraLogisticsFees).toContainEqual(expect.objectContaining({ feeFamily: 'pick_pack', levelLabel: 'Level 3', amount: 25 }));
    // Re-seeding the same period is a conflict: nothing extra is written.
    await expect(seedMyntraLogisticsToDb(input, scoped)).rejects.toMatchObject({ status: 409 });
    const after = await loadFromDb('myntra', 'myntra_vb');
    expect(after.myntraLogisticsFees.filter(r => r.feeFamily === 'pick_pack' && r.levelLabel === 'Level 3')).toHaveLength(1);
    // A VB seed never lands on the EJ account.
    const ej = await loadFromDb('myntra', 'myntra_ej');
    expect(ej.myntraLogisticsFees.some(r => r.feeFamily === 'pick_pack')).toBe(false);
  });

  it('zone migration lets unzoned air/recall/iwit seed while zoned families stay zoned', async () => {
    await expect(ensureMyntraLogisticsZoneSchema(scoped)).resolves.toBe(true);
    await expect(ensureMyntraLogisticsZoneSchema(scoped)).resolves.toBe(true);
    // The real portal card prints air, recall and IWIT without zones (like
    // pick_pack) and SJIT incentive with zones; seeding that shape must not
    // trip rc_myntra_logistics_zone_ok.
    await expect(seedMyntraLogisticsToDb({
      sellerAccount: 'myntra_vb', verifiedSellerId: '10708', effectiveFrom: '2027-01-01', effectiveTo: null,
      sourceTitle: 'Logistics & Other Charges Rate Card', sourcePage: 1, sourceChecksum: 'zone-sample',
      air: [{ level: 'Level 2', amount: 55 }],
      recall: [{ level: 'Level 2', amount: 12 }],
      iwit: [{ level: 'Level 2', amount: 3 }],
      sjitIncentive: [{ level: 'Level 2', L: 5, Z: 6, N: 7 }],
    }, scoped)).resolves.toMatchObject({ inserted: 6 });
    await expect(client.query(
      `INSERT INTO rc_myntra_logistics_fee (seller_account, fee_family, level_label, level_min, level_max, zone, amount, start_date) VALUES ('myntra_vb','air','Level 5',5,5,'L',10,'2027-01-01')`,
    )).rejects.toThrow(/check constraint/i);
    await expect(client.query(
      `INSERT INTO rc_myntra_logistics_fee (seller_account, fee_family, level_label, level_min, level_max, zone, amount, start_date) VALUES ('myntra_vb','sjit_incentive','Level 5',5,5,NULL,10,'2027-01-01')`,
    )).rejects.toThrow(/check constraint/i);
  });
});
