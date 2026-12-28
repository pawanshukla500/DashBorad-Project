// Compact, marketplace-neutral totals used by the dashboard/report CTEs.
// Raw settlement ledgers and `unified_settlements` remain the audit source;
// this table only stores the exact per-order aggregate the application already
// computes repeatedly on every tab.

import { orderScopeSql } from './orderScopeSql.js';

// One row per order item and seller (order_scope), so two sellers that share an item id keep their own money. The former
// order_settlement_totals (one row per item id) is left as it was: a rollback finds it and the next import refreshes it.
export const ORDER_SETTLEMENT_TOTALS_TABLE = 'order_settlement_totals_by_seller';
const KEY = ['order_item_id', 'order_scope'];

// Meesho rows (marketplace = 'meesho') are signed exactly as exported, one row per posting, and a posting that nets to zero or a
// negative bank amount still carries its fees (an RTO row is where the return shipping lives): they are summed signed (a credit
// reduces the fee) with no paid-row filter and no ABS. Every other marketplace keeps its original expression in the ELSE branch.
const meesho = (meeshoExpression, original) =>
  `CASE WHEN marketplace = 'meesho' THEN ${meeshoExpression} ELSE ${original} END`;
const paidFee = column => `CASE WHEN bank_settlement > 0 THEN ABS(COALESCE(${column},0)) ELSE 0 END`;

// Flipkart ledger rows are signed (a charge is negative, a reversal positive), so the charge is the negated sum of EVERY row.
// ABS over paid rows counted a reversal as a second charge and dropped the GST and fees of negative (return) rows.
const flipkart = (flipkartExpression, original) => `CASE WHEN marketplace = 'flipkart' THEN ${flipkartExpression} ELSE ${original} END`;
const signed = column => `-COALESCE(${column},0)`;
const feeSum = (column, alias = column) =>
  `SUM(${meesho(`COALESCE(${column},0)`, flipkart(signed(column), paidFee(column)))}) AS ${alias}`;
// What Flipkart's Marketplace Fee holds beyond the stored fee columns (add-on recovery, cancellation, any new fee).
const OTHER_FEE = ['commission', 'fixed_fee', 'collection_fee', 'pick_pack_fee', 'shipping_fee', 'reverse_shipping', 'franchise_fee']
  .reduce((expression, column) => `${expression} + COALESCE(${column},0)`, signed('marketplace_fee'));

/** The per-group fee columns of the read model; the Statements cash view sums them by payment month with SETT_FEE_SQL. */
export const SETTLEMENT_FEE_SUMS_SQL = `
    ${feeSum('commission')},
    ${feeSum('fixed_fee')},
    ${feeSum('collection_fee')},
    ${feeSum('pick_pack_fee')},
    ${feeSum('shipping_fee')},
    SUM(${meesho('COALESCE(reverse_shipping,0)', flipkart(signed('reverse_shipping'), 'ABS(COALESCE(reverse_shipping,0))'))})  AS reverse_shipping,
    ${feeSum('franchise_fee')},
    ${feeSum('tcs')},
    ${feeSum('tds')},
    ${feeSum('gst_on_mp_fees')},
    SUM(CASE WHEN marketplace = 'flipkart' THEN ${OTHER_FEE} ELSE 0 END) AS other_fee
`;

export const ORDER_SETTLEMENT_TOTALS_SELECT = `
  SELECT
    order_item_id,
    ${orderScopeSql('u')} AS order_scope,
    SUM(bank_settlement)                                             AS net_bank,
    SUM(CASE WHEN bank_settlement < 0 THEN ABS(bank_settlement) ELSE 0 END) AS negative_bank_amount,
    SUM(CASE WHEN refund < 0 THEN ABS(refund) ELSE 0 END)           AS refund_amount,
    MIN(payment_date)                                               AS payment_date,
    COUNT(*)                                                        AS row_count,
    COUNT(CASE WHEN refund < 0 THEN 1 END)                          AS refund_count,
    COUNT(CASE WHEN marketplace = 'meesho' OR bank_settlement > 0 THEN 1 END) AS settled_row_count,
    ${SETTLEMENT_FEE_SUMS_SQL},
    -- Month P&L counts reverse shipping and SPF on paid rows only (unlike
    -- reverse_shipping above); these let it read this model instead of
    -- re-aggregating unified_settlements on every request.
    SUM(${meesho('COALESCE(reverse_shipping,0)', paidFee('reverse_shipping'))}) AS settled_reverse_shipping,
    SUM(CASE WHEN bank_settlement > 0 THEN ABS(COALESCE(protection_fund,0))  ELSE 0 END) AS settled_protection_fund,
    -- Fee-audit price base and units: MAX over paid rows, so a re-settlement
    -- that repeats the sale line never doubles the base the way SUM would.
    -- Meesho: MAX over the rows that carry a positive sale (a sale posting can settle to zero).
    -- Flipkart charges fees on the sale price plus offer adjustments, not the sale amount alone.
    COALESCE(MAX(${meesho('CASE WHEN sale_amount > 0 THEN sale_amount END', "CASE WHEN bank_settlement > 0 THEN sale_amount + CASE WHEN marketplace = 'flipkart' THEN COALESCE(total_offer_amount,0) + COALESCE(my_share,0) ELSE 0 END END")}), 0) AS settled_sale_amount,
    MAX(${meesho('CASE WHEN sale_amount > 0 THEN quantity END', 'CASE WHEN bank_settlement > 0 THEN quantity END')}) AS settled_quantity
  FROM unified_settlements u
  -- A null settlement key cannot join an order, so excluding it preserves all
  -- dashboard/report results while allowing a strong primary key on the read model.
  WHERE order_item_id IS NOT NULL
  GROUP BY order_item_id, order_scope
`;

const COLUMNS = [
  ...KEY, 'net_bank', 'negative_bank_amount', 'refund_amount', 'payment_date', 'row_count', 'refund_count', 'settled_row_count',
  'commission', 'fixed_fee', 'collection_fee', 'pick_pack_fee', 'shipping_fee',
  'reverse_shipping', 'franchise_fee', 'tcs', 'tds', 'gst_on_mp_fees',
  'settled_reverse_shipping', 'settled_protection_fund',
  'settled_sale_amount', 'settled_quantity', 'other_fee',
];

// Metric columns added after the table first shipped; a database missing any
// of them gets it added and the model rebuilt once.
const LATER_COLUMNS = [
  ['settled_row_count', 'BIGINT NOT NULL DEFAULT 0'],
  ['negative_bank_amount', 'NUMERIC(14,2) NOT NULL DEFAULT 0'],
  ['settled_reverse_shipping', 'NUMERIC(14,2) NOT NULL DEFAULT 0'],
  ['settled_protection_fund', 'NUMERIC(14,2) NOT NULL DEFAULT 0'],
  ['settled_sale_amount', 'NUMERIC(14,2) NOT NULL DEFAULT 0'],
  ['settled_quantity', 'INTEGER'],
  // Arrived with the signed Flipkart fees: adding it is also what rebuilds an existing model with them.
  ['other_fee', 'NUMERIC(14,2) NOT NULL DEFAULT 0'],
];

/**
 * Create the table and build it once for an existing database. Schema
 * statements run on `ddl` (initDb's lock_timeout-limited session); the
 * rebuild needs `pool` to run in its own transaction.
 */
export async function ensureOrderSettlementTotals(pool, ddl = pool) {
  await ddl.query(`
    CREATE TABLE IF NOT EXISTS ${ORDER_SETTLEMENT_TOTALS_TABLE} (
      order_item_id TEXT NOT NULL,
      order_scope TEXT NOT NULL,
      net_bank NUMERIC(14,2) NOT NULL DEFAULT 0,
      negative_bank_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
      refund_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
      payment_date DATE,
      row_count BIGINT NOT NULL DEFAULT 0,
      refund_count BIGINT NOT NULL DEFAULT 0,
      settled_row_count BIGINT NOT NULL DEFAULT 0,
      commission NUMERIC(14,2) NOT NULL DEFAULT 0,
      fixed_fee NUMERIC(14,2) NOT NULL DEFAULT 0,
      collection_fee NUMERIC(14,2) NOT NULL DEFAULT 0,
      pick_pack_fee NUMERIC(14,2) NOT NULL DEFAULT 0,
      shipping_fee NUMERIC(14,2) NOT NULL DEFAULT 0,
      reverse_shipping NUMERIC(14,2) NOT NULL DEFAULT 0,
      franchise_fee NUMERIC(14,2) NOT NULL DEFAULT 0,
      tcs NUMERIC(14,2) NOT NULL DEFAULT 0,
      tds NUMERIC(14,2) NOT NULL DEFAULT 0,
      gst_on_mp_fees NUMERIC(14,2) NOT NULL DEFAULT 0,
      settled_reverse_shipping NUMERIC(14,2) NOT NULL DEFAULT 0,
      settled_protection_fund NUMERIC(14,2) NOT NULL DEFAULT 0,
      settled_sale_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
      settled_quantity INTEGER,
      other_fee NUMERIC(14,2) NOT NULL DEFAULT 0,
      PRIMARY KEY (${KEY.join(', ')})
    )
  `);
  // This model evolves independently of the broader schema version. Detect
  // columns before adding them so an established model is rebuilt exactly once
  // after a shape change rather than returning a default-filled new metric.
  const { rows: existingColumns } = await ddl.query(`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = $1
      AND column_name = ANY($2::text[])
  `, [ORDER_SETTLEMENT_TOTALS_TABLE, LATER_COLUMNS.map(([column]) => column)]);
  const existingColumnNames = new Set(existingColumns.map(row => row.column_name));
  const needsMetricBackfill = existingColumnNames.size < LATER_COLUMNS.length;
  // ALTER TABLE takes an ACCESS EXCLUSIVE lock even when the column exists,
  // and every dashboard report joins this table, so only add what is missing.
  for (const [column, type] of LATER_COLUMNS) {
    if (!existingColumnNames.has(column)) {
      await ddl.query(`ALTER TABLE ${ORDER_SETTLEMENT_TOTALS_TABLE} ADD COLUMN IF NOT EXISTS ${column} ${type}`);
    }
  }
  const { rows } = await pool.query(`
    SELECT COUNT(*) AS count, COALESCE(SUM(settled_row_count), 0) AS settled_rows,
      to_regclass('ix_order_totals_by_seller_payment_date') IS NULL AS date_index_missing
    FROM ${ORDER_SETTLEMENT_TOTALS_TABLE}
  `);

  // Reports filter by payment_date. Only when it is missing: CREATE INDEX locks out writers even if the index exists.
  if (rows[0]?.date_index_missing) {
    await ddl.query(`CREATE INDEX IF NOT EXISTS IX_order_totals_by_seller_payment_date ON ${ORDER_SETTLEMENT_TOTALS_TABLE}(payment_date DESC) WHERE payment_date IS NOT NULL`);
  }

  const healedCount = await healAmazonOrderItemIds(pool);

  if (needsMetricBackfill || Number(rows[0]?.count || 0) === 0 || Number(rows[0]?.settled_rows || 0) === 0 || healedCount > 0) {
    await refreshOrderSettlementTotals(pool);
  }
}

/**
 * Give Amazon orders that are missing an order_item_id the settlement's
 * order_item_code (latest posting per order/SKU). Runs on every startup.
 *
 * It starts from the (few) orders that still lack an id and probes
 * amazon_settlement_lines through its (order_id, sku) index. The previous form
 * sorted the ENTIRE settlement ledger with DISTINCT ON on every boot, under the
 * 45 s statement timeout and without a catch: once the ledger grew large
 * enough, startup failed, /api stayed 503 and every retry repeated the scan.
 * A failure is now logged and leaves readiness alone; the heal is retried on
 * the next start.
 */
export async function healAmazonOrderItemIds(pool) {
  try {
    const { rows } = await pool.query(`
      WITH missing AS (
        SELECT id, order_id, sku
        FROM orders
        WHERE marketplace = 'amazon'
          AND (order_item_id IS NULL OR order_item_id = '')
          AND order_id IS NOT NULL
          AND sku IS NOT NULL
      ),
      sl AS (
        SELECT DISTINCT ON (l.order_id, l.sku) l.order_id, l.sku, l.order_item_code
        FROM amazon_settlement_lines l
        JOIN (SELECT DISTINCT order_id, sku FROM missing) m
          ON m.order_id = l.order_id AND m.sku = l.sku
        WHERE l.order_item_code IS NOT NULL AND l.order_item_code <> ''
        ORDER BY l.order_id, l.sku, l.posted_date DESC
      ),
      healed_from_settlement AS (
        UPDATE orders o
        SET order_item_id = sl.order_item_code
        FROM missing m
        JOIN sl ON sl.order_id = m.order_id AND sl.sku = m.sku
        WHERE o.id = m.id
          AND (o.order_item_id IS NULL OR o.order_item_id = '')
        RETURNING o.id
      )
      SELECT COUNT(*) AS healed_count FROM healed_from_settlement
    `);
    return Number(rows[0]?.healed_count || 0);
  } catch (error) {
    console.warn('[db] Non-critical: Amazon order_item_id heal skipped:', error.message);
    return 0;
  }
}

// Transaction-scoped advisory lock that serializes rebuilds. Without it, two
// imports finishing together both ran DELETE+INSERT: the second transaction
// could not see the first's uncommitted rows and failed on the primary key
// (rolling back a whole Flipkart NEFT import, or silently leaving totals stale).
export const ORDER_SETTLEMENT_TOTALS_LOCK_KEY = 7_140_231_117;

const METRIC_COLUMNS = COLUMNS.filter(column => !KEY.includes(column));
// Stored types of the metric columns (see the CREATE TABLE above).
const METRIC_COLUMN_TYPES = Object.fromEntries(METRIC_COLUMNS.map(column => [
  column,
  column === 'payment_date' ? 'DATE'
    : column === 'settled_quantity' ? 'INTEGER'
      : column.endsWith('_count') ? 'BIGINT' : 'NUMERIC(14,2)',
]));
const NEXT_TABLE = 'order_settlement_totals_next';

/** Rebuild atomically in the caller's transaction after settlement-source writes. */
export async function refreshOrderSettlementTotals(queryable) {
  const ownsTransaction = typeof queryable.connect === 'function' && typeof queryable.release !== 'function';
  const client = ownsTransaction ? await queryable.connect() : queryable;
  try {
    if (ownsTransaction) await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [ORDER_SETTLEMENT_TOTALS_LOCK_KEY]);

    // Compute the complete model once, then write only the rows that changed.
    // An import usually changes a few thousand of ~330K rows; the previous
    // DELETE-all + INSERT-all rewrote every row (and its index entry and WAL)
    // on each upload and left a table's worth of dead tuples behind. The end
    // state is identical: rows missing from the new model are deleted, and
    // every other row is inserted or updated to exactly the new values.
    // Concurrent dashboard reads keep their committed snapshot throughout.
    await client.query(`DROP TABLE IF EXISTS pg_temp.${NEXT_TABLE}`);
    const built = await client.query(`
      CREATE TEMP TABLE ${NEXT_TABLE} ON COMMIT DROP AS
      ${ORDER_SETTLEMENT_TOTALS_SELECT}
    `);
    // Temp tables are never auto-analyzed; without statistics the planner can
    // pick a nested-loop anti join over two 300K-row inputs.
    await client.query(`ANALYZE ${NEXT_TABLE}`);
    const removed = await client.query(`
      DELETE FROM ${ORDER_SETTLEMENT_TOTALS_TABLE} existing
      WHERE NOT EXISTS (
        SELECT 1 FROM ${NEXT_TABLE} fresh WHERE ${KEY.map(column => `fresh.${column} = existing.${column}`).join(' AND ')}
      )
    `);
    // The change test runs in the SELECT, against the stored row, so unchanged
    // rows never reach ON CONFLICT. A `DO UPDATE ... WHERE <unchanged>` still
    // locks every conflicting row (PostgreSQL stamps each tuple and WAL-logs
    // the lock), which rewrote pages for all ~330K orders on every upload.
    // Fresh values are cast to the stored column types (NUMERIC(14,2), ...) so
    // the comparison uses the same rounding the table applies on write.
    const written = await client.query(`
      INSERT INTO ${ORDER_SETTLEMENT_TOTALS_TABLE} (${COLUMNS.join(', ')})
      SELECT ${COLUMNS.map(column => `fresh.${column}`).join(', ')}
      FROM ${NEXT_TABLE} fresh
      LEFT JOIN ${ORDER_SETTLEMENT_TOTALS_TABLE} existing ON ${KEY.map(column => `existing.${column} = fresh.${column}`).join(' AND ')}
      WHERE existing.order_item_id IS NULL
         OR (${METRIC_COLUMNS.map(column => `existing.${column}`).join(', ')})
            IS DISTINCT FROM (${METRIC_COLUMNS.map(column => `fresh.${column}::${METRIC_COLUMN_TYPES[column]}`).join(', ')})
      ON CONFLICT (${KEY.join(', ')}) DO UPDATE SET
        ${METRIC_COLUMNS.map(column => `${column} = EXCLUDED.${column}`).join(',\n        ')}
    `);
    if (ownsTransaction) await client.query('COMMIT');
    return {
      rowsRefreshed: built.rowCount || 0,
      rowsChanged: (written.rowCount || 0) + (removed.rowCount || 0),
    };
  } catch (error) {
    if (ownsTransaction) await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    if (ownsTransaction) client.release();
  }
}
