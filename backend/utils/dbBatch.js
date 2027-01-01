export const UPLOAD_BATCH_SIZE = 10000;
export const UPLOAD_BATCH_PAUSE_MS = 1000;

// PostgreSQL accepts at most 65,535 bind parameters. Leave headroom for
// route-specific parameters while still using the requested target.
export const QUERY_PARAMETER_BUDGET = 60000;

export function safeBatchSize(columnCount, preferredSize = UPLOAD_BATCH_SIZE) {
  const columns = Math.max(1, Number.parseInt(columnCount, 10) || 1);
  const preferred = Math.max(1, Number.parseInt(preferredSize, 10) || UPLOAD_BATCH_SIZE);
  return Math.max(1, Math.min(preferred, Math.floor(QUERY_PARAMETER_BUDGET / columns)));
}

function batchPauseMs(options = {}) {
  if (options.pauseMs != null) return Math.max(0, Number(options.pauseMs) || 0);
  if (process.env.UPLOAD_BATCH_PAUSE_MS != null && process.env.UPLOAD_BATCH_PAUSE_MS !== '') {
    return Math.max(0, Number.parseInt(process.env.UPLOAD_BATCH_PAUSE_MS, 10) || 0);
  }
  // Tests stay fast; production uploads pause 1s between batches.
  if (process.env.VITEST || process.env.NODE_ENV === 'test') return 0;
  return UPLOAD_BATCH_PAUSE_MS;
}

export async function forEachDbBatch(rows, columnCount, handler, options = {}) {
  const batchSize = safeBatchSize(columnCount, options.preferredSize);
  const pauseMs = batchPauseMs(options);
  for (let start = 0; start < rows.length; start += batchSize) {
    const batch = rows.slice(start, start + batchSize);
    await handler(batch, {
      batchSize,
      batchNumber: Math.floor(start / batchSize) + 1,
      batchCount: Math.ceil(rows.length / batchSize),
      start,
    });
    if (start + batchSize < rows.length && options.yieldBetween !== false) {
      if (pauseMs > 0) await new Promise(resolve => setTimeout(resolve, pauseMs));
      else await new Promise(resolve => setImmediate(resolve));
    }
  }
  return batchSize;
}

/**
 * All rows of one query, batch by batch and from one snapshot: a full history read at once fills the server's memory.
 * The next batch is read while the caller works on this one.
 */
export async function* readInBatches(pool, sql, values = [], size = 2000) {
  const client = await pool.connect();
  let next;
  const readAhead = () => {
    next = client.query(`FETCH ${size} FROM batch_rows`);
    next.catch(() => {}); // thrown where the batch is awaited
  };
  try {
    await client.query('BEGIN READ ONLY');
    // Every row is read, so plan for the last one and not for the first.
    await client.query('SET LOCAL cursor_tuple_fraction = 1');
    await client.query(`DECLARE batch_rows NO SCROLL CURSOR FOR ${sql}`, values);
    readAhead();
    for (;;) {
      const { rows } = await next;
      if (!rows.length) return;
      readAhead();
      yield rows;
    }
  } finally {
    await next?.catch(() => {});
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
}
