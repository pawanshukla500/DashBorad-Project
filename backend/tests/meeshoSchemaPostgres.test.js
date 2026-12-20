// Meesho native import schema (2026.12.meesho-native-1): additive, idempotent, keyed per seller account.
// Runs only against the loopback ratecard_fixture database (RATECARD_TEST_DATABASE_URL), in an isolated
// schema that is dropped afterwards. All ids are synthetic.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { ensureMeeshoSchema } from '../db/initDb.js';
import { ensureMeeshoSchemaOn, MEESHO_PAYMENT_AMOUNT_COLUMNS, MEESHO_SCHEMA_VERSION } from '../db/meeshoSchema.js';

const url = process.env.RATECARD_TEST_DATABASE_URL;

const TABLES = [
  'meesho_ads_cost', 'meesho_compensation_recovery', 'meesho_import_files', 'meesho_import_jobs',
  'meesho_import_rejects', 'meesho_order_events', 'meesho_payment_postings', 'meesho_referral_payments',
  'meesho_return_events', 'meesho_source_revisions', 'meesho_suborder_rollup', 'meesho_suborders',
  'meesho_transactions',
];
const ACCOUNT = 'default';
const OTHER = 'meesho_other';
const FP = 'fp-1';

describe.skipIf(!url)('Meesho native schema (PostgreSQL)', () => {
  let pool, client, scoped, schema;

  const insert = (table, row, c = client) => {
    const cols = Object.keys(row);
    return c.query(
      `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
      Object.values(row),
    );
  };
  const failure = async promise => promise.then(() => null, error => error);
  const expectRejected = async (promise, code, constraint) => {
    const error = await failure(promise);
    expect(error, 'statement should have failed').not.toBeNull();
    expect(error.code).toBe(code);
    if (constraint) expect(error.constraint).toBe(constraint);
  };
  const suborder = (no, account = ACCOUNT) => insert('meesho_suborders', { seller_account: account, suborder_no: no, parent_order_id: no.split('_')[0] });
  const transaction = (id, date = '2026-08-03', account = ACCOUNT) => insert('meesho_transactions', { seller_account: account, transaction_id: id, payment_date: date });
  const posting = (over = {}) => insert('meesho_payment_postings', {
    seller_account: ACCOUNT, transaction_id: 'T1', suborder_no: '316000000000000001_1', payment_date: '2026-08-03',
    final_settlement_amount: '100', sale_amount: '120', sale_return_amount: '0', row_fingerprint: FP, ...over,
  });
  const count = async (table, where = 'true') => Number((await client.query(`SELECT count(*) AS n FROM ${table} WHERE ${where}`)).rows[0].n);

  beforeAll(async () => {
    const target = new URL(url);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) || target.pathname !== '/ratecard_fixture') {
      throw new Error('Integration tests require an isolated loopback ratecard_fixture database.');
    }
    pool = new Pool({ connectionString: url });
    schema = `meesho_${randomUUID().replaceAll('-', '')}`;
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
    await client.query('CREATE TABLE schema_version (id SERIAL PRIMARY KEY, version TEXT NOT NULL UNIQUE, applied_at TIMESTAMPTZ DEFAULT NOW())');
  });

  afterAll(async () => {
    if (client) client.release();
    if (pool) {
      if (schema) await pool.query(`DROP SCHEMA ${schema} CASCADE`).catch(() => {});
      await pool.end().catch(() => {});
    }
  });

  it('applies idempotently, records its version once and creates every table', async () => {
    await expect(ensureMeeshoSchema(scoped)).resolves.toBe(true);
    await expect(ensureMeeshoSchema(scoped)).resolves.toBe(true);
    await expect(ensureMeeshoSchemaOn(client)).resolves.toBeUndefined();
    const { rows } = await client.query(`SELECT version FROM schema_version WHERE version = $1`, [MEESHO_SCHEMA_VERSION]);
    expect(rows).toHaveLength(1);
    expect(MEESHO_SCHEMA_VERSION).toBe('2026.12.meesho-native-1');
    const tables = await client.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name LIKE 'meesho\\_%' ORDER BY 1`,
      [schema],
    );
    expect(tables.rows.map(r => r.table_name).sort()).toEqual([...TABLES].sort());
  });

  it('stores money as NUMERIC(20,8), percentages as NUMERIC(12,6) and never as a float', async () => {
    const floats = await client.query(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = $1 AND table_name LIKE 'meesho\\_%' AND data_type IN ('real', 'double precision')`,
      [schema],
    );
    expect(floats.rows).toEqual([]);
    const precision = async (table, column) => (await client.query(
      `SELECT numeric_precision AS p, numeric_scale AS s FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = $2 AND column_name = $3`,
      [schema, table, column],
    )).rows[0];
    for (const column of ['final_settlement_amount', 'sale_amount', 'sale_return_amount', 'listing_price_incl_tax', 'calculated_settlement', 'settlement_residual', ...MEESHO_PAYMENT_AMOUNT_COLUMNS]) {
      expect(await precision('meesho_payment_postings', column), column).toEqual({ p: 20, s: 8 });
    }
    for (const column of ['product_gst_pct', 'commission_pct', 'tds_rate_pct']) {
      expect(await precision('meesho_payment_postings', column), column).toEqual({ p: 12, s: 6 });
    }
    // The per-suborder sums carry every posting fee column, so a new fee field cannot be dropped from the rollup.
    for (const column of MEESHO_PAYMENT_AMOUNT_COLUMNS) {
      expect(await precision('meesho_suborder_rollup', column), column).toEqual({ p: 20, s: 8 });
    }
  });

  it('keeps 8 decimals and tells an absent amount (NULL) from a zero', async () => {
    await suborder('316000000000000010_1');
    await transaction('T-NUM');
    await posting({
      transaction_id: 'T-NUM', suborder_no: '316000000000000010_1',
      final_settlement_amount: '1234567890.12345678', sale_amount: '0.00000001', sale_return_amount: '-0.0',
      product_gst_pct: '5.123456', tds: '0', tcs: null,
    });
    const { rows: [row] } = await client.query(
      `SELECT final_settlement_amount, sale_amount, sale_return_amount, product_gst_pct, tds, tcs
       FROM meesho_payment_postings WHERE transaction_id = 'T-NUM'`,
    );
    expect(row).toEqual({
      final_settlement_amount: '1234567890.12345678', sale_amount: '0.00000001', sale_return_amount: '0.00000000',
      product_gst_pct: '5.123456', tds: '0.00000000', tcs: null,
    });
    // Only the reported settlement is mandatory; a blank sale/return cell stays NULL (absent, not 0).
    await expectRejected(posting({ transaction_id: 'T-NUM', suborder_no: '316000000000000010_1', final_settlement_amount: null }), '23502');
  });

  it('rejects a duplicate natural key on every table', async () => {
    await suborder('316000000000000020_1');
    await transaction('T-DUP');
    const sub = { seller_account: ACCOUNT, suborder_no: '316000000000000020_1' };
    const cases = [
      ['meesho_suborders', { seller_account: ACCOUNT, suborder_no: '316000000000000021_1' }, 'meesho_suborders_pkey'],
      ['meesho_import_jobs', { job_id: randomUUID(), dataset: 'orders', file_sha256: 'dup-pk', status: 'done' }, 'meesho_import_jobs_pkey'],
      ['meesho_order_events', { ...sub, event_key: 'ev-1', event_date: '2026-07-30', row_fingerprint: FP }, 'ux_meesho_order_events_key'],
      ['meesho_return_events', { ...sub, return_event_id: 'mre_1', return_created_date: '2026-08-02', row_fingerprint: FP }, 'ux_meesho_return_events_key'],
      ['meesho_transactions', { seller_account: ACCOUNT, transaction_id: 'T-DUP2', payment_date: '2026-08-03' }, 'meesho_transactions_pkey'],
      ['meesho_payment_postings', {
        ...sub, transaction_id: 'T-DUP', payment_date: '2026-08-03', final_settlement_amount: '1', sale_amount: '1', sale_return_amount: '0', row_fingerprint: FP,
      }, 'ux_meesho_payment_postings_key'],
      ['meesho_ads_cost', { seller_account: ACCOUNT, deduction_duration: '2026-07-01', deduction_date: '2026-07-02', campaign_id: 'C1', row_fingerprint: FP }, 'ux_meesho_ads_cost_key'],
      ['meesho_referral_payments', { seller_account: ACCOUNT, reward_id: 'R1', payment_date: '2026-07-02', row_fingerprint: FP }, 'ux_meesho_referral_payments_key'],
      ['meesho_compensation_recovery', {
        seller_account: ACCOUNT, entry_date: '2026-07-02', program_name: 'Program', reason_hash: 'h1', row_fingerprint: FP,
      }, 'ux_meesho_compensation_recovery_key'],
      ['meesho_source_revisions', { seller_account: ACCOUNT, entity: 'posting', entity_key: 'T-DUP|x', fingerprint: FP }, 'meesho_source_revisions_pkey'],
      ['meesho_suborder_rollup', { ...sub }, 'meesho_suborder_rollup_pkey'],
    ];
    for (const [table, row, constraint] of cases) {
      await insert(table, row);
      await expectRejected(insert(table, row), '23505', constraint);
    }
    // Changing any one key column makes a different row.
    await insert('meesho_ads_cost', { seller_account: ACCOUNT, deduction_duration: '2026-07-01', deduction_date: '2026-07-02', campaign_id: 'C2', row_fingerprint: FP });
    await insert('meesho_order_events', { ...sub, event_key: 'ev-2', event_date: '2026-07-31', row_fingerprint: FP });
    await suborder('316000000000000022_1');
    await posting({ transaction_id: 'T-DUP', suborder_no: '316000000000000022_1', payment_date: '2026-08-03' });
  });

  it('refuses events, postings and rollups for an identity or transaction that does not exist', async () => {
    const missing = { seller_account: ACCOUNT, suborder_no: '316000000000000099_1' };
    await expectRejected(insert('meesho_order_events', { ...missing, event_key: 'e', event_date: '2026-07-30', row_fingerprint: FP }), '23503', 'fk_meesho_order_events_suborder');
    await expectRejected(insert('meesho_return_events', { ...missing, return_event_id: 'r', return_created_date: '2026-08-02', row_fingerprint: FP }), '23503', 'fk_meesho_return_events_suborder');
    await expectRejected(insert('meesho_suborder_rollup', missing), '23503', 'fk_meesho_suborder_rollup_suborder');

    await suborder('316000000000000030_1');
    await transaction('T-FK', '2026-08-03');
    await expectRejected(posting({ transaction_id: 'T-FK', suborder_no: '316000000000000099_1' }), '23503', 'fk_meesho_payment_postings_suborder');
    await expectRejected(posting({ transaction_id: 'T-NOPE', suborder_no: '316000000000000030_1' }), '23503', 'fk_meesho_payment_postings_transaction');
    // A transaction has one payment date: the database refuses a posting that carries another one.
    await expectRejected(posting({ transaction_id: 'T-FK', suborder_no: '316000000000000030_1', payment_date: '2026-08-04' }), '23503', 'fk_meesho_payment_postings_transaction');
    await posting({ transaction_id: 'T-FK', suborder_no: '316000000000000030_1', payment_date: '2026-08-03' });
  });

  it('enforces the allowed values and positive quantities', async () => {
    const job = over => insert('meesho_import_jobs', { dataset: 'orders', file_sha256: `chk-${randomUUID()}`, ...over });
    await expectRejected(job({ dataset: 'settlements' }), '23514', 'ck_meesho_import_jobs_dataset');
    await expectRejected(job({ status: 'running' }), '23514', 'ck_meesho_import_jobs_status');
    await expectRejected(job({ percent: 101 }), '23514', 'ck_meesho_import_jobs_percent');
    for (const status of ['queued', 'processing', 'done', 'partial', 'failed', 'interrupted']) await job({ status });
    for (const dataset of ['orders', 'returns', 'payment']) await job({ dataset, status: 'done' });

    const [{ job_id: jobId }] = (await client.query(`INSERT INTO meesho_import_jobs (dataset, file_sha256, status) VALUES ('orders', $1, 'done') RETURNING job_id`, [`rej-${randomUUID()}`])).rows;
    await expectRejected(insert('meesho_import_rejects', { job_id: jobId, kind: 'skipped' }), '23514', 'ck_meesho_import_rejects_kind');
    for (const kind of ['rejected', 'conflict', 'quarantine']) await insert('meesho_import_rejects', { job_id: jobId, kind, raw: JSON.stringify({ row: 1 }) });

    await suborder('316000000000000040_1');
    const sub = { seller_account: ACCOUNT, suborder_no: '316000000000000040_1' };
    for (const quantity of [0, -1]) {
      await expectRejected(insert('meesho_order_events', { ...sub, event_key: `q${quantity}`, event_date: '2026-07-30', row_fingerprint: FP, quantity }), '23514');
      await expectRejected(insert('meesho_return_events', { ...sub, return_event_id: `q${quantity}`, return_created_date: '2026-08-02', row_fingerprint: FP, returned_qty: quantity }), '23514');
    }
    await insert('meesho_order_events', { ...sub, event_key: 'q1', event_date: '2026-07-30', row_fingerprint: FP, quantity: 5 });
    await insert('meesho_return_events', { ...sub, return_event_id: 'q1', return_created_date: '2026-08-02', row_fingerprint: FP, returned_qty: 1, awb_confidence: 'imprecise_numeric' });

    await expectRejected(
      insert('meesho_return_events', { ...sub, return_event_id: 'awb', return_created_date: '2026-08-02', row_fingerprint: FP, awb_confidence: 'probably' }),
      '23514', 'ck_meesho_return_events_awb_confidence',
    );
    await expectRejected(insert('meesho_suborder_rollup', { ...sub, settlement_class: 'refund' }), '23514', 'ck_meesho_suborder_rollup_class');
    await expectRejected(suborder('  '), '23514', 'ck_meesho_suborders_ids');
  });

  it('lets the database default the job id and keeps one live job per file', async () => {
    const sha = `live-${randomUUID()}`;
    const first = await client.query(
      `INSERT INTO meesho_import_jobs (dataset, file_sha256, file_name, file_size) VALUES ('payment', $1, 'Payment.xlsx', 6328269) RETURNING job_id, status, stage, percent, attempts, options`,
      [sha],
    );
    expect(first.rows[0].job_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(first.rows[0]).toMatchObject({ status: 'queued', stage: 'queued', percent: 0, attempts: 0, options: {} });
    await expectRejected(client.query(`UPDATE meesho_import_jobs SET options = NULL WHERE job_id = $1`, [first.rows[0].job_id]), '23502');

    const jobId = first.rows[0].job_id;
    await expectRejected(insert('meesho_import_jobs', { dataset: 'payment', file_sha256: sha }), '23505', 'ux_meesho_import_jobs_active');
    await expectRejected(insert('meesho_import_jobs', { dataset: 'payment', file_sha256: sha, status: 'processing' }), '23505', 'ux_meesho_import_jobs_active');
    // Another dataset, file or seller account is a different upload.
    await insert('meesho_import_jobs', { dataset: 'returns', file_sha256: sha });
    await insert('meesho_import_jobs', { dataset: 'payment', file_sha256: `${sha}-b` });
    await insert('meesho_import_jobs', { dataset: 'payment', file_sha256: sha, seller_account: OTHER });

    // A finished (or failed, partial, interrupted) job no longer blocks a re-upload; duplicate_of points back at it.
    for (const finished of ['done', 'failed', 'partial', 'interrupted']) {
      await client.query(`UPDATE meesho_import_jobs SET status = $2 WHERE job_id = $1`, [jobId, finished]);
      const again = await client.query(
        `INSERT INTO meesho_import_jobs (dataset, file_sha256, duplicate_of) VALUES ('payment', $1, $2) RETURNING job_id`,
        [sha, jobId],
      );
      await client.query(`UPDATE meesho_import_jobs SET status = 'done' WHERE job_id = $1`, [again.rows[0].job_id]);
    }
    expect(await count('meesho_import_jobs', `file_sha256 = '${sha}' AND dataset = 'payment' AND seller_account = '${ACCOUNT}'`)).toBe(5);
  });

  it('admits exactly one of two concurrent uploads of the same file', async () => {
    const sha = `race-${randomUUID()}`;
    const [a, b] = await Promise.all([scoped.connect(), scoped.connect()]);
    try {
      const attempt = c => c.query(`INSERT INTO meesho_import_jobs (dataset, file_sha256) VALUES ('orders', $1)`, [sha]);
      const results = await Promise.allSettled([attempt(a), attempt(b)]);
      expect(results.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(results.find(r => r.status === 'rejected').reason.code).toBe('23505');
    } finally {
      a.release();
      b.release();
    }
    expect(await count('meesho_import_jobs', `file_sha256 = '${sha}'`)).toBe(1);
  });

  it('keeps two seller accounts apart even when they share a suborder number', async () => {
    const no = '316000000000000050_1';
    await suborder(no, ACCOUNT);
    await suborder(no, OTHER);
    for (const account of [ACCOUNT, OTHER]) {
      await insert('meesho_order_events', { seller_account: account, suborder_no: no, event_key: 'same', event_date: '2026-07-30', row_fingerprint: FP });
      await insert('meesho_return_events', { seller_account: account, suborder_no: no, return_event_id: 'same', return_created_date: '2026-08-02', row_fingerprint: FP });
      await transaction('T-SHARED', '2026-08-03', account);
      await posting({ seller_account: account, transaction_id: 'T-SHARED', suborder_no: no });
      await insert('meesho_suborder_rollup', { seller_account: account, suborder_no: no });
    }
    for (const table of ['meesho_suborders', 'meesho_order_events', 'meesho_return_events', 'meesho_transactions', 'meesho_payment_postings', 'meesho_suborder_rollup']) {
      expect(await count(table, `seller_account = '${OTHER}'`), table).toBe(1);
    }
    // An identity or transaction in one account does not satisfy the other account's foreign key.
    await expectRejected(posting({ seller_account: OTHER, transaction_id: 'T-FK', suborder_no: no }), '23503');
  });

  it('cascades from a suborder to its events and rollup, and keeps payment postings until they are removed', async () => {
    const no = '316000000000000060_1';
    await suborder(no);
    await insert('meesho_order_events', { seller_account: ACCOUNT, suborder_no: no, event_key: 'e', event_date: '2026-07-30', row_fingerprint: FP });
    await insert('meesho_return_events', { seller_account: ACCOUNT, suborder_no: no, return_event_id: 'r', return_created_date: '2026-08-02', row_fingerprint: FP });
    await insert('meesho_suborder_rollup', { seller_account: ACCOUNT, suborder_no: no, has_order: true });
    await client.query(`DELETE FROM meesho_suborders WHERE seller_account = $1 AND suborder_no = $2`, [ACCOUNT, no]);
    for (const table of ['meesho_order_events', 'meesho_return_events', 'meesho_suborder_rollup']) {
      expect(await count(table, `suborder_no = '${no}'`), table).toBe(0);
    }

    await suborder(no);
    await transaction('T-KEEP');
    await posting({ transaction_id: 'T-KEEP', suborder_no: no });
    await expectRejected(client.query(`DELETE FROM meesho_suborders WHERE suborder_no = $1`, [no]), '23503', 'fk_meesho_payment_postings_suborder');
    await expectRejected(client.query(`DELETE FROM meesho_transactions WHERE transaction_id = 'T-KEEP'`), '23503', 'fk_meesho_payment_postings_transaction');
    await client.query(`DELETE FROM meesho_payment_postings WHERE transaction_id = 'T-KEEP'`);
    await client.query(`DELETE FROM meesho_transactions WHERE transaction_id = 'T-KEEP'`);
    await client.query(`DELETE FROM meesho_suborders WHERE suborder_no = $1`, [no]);
    expect(await count('meesho_suborders', `suborder_no = '${no}'`)).toBe(0);
  });

  it('cascades from an import job to its stored file and rejects, and keeps the duplicate marker honest', async () => {
    const sha = `cascade-${randomUUID()}`;
    const original = (await client.query(`INSERT INTO meesho_import_jobs (dataset, file_sha256, status) VALUES ('returns', $1, 'done') RETURNING job_id`, [sha])).rows[0].job_id;
    const copy = (await client.query(`INSERT INTO meesho_import_jobs (dataset, file_sha256, status, duplicate_of) VALUES ('returns', $1, 'done', $2) RETURNING job_id`, [sha, original])).rows[0].job_id;
    const bytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff]);
    await insert('meesho_import_files', { job_id: original, content: bytes, expires_at: '2026-12-31T00:00:00Z' });
    await insert('meesho_import_rejects', { job_id: original, sheet: 'Sheet1', row_no: 7, kind: 'conflict', reason: 'duplicate_key_conflict', raw: JSON.stringify({ a: 1 }) });
    const stored = await client.query(`SELECT content FROM meesho_import_files WHERE job_id = $1`, [original]);
    expect(Buffer.compare(stored.rows[0].content, bytes)).toBe(0);
    await expectRejected(insert('meesho_import_files', { job_id: randomUUID(), content: bytes }), '23503');
    await expectRejected(insert('meesho_import_rejects', { job_id: randomUUID(), kind: 'rejected' }), '23503');

    await client.query(`DELETE FROM meesho_import_jobs WHERE job_id = $1`, [original]);
    expect(await count('meesho_import_files', `job_id = '${original}'`)).toBe(0);
    expect(await count('meesho_import_rejects', `job_id = '${original}'`)).toBe(0);
    const { rows } = await client.query(`SELECT duplicate_of FROM meesho_import_jobs WHERE job_id = $1`, [copy]);
    expect(rows).toEqual([{ duplicate_of: null }]);
  });
});
