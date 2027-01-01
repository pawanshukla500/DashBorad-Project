// readInBatches() on real PostgreSQL. Needs RATECARD_TEST_DATABASE_URL (loopback fixture database); writes nothing.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { readInBatches } from '../utils/dbBatch.js';

const url = process.env.RATECARD_TEST_DATABASE_URL;

describe.skipIf(!url)('readInBatches (PostgreSQL)', () => {
  let pool;
  beforeAll(() => { pool = new pg.Pool({ connectionString: url, max: 1 }); });
  afterAll(() => pool.end());
  const read = async (sql, values, limit = Infinity) => {
    const batches = [];
    for await (const rows of readInBatches(pool, sql, values, 2)) {
      batches.push(rows.map(row => row.n));
      if (batches.length === limit) break;
    }
    return batches;
  };

  it('reads every row with bound values, and frees the only connection also after an early stop or an error', async () => {
    const sql = 'SELECT n FROM generate_series(1, $1::int) n ORDER BY n';
    expect(await read(sql, [5])).toEqual([[1, 2], [3, 4], [5]]);
    expect(await read(sql, [5], 1)).toEqual([[1, 2]]);
    await expect(read('SELECT 1 / (3 - n) AS n FROM generate_series(1, $1::int) n', [5])).rejects.toThrow('division by zero');
    expect(await read(sql, [0])).toEqual([]);
  });
});
