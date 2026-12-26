// The return taxonomy on real PostgreSQL: one class and one QC state per return.
// Needs RATECARD_TEST_DATABASE_URL (loopback fixture database); reads no table.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { returnClassSql, returnQcSql } from '../services/returnClassSql.js';

const url = process.env.RATECARD_TEST_DATABASE_URL;

describe.skipIf(!url)('return classes (PostgreSQL)', () => {
  let client;
  beforeAll(async () => { client = new pg.Client({ connectionString: url }); await client.connect(); });
  afterAll(async () => { await client?.end(); });

  const classify = async ({ marketplace = 'flipkart', type = null, reason = null, status = null, condition = null, pv = null }) => {
    const { rows } = await client.query(
      `SELECT ${returnClassSql('ret')} AS cls, ${returnQcSql('ret')} AS qc
         FROM (VALUES ($1::text, $2::text, $3::text, $4::text, $5::text, $6::text))
           ret(marketplace, return_type, return_reason, return_status, final_condition, primary_pv_output)`,
      [marketplace, type, reason, status, condition, pv],
    );
    return rows[0];
  };

  it('puts every spelling of a type in one class', async () => {
    for (const type of ['customer_return', 'CUSTOMER_RETURN', 'Customer Return', 'Return', ' return ']) {
      expect((await classify({ type })).cls).toBe('customer');
    }
    for (const type of ['courier_return', 'Courier Return', 'RTO', 'rto']) expect((await classify({ type })).cls).toBe('courier');
    expect((await classify({ type: 'Exchange' })).cls).toBe('exchange');
    for (const type of [null, '', 'something new']) expect((await classify({ type })).cls).toBe('unclassified');
  });

  it('keeps cancellations apart from returns, and asks no quality check for them', async () => {
    expect(await classify({ marketplace: 'myntra', type: 'Courier Return', reason: 'Cancel Before Dispached', status: 'Cancelled' }))
      .toEqual({ cls: 'pre_dispatch', qc: 'not_applicable' });
    expect(await classify({ type: 'customer_return', status: 'cancelled' })).toEqual({ cls: 'request_cancelled', qc: 'not_applicable' });
    expect((await classify({ marketplace: 'myntra', type: 'RTO', status: 'Delivered to seller' })).cls).toBe('courier');
  });

  it('reads the negation before the damage word', async () => {
    const qc = async condition => (await classify({ type: 'customer_return', condition })).qc;
    for (const value of ['Undamaged', 'NOT DAMAGED', 'no damage', 'non-defective', 'not damaged, good', 'QC_not_damaged', 'SELLABLE', 'Good', 'Unopened']) expect([value, await qc(value)]).toEqual([value, 'good']);
    for (const value of ['Damaged', 'CUSTOMER_DAMAGED', 'DEFECTIVE', 'Unsellable', 'not_sellable', 'EXPIRED', 'QC Fail', 'undamaged but defective', 'Not in good condition', 'not in a sellable condition', 'non-sellable', 'no good', 'did not pass', 'did_not_pass', 'QC_NOT_GOOD']) expect([value, await qc(value)]).toEqual([value, 'bad']);
    for (const value of [null, '', '  ']) expect(await qc(value)).toBe('pending');
    expect(await qc('awaiting vendor')).toBe('unclassified');
  });

  it('falls back to the pickup verification only when no final condition was recorded', async () => {
    expect((await classify({ type: 'customer_return', condition: ' ', pv: 'Damaged' })).qc).toBe('bad');
    expect((await classify({ type: 'customer_return', condition: 'Good', pv: 'Damaged' })).qc).toBe('good');
  });
});
