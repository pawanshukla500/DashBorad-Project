// Meesho read models: the per-suborder rollup and its projections into the generic `orders` / `returns` tables.
// Contract: docs/MEESHO_RECONCILIATION.md sections 2 and 4.
//
// Everything runs inside the caller's open transaction on its own connection (pool.query has a 45 s statement
// timeout and a whole-account rebuild is the heavy case). Order, return and payment facts are each aggregated to
// suborder grain in their own CTE and only then LEFT JOINed, so a suborder with one order event, two returns and three
// postings is still one row with exact child sums (child tables are never joined to each other).
import { MEESHO_PAYMENT_AMOUNT_COLUMNS } from '../../db/meeshoSchema.js';
import { normalizeDeliveryState } from '../../utils/geoNormalization.js';

/** Transaction-scoped advisory lock of every Meesho merge/rebuild. Taken before the order-settlement-totals lock (7_140_231_117), never after. */
export const MEESHO_MERGE_LOCK_KEY = 7_140_231_121;

/**
 * The orders / returns projection upserts on (marketplace, seller_account, order_item_id).
 * The old Myntra migration created that index once; a database that recorded the version
 * and later lost the index would fail the Meesho import after the sheet had already merged.
 */
export async function ensureOrdersAccountIdentityOn(client) {
  await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS seller_account TEXT NOT NULL DEFAULT 'default'`);
  await client.query(`ALTER TABLE returns ADD COLUMN IF NOT EXISTS seller_account TEXT NOT NULL DEFAULT 'default'`);
  await client.query(`ALTER TABLE orders DROP CONSTRAINT IF EXISTS uq_orders_item`);
  await client.query(`ALTER TABLE orders DROP CONSTRAINT IF EXISTS "UQ_orders_item"`);
  await client.query(`ALTER TABLE returns DROP CONSTRAINT IF EXISTS uq_return_order_item`);
  await client.query(`ALTER TABLE returns DROP CONSTRAINT IF EXISTS "UQ_return_order_item"`);
  await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_market_account_item ON orders (marketplace, seller_account, order_item_id)`);
  await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_returns_market_account_item ON returns (marketplace, seller_account, order_item_id)`);
}

// Event keys are lower-case hex digests; "C" makes a tie between two events of one day independent of the server locale.
const C = 'COLLATE "C"';

// Lifecycle of a suborder = the credit status of its LATEST order event(s). Two different statuses on the latest date
// are a CONFLICT (never guessed); a status outside the known list is 'Unknown'.
const LIFECYCLE_SQL = `CASE
          WHEN cardinality(o.latest_codes) > 1 THEN 'CONFLICT'
          WHEN o.latest_codes[1] = 'DELIVERED' THEN 'Delivered'
          WHEN o.latest_codes[1] = 'CANCELLED' THEN 'Cancelled'
          WHEN o.latest_codes[1] = 'RTO_COMPLETE' THEN 'RTO'
          WHEN o.latest_codes[1] = 'EXCHANGE' THEN 'Exchange'
          WHEN o.latest_codes[1] = 'LOST' THEN 'Lost'
          WHEN o.latest_codes[1] = 'DISPOSED' THEN 'Disposed'
          ELSE 'Unknown' END`;

// orders.orders_status words the rest of the app already understands (see outstandingPaymentsService); a CONFLICT or an
// unknown lifecycle projects NULL, never a guess.
const ORDER_STATUS_SQL = `CASE r.lifecycle_status
          WHEN 'Delivered' THEN 'Delivered' WHEN 'Cancelled' THEN 'Cancelled' WHEN 'RTO' THEN 'RTO'
          WHEN 'Exchange' THEN 'Exchange' WHEN 'Lost' THEN 'Lost' WHEN 'Disposed' THEN 'Disposed' ELSE NULL END`;

const RETURN_TYPE_TEXT_SQL = col => `CASE ${col} WHEN 'customer_return' THEN 'Customer Return' WHEN 'courier_return' THEN 'Courier Return' ELSE NULL END`;

const sumOf = column => `SUM(p.${column}) AS ${column}`;

function scope(keys, column) {
  return keys ? `AND ${column} = ANY($2::text[])` : '';
}

// One entry per meesho_suborder_rollup column: [column, SQL over the CTE aliases below].
function rollupColumns() {
  const posting = Object.fromEntries(MEESHO_PAYMENT_AMOUNT_COLUMNS.map(column => [column, `pay.${column}`]));
  return [
    ['seller_account', 'i.seller_account'],
    ['suborder_no', 'i.suborder_no'],
    ['parent_order_id', 'i.parent_order_id'],
    ['has_order', 'i.has_order'],
    ['has_return', 'i.has_return'],
    ['has_payment', 'i.has_payment'],
    ['order_event_count', 'COALESCE(o.order_event_count, 0)'],
    ['first_order_date', 'o.first_order_date'],
    ['latest_event_date', 'o.latest_event_date'],
    ['latest_status', "array_to_string(o.latest_codes, '|')"],
    ['status_conflict', 'COALESCE(cardinality(o.latest_codes) > 1, false)'],
    ['lifecycle_status', `CASE WHEN o.suborder_no IS NULL THEN NULL ELSE ${LIFECYCLE_SQL} END`],
    ['original_qty', 'o.original_qty'],
    ['original_size', 'o.original_size'],
    ['latest_size', 'o.latest_size'],
    ['sku', 'COALESCE(o.sku, ret.sku, pay.sku)'],
    ['product_name', 'COALESCE(o.product_name, ret.product_name, pay.product_name)'],
    ['catalog_id', 'COALESCE(o.catalog_id, pay.catalog_id)'],
    ['state', 'o.state'],
    ['is_ad_order', 'o.is_ad_order'],
    ['original_packet_id', 'o.original_packet_id'],
    ['latest_packet_id', 'o.latest_packet_id'],
    ['original_listed_price', 'o.original_listed_price'],
    ['original_discounted_price', 'o.original_discounted_price'],
    // The supplier's own price on the ORIGINAL event times the ORIGINAL quantity (never summed across events).
    // The listed price stands in only when the discounted one is absent, and price_fallback says so.
    ['supplier_order_value', 'COALESCE(o.original_discounted_price, o.original_listed_price) * o.original_qty'],
    ['price_fallback', '(o.original_discounted_price IS NULL AND o.original_listed_price IS NOT NULL)'],
    ['order_ambiguous', 'COALESCE(o.distinct_quantities > 1, false)'],
    ['return_event_count', 'COALESCE(ret.return_event_count, 0)'],
    ['customer_return_events', 'COALESCE(ret.customer_return_events, 0)'],
    ['rto_events', 'COALESCE(ret.rto_events, 0)'],
    ['first_return_date', 'ret.first_return_date'],
    ['latest_return_date', 'ret.latest_return_date'],
    ['return_event_qty', 'ret.return_event_qty'],
    // A suborder cannot return more units than it ordered: LEAST(original quantity, sum of return-event quantities).
    ['returned_units', 'CASE WHEN o.original_qty IS NOT NULL AND ret.return_event_qty IS NOT NULL THEN LEAST(o.original_qty, ret.return_event_qty) ELSE ret.return_event_qty END'],
    ['return_types', 'ret.return_types'],
    ['return_subtypes', 'ret.return_subtypes'],
    ['latest_return_status', 'ret.latest_return_status'],
    ['posting_count', 'COALESCE(pay.posting_count, 0)'],
    ['transaction_count', 'COALESCE(pay.transaction_count, 0)'],
    ['first_payment_date', 'pay.first_payment_date'],
    ['last_payment_date', 'pay.last_payment_date'],
    ['latest_live_status', 'pay.latest_live_status'],
    ['gross_credited_sale', 'pay.gross_credited_sale'],
    ['signed_return_sale', 'pay.signed_return_sale'],
    ['net_credited_sale', 'CASE WHEN pay.gross_credited_sale IS NULL AND pay.signed_return_sale IS NULL THEN NULL ELSE COALESCE(pay.gross_credited_sale, 0) + COALESCE(pay.signed_return_sale, 0) END'],
    ['final_settlement', 'pay.final_settlement'],
    ['calculated_settlement', 'pay.calculated_settlement'],
    ['settlement_residual', 'pay.settlement_residual'],
    ['residual_postings', 'COALESCE(pay.residual_postings, 0)'],
    ...MEESHO_PAYMENT_AMOUNT_COLUMNS.map(column => [column, posting[column]]),
    ['settlement_class', "CASE WHEN pay.suborder_no IS NULL THEN 'none' WHEN pay.final_settlement > 0 THEN 'positive' WHEN pay.final_settlement < 0 THEN 'negative' ELSE 'zero' END"],
    ['linkage_status', `CASE
          WHEN i.has_order AND i.has_return AND i.has_payment THEN 'complete'
          WHEN i.has_order AND i.has_return THEN 'order_return'
          WHEN i.has_order AND i.has_payment THEN 'order_payment'
          WHEN i.has_return AND i.has_payment THEN 'return_payment'
          WHEN i.has_order THEN 'order_only'
          WHEN i.has_return THEN 'return_only'
          ELSE 'payment_only' END`],
    ['updated_at', 'NOW()'],
  ];
}

/** Column names of meesho_suborder_rollup, in table order; the reports select from this so the two cannot drift. */
export const MEESHO_ROLLUP_COLUMNS = Object.freeze(rollupColumns().map(([name]) => name));

/** Latest non-null value of a column across a group's events (newest event date first, then the lowest key). */
const latest = (col, dateCol, keyCol) => `(ARRAY_AGG(${col} ORDER BY (${col} IS NULL), ${dateCol} DESC, ${keyCol} ${C}))[1]`;

function rollupInsertSql(keys) {
  const columns = rollupColumns();
  return `
    WITH i AS (
      SELECT s.seller_account, s.suborder_no, s.parent_order_id, s.has_order, s.has_return, s.has_payment
      FROM meesho_suborders s
      WHERE s.seller_account = $1 ${scope(keys, 's.suborder_no')}
    ),
    o AS (
      SELECT e.suborder_no,
             COUNT(*)::int AS order_event_count,
             MIN(e.event_date) AS first_order_date,
             MAX(e.event_date) AS latest_event_date,
             ARRAY_AGG(DISTINCT COALESCE(e.credit_status, 'UNKNOWN') ORDER BY COALESCE(e.credit_status, 'UNKNOWN'))
               FILTER (WHERE e.event_date = e.latest_date) AS latest_codes,
             (ARRAY_AGG(e.quantity ORDER BY e.event_date, e.event_key ${C}))[1] AS original_qty,
             COUNT(DISTINCT e.quantity)::int AS distinct_quantities,
             (ARRAY_AGG(e.size ORDER BY e.event_date, e.event_key ${C}))[1] AS original_size,
             (ARRAY_AGG(e.size ORDER BY e.event_date DESC, e.event_key ${C}))[1] AS latest_size,
             (ARRAY_AGG(e.packet_id ORDER BY e.event_date, e.event_key ${C}))[1] AS original_packet_id,
             (ARRAY_AGG(e.packet_id ORDER BY e.event_date DESC, e.event_key ${C}))[1] AS latest_packet_id,
             (ARRAY_AGG(e.listed_price ORDER BY e.event_date, e.event_key ${C}))[1] AS original_listed_price,
             (ARRAY_AGG(e.discounted_price ORDER BY e.event_date, e.event_key ${C}))[1] AS original_discounted_price,
             ${latest('e.sku', 'e.event_date', 'e.event_key')} AS sku,
             ${latest('e.product_name', 'e.event_date', 'e.event_key')} AS product_name,
             ${latest('e.catalog_id', 'e.event_date', 'e.event_key')} AS catalog_id,
             ${latest('e.state_raw', 'e.event_date', 'e.event_key')} AS state,
             BOOL_OR(e.is_ad_order) AS is_ad_order
      FROM (
        SELECT ev.*, MAX(ev.event_date) OVER (PARTITION BY ev.suborder_no) AS latest_date
        FROM meesho_order_events ev
        WHERE ev.seller_account = $1 ${scope(keys, 'ev.suborder_no')}
      ) e
      GROUP BY e.suborder_no
    ),
    ret AS (
      SELECT e.suborder_no,
             COUNT(*)::int AS return_event_count,
             (COUNT(*) FILTER (WHERE e.return_type = 'customer_return'))::int AS customer_return_events,
             (COUNT(*) FILTER (WHERE e.return_type = 'courier_return'))::int AS rto_events,
             MIN(e.return_created_date) AS first_return_date,
             MAX(e.return_created_date) AS latest_return_date,
             SUM(e.returned_qty)::int AS return_event_qty,
             STRING_AGG(DISTINCT e.return_type, ',' ORDER BY e.return_type) AS return_types,
             STRING_AGG(DISTINCT e.subtype, ',' ORDER BY e.subtype) AS return_subtypes,
             (ARRAY_AGG(e.status ORDER BY e.return_created_date DESC, e.return_event_id ${C}))[1] AS latest_return_status,
             ${latest('e.sku', 'e.return_created_date', 'e.return_event_id')} AS sku,
             ${latest('e.product_title', 'e.return_created_date', 'e.return_event_id')} AS product_name
      FROM meesho_return_events e
      WHERE e.seller_account = $1 ${scope(keys, 'e.suborder_no')}
      GROUP BY e.suborder_no
    ),
    pay AS (
      SELECT p.suborder_no,
             COUNT(*)::int AS posting_count,
             COUNT(DISTINCT p.transaction_id)::int AS transaction_count,
             MIN(p.payment_date) AS first_payment_date,
             MAX(p.payment_date) AS last_payment_date,
             (ARRAY_AGG(p.live_order_status ORDER BY p.payment_date DESC, p.id DESC))[1] AS latest_live_status,
             SUM(p.sale_amount) AS gross_credited_sale,
             SUM(p.sale_return_amount) AS signed_return_sale,
             SUM(p.final_settlement_amount) AS final_settlement,
             SUM(p.calculated_settlement) AS calculated_settlement,
             SUM(p.settlement_residual) AS settlement_residual,
             (COUNT(*) FILTER (WHERE ABS(COALESCE(p.settlement_residual, 0)) > 0.01))::int AS residual_postings,
             ${latest('p.supplier_sku', 'p.payment_date', 'p.id::text')} AS sku,
             ${latest('p.product_name', 'p.payment_date', 'p.id::text')} AS product_name,
             ${latest('p.catalog_id', 'p.payment_date', 'p.id::text')} AS catalog_id,
             ${MEESHO_PAYMENT_AMOUNT_COLUMNS.map(sumOf).join(',\n             ')}
      FROM meesho_payment_postings p
      WHERE p.seller_account = $1 ${scope(keys, 'p.suborder_no')}
      GROUP BY p.suborder_no
    )
    INSERT INTO meesho_suborder_rollup (${columns.map(([name]) => name).join(', ')})
    SELECT ${columns.map(([, sql]) => sql).join(',\n           ')}
    FROM i
    LEFT JOIN o ON o.suborder_no = i.suborder_no
    LEFT JOIN ret ON ret.suborder_no = i.suborder_no
    LEFT JOIN pay ON pay.suborder_no = i.suborder_no`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Projections. Each derived column is [column, SQL for the new value, 'set' | 'keep'] where 'keep' means a NULL new value
// leaves the stored one alone (another pipeline may have written it), 'fill' only writes into an empty cell and 'set' always
// takes the native value.

const ORDER_PROJECTION = [
  ['order_id', 'r.parent_order_id', 'set'],
  ['order_date', 'r.first_order_date', 'set'],
  ['qty', 'r.original_qty', 'set'],
  ['sku', 'r.sku', 'keep'],
  ['product_name', 'r.product_name', 'keep'],
  ['delivery_state', 'st.norm', 'keep'],
  ['orders_status', ORDER_STATUS_SQL, 'keep'],
  ['return_type', RETURN_TYPE_TEXT_SQL('lr.return_type'), 'keep'],
  // Sales and Outstanding Payments read orders.final_invoice_amount; the Meesho order file has only the supplier's
  // discounted price, so that (x original quantity) is what the generic reports see until a settlement says otherwise.
  ['final_invoice_amount', 'r.supplier_order_value::numeric(14,2)', 'keep'],
  // Mapped from the SKU master exactly like the generic importer (listing SKU -> master SKU / category), scoped to the
  // Meesho and shared ('all') rows; a mapping already on the order is never replaced.
  ['vb_export_sku', 'm.master_sku', 'fill'],
  ['vb_export_category', 'm.category', 'fill'],
];

const RETURN_PROJECTION = [
  ['return_id', 'lr.return_event_id', 'set'],
  ['order_id', 'r.parent_order_id', 'set'],
  ['return_requested_date', 'lr.return_created_date', 'set'],
  ['return_status', 'lr.status_raw', 'keep'],
  ['return_reason', 'lr.return_reason', 'keep'],
  ['return_sub_reason', 'lr.return_sub_reason', 'keep'],
  ['return_type', RETURN_TYPE_TEXT_SQL('lr.return_type'), 'keep'],
  // An AWB Excel rounded to 15 digits is not a trustworthy tracking id; only an exact one is projected.
  ['reverse_logistics_tracking_id', "CASE WHEN lr.awb_confidence = 'exact' THEN lr.awb_display END", 'keep'],
  ['sku', 'lr.sku', 'keep'],
  ['product_title', 'lr.product_title', 'keep'],
  ['quantity', 'lr.returned_qty', 'set'],
];

// The generic returns importer replaces a stored row only for the same return, a later request, an undated stored row, or an
// active (known, not cancelled) request on the same date (RETURN_UPSERT_CONDITION in routes/upload.js). Same rule here.
const RETURN_REPLACES = `(existing.return_id = lr.return_event_id
          OR existing.return_requested_date IS NULL
          OR lr.return_created_date > existing.return_requested_date
          OR (lr.return_created_date = existing.return_requested_date AND COALESCE(lr.status_raw, '') NOT IN ('', 'cancelled')))`;
const RETURN_CONFLICT_WHERE = `(returns.return_id = EXCLUDED.return_id
          OR returns.return_requested_date IS NULL
          OR EXCLUDED.return_requested_date > returns.return_requested_date
          OR (EXCLUDED.return_requested_date = returns.return_requested_date AND COALESCE(EXCLUDED.return_status, '') NOT IN ('', 'cancelled')))`;

const resultOf = (table, [column, sql, mode]) => {
  if (mode === 'keep') return `COALESCE(${sql}, ${table}.${column})`;
  if (mode === 'fill') return `COALESCE(${table}.${column}, ${sql})`;
  return sql;
};

const LATEST_RETURN_CTE = keys => `
    lr AS (
      SELECT DISTINCT ON (e.suborder_no) e.*
      FROM meesho_return_events e
      WHERE e.seller_account = $1 ${scope(keys, 'e.suborder_no')}
      ORDER BY e.suborder_no, e.return_created_date DESC, e.return_event_id ${C}
    )`;

function ordersProjectionSql(keys) {
  const cols = ORDER_PROJECTION.map(([column]) => column);
  const [raw, norm] = keys ? [3, 4] : [2, 3]; // positions of the state map arrays after $1 (account) and $2 (keys)
  return `
    WITH ${LATEST_RETURN_CTE(keys).trim()}
    INSERT INTO orders (marketplace, seller_account, order_item_id, ${cols.join(', ')})
    SELECT 'meesho', r.seller_account, r.suborder_no, ${ORDER_PROJECTION.map(spec => resultOf('existing', spec)).join(',\n           ')}
    FROM meesho_suborder_rollup r
    LEFT JOIN lr ON lr.suborder_no = r.suborder_no
    LEFT JOIN unnest($${raw}::text[], $${norm}::text[]) AS st(raw, norm) ON st.raw = r.state
    LEFT JOIN LATERAL (
      SELECT sm.master_sku, sm.category FROM sku_master sm
      WHERE sm.listing_sku = r.sku AND sm.marketplace IN ('meesho', 'all')
      ORDER BY (sm.marketplace = 'meesho') DESC
      LIMIT 1
    ) m ON true
    LEFT JOIN orders existing
      ON existing.marketplace = 'meesho' AND existing.seller_account = r.seller_account AND existing.order_item_id = r.suborder_no
    WHERE r.seller_account = $1 ${scope(keys, 'r.suborder_no')}
      AND r.has_order
      AND (existing.id IS NULL
           OR (${cols.map(column => `existing.${column}`).join(', ')})
              IS DISTINCT FROM (${ORDER_PROJECTION.map(spec => resultOf('existing', spec)).join(', ')}))
    ON CONFLICT (marketplace, seller_account, order_item_id) DO UPDATE SET
      ${cols.map(column => `${column} = EXCLUDED.${column}`).join(',\n      ')}`;
}

function returnsProjectionSql(keys) {
  const cols = RETURN_PROJECTION.map(([column]) => column);
  return `
    WITH ${LATEST_RETURN_CTE(keys).trim()}
    INSERT INTO returns (marketplace, seller_account, order_item_id, ${cols.join(', ')})
    SELECT 'meesho', lr.seller_account, lr.suborder_no, ${RETURN_PROJECTION.map(spec => resultOf('existing', spec)).join(',\n           ')}
    FROM lr
    JOIN meesho_suborder_rollup r ON r.seller_account = lr.seller_account AND r.suborder_no = lr.suborder_no
    LEFT JOIN returns existing
      ON existing.marketplace = 'meesho' AND existing.seller_account = lr.seller_account AND existing.order_item_id = lr.suborder_no
    WHERE existing.id IS NULL
       OR (${RETURN_REPLACES}
           AND (${cols.map(column => `existing.${column}`).join(', ')})
               IS DISTINCT FROM (${RETURN_PROJECTION.map(spec => resultOf('existing', spec)).join(', ')}))
    ON CONFLICT (marketplace, seller_account, order_item_id) DO UPDATE SET
      ${cols.map(column => `${column} = EXCLUDED.${column}`).join(',\n      ')}
    WHERE ${RETURN_CONFLICT_WHERE}`;
}

/**
 * Recompute the Meesho read models for `keys` (suborder numbers; null = the whole account) inside the caller's transaction.
 * 1 flags + parent id, 2 drop identities with no event and no posting, 3 rollup rows, 4 projection into orders / returns.
 * @returns {Promise<{ suborders: number, rollupRows: number, ordersProjected: number, returnsProjected: number, removed: number }>}
 */
export async function refreshMeeshoDerived(client, { account, keys = null }) {
  if (typeof account !== 'string' || account.trim() === '') throw new TypeError('refreshMeeshoDerived needs a seller account');
  if (keys !== null && !Array.isArray(keys)) throw new TypeError('refreshMeeshoDerived keys must be an array of suborder numbers or null');
  const uniqueKeys = keys === null ? null : [...new Set(keys)];
  if (uniqueKeys && uniqueKeys.length === 0) return { suborders: 0, rollupRows: 0, ordersProjected: 0, returnsProjected: 0, removed: 0 };
  const params = uniqueKeys ? [account, uniqueKeys] : [account];

  // Re-entrant for the session that already holds it (the merge); protects a standalone rebuild.
  await client.query('SELECT pg_advisory_xact_lock($1)', [MEESHO_MERGE_LOCK_KEY]);
  await ensureOrdersAccountIdentityOn(client);

  await client.query(`
    UPDATE meesho_suborders s
    SET has_order = f.has_order, has_return = f.has_return, has_payment = f.has_payment,
        parent_order_id = f.parent_order_id, updated_at = NOW()
    FROM (
      SELECT x.seller_account, x.suborder_no,
             EXISTS (SELECT 1 FROM meesho_order_events e WHERE e.seller_account = x.seller_account AND e.suborder_no = x.suborder_no) AS has_order,
             EXISTS (SELECT 1 FROM meesho_return_events e WHERE e.seller_account = x.seller_account AND e.suborder_no = x.suborder_no) AS has_return,
             EXISTS (SELECT 1 FROM meesho_payment_postings e WHERE e.seller_account = x.seller_account AND e.suborder_no = x.suborder_no) AS has_payment,
             split_part(x.suborder_no, '_', 1) AS parent_order_id
      FROM meesho_suborders x
      WHERE x.seller_account = $1 ${scope(uniqueKeys, 'x.suborder_no')}
    ) f
    WHERE s.seller_account = f.seller_account AND s.suborder_no = f.suborder_no
      AND (s.has_order, s.has_return, s.has_payment, s.parent_order_id)
          IS DISTINCT FROM (f.has_order, f.has_return, f.has_payment, f.parent_order_id)`, params);

  // The rollup row and any stray event rows go with the identity (ON DELETE CASCADE).
  const removed = await client.query(`
    DELETE FROM meesho_suborders s
    WHERE s.seller_account = $1 ${scope(uniqueKeys, 's.suborder_no')}
      AND NOT s.has_order AND NOT s.has_return AND NOT s.has_payment`, params);

  await client.query(`
    DELETE FROM meesho_suborder_rollup r
    WHERE r.seller_account = $1 ${scope(uniqueKeys, 'r.suborder_no')}`, params);
  const rollup = await client.query(rollupInsertSql(uniqueKeys), params);

  // delivery_state goes through the same JS normalizer the generic importer uses; only the distinct raw values (a few dozen) travel.
  const states = await client.query(`
    SELECT DISTINCT r.state FROM meesho_suborder_rollup r
    WHERE r.seller_account = $1 ${scope(uniqueKeys, 'r.suborder_no')} AND r.state IS NOT NULL`, params);
  const raw = states.rows.map(row => row.state);
  const orders = await client.query(ordersProjectionSql(uniqueKeys), [...params, raw, raw.map(normalizeDeliveryState)]);
  const returns = await client.query(returnsProjectionSql(uniqueKeys), params);

  const { rows } = await client.query(`
    SELECT COUNT(*)::int AS n FROM meesho_suborders s
    WHERE s.seller_account = $1 ${scope(uniqueKeys, 's.suborder_no')}`, params);
  return {
    suborders: rows[0].n,
    rollupRows: rollup.rowCount,
    ordersProjected: orders.rowCount,
    returnsProjected: returns.rowCount,
    removed: removed.rowCount,
  };
}

export async function rebuildMeeshoAccount(client, account) {
  return refreshMeeshoDerived(client, { account, keys: null });
}
