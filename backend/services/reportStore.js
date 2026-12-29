// Stored report totals (docs/STORED_TOTALS_DESIGN.md): derived tables a report reads only while nothing they are built
// from has changed. Statement triggers on every source table leave a mark in report_store_dirty, in the writer's own
// transaction, so uploads, deletes, scripts and manual SQL are all seen. A marked or missing store means the report runs
// its live query: a stored figure is never stale.
import { buildOrderFacts } from './orderFacts.js';
import { codeFingerprint, withComputeSlot } from './reportCache.js';

export const SETTLEMENT_DAYS = 'settlement_days';
export const ORDER_FACTS = 'order_facts';

const BUILD_LOCK_KEY = 7_140_231_118;
const RETRY_AFTER_FAILURE_MS = 5 * 60_000;

// The unified_settlements columns the statements and the settlement trend add up.
export const SETTLEMENT_DAY_SUMS = [
  'bank_settlement', 'sale_amount', 'total_offer_amount', 'my_share', 'refund', 'protection_fund', 'marketplace_fee',
  'commission', 'fixed_fee', 'collection_fee', 'pick_pack_fee', 'shipping_fee', 'reverse_shipping', 'franchise_fee',
  'tcs', 'tds', 'gst_on_mp_fees', 'mp_other_fee', 'spf_received_amount',
];

// Money received per row: only Myntra keeps the refunded principal in bank_settlement (see NET_CASH_SQL).
export const CASH_IN_SQL = `bank_settlement + CASE WHEN marketplace = 'myntra' THEN refund ELSE 0 END`;

async function buildSettlementDays(client) {
  await client.query(`CREATE TEMP TABLE report_view_rows ON COMMIT DROP AS
    SELECT marketplace, seller_account, payment_date, order_item_id, ${SETTLEMENT_DAY_SUMS.join(', ')}
    FROM unified_settlements`);
  await client.query('DELETE FROM report_settlement_days');
  // The sign of the bank and sale amounts is part of the grain, so the reports' "CASE WHEN bank_settlement > 0" and
  // ABS(sale_amount) give the same result over these rows as over the view's.
  await client.query(`INSERT INTO report_settlement_days (marketplace, seller_account, payment_date, ${SETTLEMENT_DAY_SUMS.join(', ')}, cash_in, row_count)
    SELECT marketplace, seller_account, payment_date, ${SETTLEMENT_DAY_SUMS.map(column => `SUM(${column})`).join(', ')}, SUM(${CASH_IN_SQL}), COUNT(*)
    FROM report_view_rows
    GROUP BY marketplace, seller_account, payment_date, SIGN(bank_settlement), SIGN(sale_amount)`);
  // Distinct order items do not add up across days, so each month is counted once per filter a statement offers:
  // every marketplace, one marketplace, one seller account (NULL = all). Meesho is counted apart, as the reports do.
  await client.query('DELETE FROM report_settlement_month_items');
  await client.query(`INSERT INTO report_settlement_month_items (month, meesho, marketplace, seller_account, items)
    SELECT month, meesho, marketplace, seller_account, COUNT(DISTINCT order_item_id)
    FROM (SELECT DATE_TRUNC('month', payment_date)::date AS month, marketplace IS NOT DISTINCT FROM 'meesho' AS meesho,
            COALESCE(marketplace, 'flipkart') AS marketplace,
            COALESCE(seller_account, CASE WHEN marketplace = 'myntra' THEN 'myntra_vb' ELSE 'default' END) AS seller_account,
            order_item_id
          FROM report_view_rows WHERE payment_date IS NOT NULL) v
    GROUP BY GROUPING SETS ((month, meesho), (month, meesho, marketplace), (month, meesho, marketplace, seller_account))`);
}

export const REPORT_STORES = {
  [SETTLEMENT_DAYS]: {
    // Every table unified_settlements reads; reportStorePostgres.test.js fails when the view gains one that is missing here.
    sources: ['fk_settlement_orders', 'amazon_settlement_reporting_rollups', 'mp_invoices', 'meesho_payment_postings',
      'meesho_suborder_rollup', 'meesho_settlement_items', 'orders', 'returns'],
    tables: ['report_settlement_days', 'report_settlement_month_items'],
    build: buildSettlementDays,
  },
  [ORDER_FACTS]: {
    // Every table ORDER_FACTS_SELECT reads, order_returns (a view over returns and orders) included.
    sources: ['orders', 'returns', 'order_settlement_totals_by_seller', 'sku_master', 'vb_sku_master', 'catalog_cogs',
      'meesho_payment_postings', 'meesho_settlement_items'],
    tables: ['report_order_facts'],
    build: buildOrderFacts,
  },
};

export const markTriggerName = store => `report_mark_${store}`;

/** Fresh = built by this code, no mark since, and every source still has its trigger enabled. */
export async function isFresh(client, store) {
  const { rows } = await client.query(`
    SELECT NOT EXISTS (SELECT 1 FROM report_store_dirty WHERE store = $1)
      AND EXISTS (SELECT 1 FROM report_store_state WHERE store = $1 AND code_version = $2)
      AND (SELECT COUNT(*) FROM unnest($4::text[]) source(name)
           JOIN pg_trigger t ON t.tgrelid = to_regclass(source.name) AND t.tgname = $3 AND t.tgenabled IN ('O', 'A'))
          = cardinality($4::text[]) AS fresh`,
  [store, codeFingerprint(), markTriggerName(store), REPORT_STORES[store].sources]);
  return rows[0]?.fresh === true;
}

const warned = new Set();

// Not an error for the report: before the migration has run (a development backend) the tables do not exist.
function warnNotRead(store, error) {
  if (!warned.has(store)) console.warn(`[report store] ${store} not read, reports run live: ${error.message}`);
  warned.add(store);
}

/**
 * `read(client)` queries a store, in one snapshot with the freshness check; when the store cannot be trusted (or read),
 * the answer is `live()`.
 */
export async function readStore(pool, store, read, live) {
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    if (await isFresh(client, store)) {
      const result = await read(client);
      await client.query('COMMIT');
      return result;
    }
    await client.query('ROLLBACK');
  } catch (error) {
    await client?.query('ROLLBACK').catch(() => {});
    warnNotRead(store, error);
  } finally {
    client?.release();
  }
  return live();
}

// Connections one response reads on at a time; further reads queue on them.
const SNAPSHOT_CONNECTIONS = 4;
let taking = Promise.resolve();

// One response takes its connections at a time, so responses cannot each hold some of a small pool and wait for the rest.
function takeClients(pool, count) {
  const turn = taking.then(async () => {
    const clients = [];
    try {
      while (clients.length < count) clients.push(await pool.connect());
      return clients;
    } catch (error) {
      for (const client of clients) client.release();
      throw error;
    }
  });
  taking = turn.catch(() => {});
  return turn;
}

async function readInSnapshot(pool, stores, reads) {
  // Never more than the pool can hand out (PG_POOL_MAX), or the response would wait for itself.
  const clients = await takeClients(pool, Math.min(reads.length, SNAPSHOT_CONNECTIONS, pool._realPool?.options?.max || SNAPSHOT_CONNECTIONS));
  try {
    const [first, ...others] = clients;
    await first.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    // A checked-out client has no statement timeout; a report read keeps the pool's.
    await first.query('SET LOCAL statement_timeout TO DEFAULT');
    const fresh = {};
    for (const store of stores) {
      await first.query('SAVEPOINT freshness');
      try {
        fresh[store] = await isFresh(first, store);
      } catch (error) {
        await first.query('ROLLBACK TO SAVEPOINT freshness');
        warnNotRead(store, error);
        fresh[store] = false;
      }
      await first.query('RELEASE SAVEPOINT freshness');
    }
    if (others.length) {
      const { rows } = await first.query('SELECT pg_export_snapshot() AS id');
      for (const client of others) {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        // Must be the first statement of the transaction; the id comes from PostgreSQL.
        await client.query(`SET TRANSACTION SNAPSHOT '${rows[0].id}'`);
        await client.query('SET LOCAL statement_timeout TO DEFAULT');
      }
    }
    const results = [];
    let next = 0;
    // Every read settles before the connections go back, so none is released with a query still running on it.
    const outcomes = await Promise.allSettled(clients.map(async client => {
      while (next < reads.length) {
        const index = next++;
        results[index] = await reads[index](client, fresh);
      }
    }));
    const failed = outcomes.find(outcome => outcome.status === 'rejected');
    if (failed) {
      failed.reason.storeRead = Object.values(fresh).some(Boolean);
      throw failed.reason;
    }
    return results;
  } finally {
    await Promise.all(clients.map(client => client.query('ROLLBACK').catch(() => {})));
    for (const client of clients) client.release();
  }
}

/**
 * Every read of one response from one snapshot, so a write committing meanwhile is in all of its figures or in none.
 * `reads` are `(client, fresh) => result`; `fresh[store]` says whether that store may be read, and is the same for all.
 * A failed store read, or a dropped connection, is tried once more on the live queries.
 */
export async function readTogether(pool, stores, reads) {
  try {
    return await readInSnapshot(pool, stores, reads);
  } catch (error) {
    if (!error.storeRead && error.code !== 'DB_UNAVAILABLE') throw error;
    for (const store of stores) warnNotRead(store, error);
    return readInSnapshot(pool, [], reads);
  }
}

/**
 * Build one store. Marks visible to the build's snapshot are deleted with it; a write that commits during the build
 * keeps its mark, so the store stays dirty and is built again. False when another process is building.
 */
export async function buildStore(pool, store) {
  const client = await pool.connect();
  try {
    // Taken before BEGIN: inside the transaction the snapshot would be older than the lock.
    const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS locked', [BUILD_LOCK_KEY]);
    if (!rows[0]?.locked) return false;
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      await client.query('DELETE FROM report_store_dirty WHERE store = $1', [store]);
      await REPORT_STORES[store].build(client);
      await client.query(`INSERT INTO report_store_state (store, code_version, built_at) VALUES ($1, $2, now())
        ON CONFLICT (store) DO UPDATE SET code_version = EXCLUDED.code_version, built_at = EXCLUDED.built_at`,
      [store, codeFingerprint()]);
      await client.query('COMMIT');
      return true;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [BUILD_LOCK_KEY]);
    }
  } finally {
    client.release();
  }
}

/**
 * Rebuild dirty stores in the background, once their marks have stopped changing for one interval (an upload writes many
 * batches). Only where schema migrations run: a development backend never writes to the database it points at.
 */
export function startReportStoreBuilder(pool, { intervalMs = 20_000, build = buildStore } = {}) {
  const seen = new Map();
  const retryAt = new Map();
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      for (const store of Object.keys(REPORT_STORES)) {
        if ((retryAt.get(store) || 0) > Date.now()) continue;
        try {
          const { rows } = await pool.query(`
            SELECT (SELECT COUNT(*) || ':' || COALESCE(MAX(xid), 0) FROM report_store_dirty WHERE store = $1) AS marks,
              EXISTS (SELECT 1 FROM report_store_state WHERE store = $1 AND code_version = $2) AS current`,
          [store, codeFingerprint()]);
          const { marks, current } = rows[0];
          if (current && marks === '0:0') continue;
          if (seen.get(store) !== marks) {
            seen.set(store, marks);
            continue;
          }
          const started = Date.now();
          if (await withComputeSlot(() => build(pool, store))) {
            console.log(`[report store] ${store} rebuilt in ${Date.now() - started} ms`);
          }
        } catch (error) {
          retryAt.set(store, Date.now() + RETRY_AFTER_FAILURE_MS);
          console.warn(`[report store] ${store} rebuild failed, retrying later: ${error.message}`);
        }
      }
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return { tick, stop: () => clearInterval(timer) };
}
