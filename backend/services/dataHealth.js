// Data health: finds stored rows that show the marks of the upload-parsing and
// derivation bugs fixed with the data-optimization hardening, so an operator
// knows exactly what to re-upload (or repair) instead of re-uploading
// everything. Read-only except repairMyntraPaymentColumns. Every check is
// independent: one that fails (for example a table that does not exist yet) is
// reported as unavailable and the others still run.
import {
  MYNTRA_PAYMENT_ORDER_COLUMNS,
  resetOrdersWithoutMyntraPayment,
  restoreMyntraStatusesWithoutReverse,
} from './myntraSettlementReportingRollups.js';

const CHECKS = [
  {
    key: 'returns-before-order',
    title: 'Returns dated before their order',
    detail: 'A return cannot be requested before its order. These dates were most likely day/month-swapped by the old date parsing.',
    action: 'Re-upload the Orders and Returns files for these months; the new parsing replaces the swapped dates.',
    sql: `
      SELECT COALESCE(r.marketplace, 'flipkart') AS scope, COUNT(*)::int AS count,
             MIN(o.order_date)::text AS first_date, MAX(o.order_date)::text AS last_date
      FROM returns r
      JOIN orders o ON o.order_item_id = r.order_item_id
                   AND COALESCE(o.marketplace, 'flipkart') = COALESCE(r.marketplace, 'flipkart')
                   -- A Meesho suborder number is only unique within its seller account.
                   AND (o.marketplace IS DISTINCT FROM 'meesho' OR o.seller_account = r.seller_account)
      WHERE COALESCE(r.marketplace, 'flipkart') <> 'amazon'
        AND r.return_requested_date < o.order_date
      GROUP BY 1`,
  },
  {
    key: 'payment-before-order',
    title: 'Flipkart payments dated before their order',
    detail: 'A settlement cannot be paid before the order exists. Either the order date or the payment date was most likely day/month-swapped.',
    action: 'Re-upload the Orders file and the FK Settlement report for these months.',
    sql: `
      SELECT 'flipkart' AS scope, COUNT(*)::int AS count,
             MIN(o.order_date)::text AS first_date, MAX(o.order_date)::text AS last_date
      FROM fk_settlement_orders f
      JOIN orders o ON o.order_item_id = f.order_item_id
      WHERE f.payment_date < o.order_date
      HAVING COUNT(*) > 0`,
  },
  {
    key: 'invoice-payment-before-invoice',
    title: 'Marketplace payments dated before their invoice',
    detail: 'Payment-file rows paid before their invoice date — the signature of the old CSV date guessing (05/04 read as 4 May).',
    action: 'Re-upload the payment / invoice files (CSV) for these accounts.',
    sql: `
      SELECT marketplace || COALESCE(' / ' || NULLIF(seller_account, 'default'), '') AS scope, COUNT(*)::int AS count,
             MIN(invoice_date)::text AS first_date, MAX(invoice_date)::text AS last_date
      FROM mp_invoices
      WHERE payment_date IS NOT NULL AND invoice_date IS NOT NULL AND payment_date < invoice_date
      GROUP BY 1`,
  },
  {
    key: 'future-dates',
    title: 'Dates in the future',
    detail: 'Order, return or invoice dates after today usually mean a swapped day and month.',
    action: 'Re-upload the files that contain these rows.',
    sql: `
      SELECT 'orders' AS scope, COUNT(*)::int AS count, MIN(order_date)::text AS first_date, MAX(order_date)::text AS last_date
      FROM orders WHERE order_date > CURRENT_DATE + 1 HAVING COUNT(*) > 0
      UNION ALL
      SELECT 'returns', COUNT(*)::int, MIN(return_requested_date)::text, MAX(return_requested_date)::text
      FROM returns WHERE return_requested_date > CURRENT_DATE + 1 HAVING COUNT(*) > 0
      UNION ALL
      SELECT 'payment files', COUNT(*)::int, MIN(invoice_date)::text, MAX(invoice_date)::text
      FROM mp_invoices WHERE invoice_date > CURRENT_DATE + 1 OR payment_date > CURRENT_DATE + 1 HAVING COUNT(*) > 0`,
  },
  {
    key: 'rows-dropped-on-upload',
    title: 'Uploads that dropped rows for an invalid date or amount',
    detail: 'The old parsing rejected valid dates (4/25/26) and negative currency (-₹1,234). Rows skipped for those reasons are recovered by uploading the same file again.',
    action: 'Re-upload each listed file.',
    sql: `
      SELECT l.filename || ' (' || l.data_type || ', ' || TO_CHAR(l.uploaded_at, 'YYYY-MM-DD') || ')' AS scope,
             COUNT(*)::int AS count, NULL::text AS first_date, NULL::text AS last_date
      FROM upload_skipped_rows s
      JOIN upload_log l ON l.id = s.upload_log_id
      WHERE l.data_cleared_at IS NULL
        AND s.skip_reason ~* '(date|amount)'
        AND s.skip_reason ~* '(invalid|empty)'
        -- Native Meesho files quarantine unreadable rows on purpose (downloadable from the job); uploading the same file again never recovers them.
        AND l.data_type NOT IN ('meesho_orders', 'meesho_returns', 'meesho_settlements')
      GROUP BY l.id, l.filename, l.data_type, l.uploaded_at
      ORDER BY l.uploaded_at DESC
      LIMIT 50`,
  },
  {
    key: 'myntra-stale-payment-columns',
    title: 'Myntra orders still carrying removed payments',
    detail: 'Payment amounts left on orders whose Myntra payment rows were deleted or cleared before this fix.',
    action: 'Use "Repair" below; it clears only these orders’ payment columns.',
    repair: 'myntra-payment-columns',
    sql: `
      SELECT o.seller_account AS scope, COUNT(*)::int AS count,
             MIN(o.order_date)::text AS first_date, MAX(o.order_date)::text AS last_date
      FROM orders o
      WHERE o.marketplace = 'myntra'
        -- The same columns the repair clears, so the count matches what it fixes.
        AND (${MYNTRA_PAYMENT_ORDER_COLUMNS.map(column => `o.${column} IS NOT NULL`).join(' OR ')})
        AND NOT EXISTS (
          SELECT 1 FROM mp_invoices i
          WHERE i.marketplace = 'myntra'
            AND i.seller_account = o.seller_account
            AND i.order_line_id = o.order_item_id
            AND COALESCE(i.order_type, '') <> 'nod'
        )
      GROUP BY 1`,
  },
  {
    key: 'meesho-payment-before-order',
    title: 'Meesho payments dated before their order',
    detail: 'A Meesho payment cannot be made before the order exists. The order date or the payment date was most likely read the wrong way round.',
    action: 'Re-upload the Meesho Order file and the Payment workbook for these dates.',
    sql: `
      SELECT 'meesho / ' || p.seller_account AS scope, COUNT(*)::int AS count,
             MIN(r.first_order_date)::text AS first_date, MAX(r.first_order_date)::text AS last_date
      FROM meesho_payment_postings p
      JOIN meesho_suborder_rollup r ON r.seller_account = p.seller_account AND r.suborder_no = p.suborder_no
      WHERE r.first_order_date IS NOT NULL AND p.payment_date < r.first_order_date
      GROUP BY p.seller_account`,
  },
  {
    key: 'meesho-payment-without-order',
    title: 'Meesho payments whose order is missing from the Order file',
    detail: 'Only orders dated inside the uploaded Order file are counted: a payment for an older order is expected and not listed. These suborders were ordered on a day the Order file covers, but the file has no row for them.',
    action: 'Upload the Meesho Order file that covers these order dates.',
    sql: `
      WITH covered AS (
        SELECT seller_account, MIN(event_date) AS first_day, MAX(event_date) AS last_day
        FROM meesho_order_events GROUP BY seller_account
      )
      SELECT 'meesho / ' || p.seller_account AS scope, COUNT(DISTINCT p.suborder_no)::int AS count,
             MIN(p.order_datetime::date)::text AS first_date, MAX(p.order_datetime::date)::text AS last_date
      FROM meesho_payment_postings p
      JOIN covered c ON c.seller_account = p.seller_account
      JOIN meesho_suborders s ON s.seller_account = p.seller_account AND s.suborder_no = p.suborder_no AND NOT s.has_order
      WHERE p.order_datetime::date BETWEEN c.first_day AND c.last_day
      GROUP BY p.seller_account`,
  },
  {
    key: 'meesho-return-without-order',
    title: 'Meesho returns whose order is missing from the Order file',
    detail: 'Only returns of orders dispatched inside the uploaded Order file are counted: a return of an older order is expected and not listed.',
    action: 'Upload the Meesho Order file that covers these dispatch dates.',
    sql: `
      WITH covered AS (
        SELECT seller_account, MIN(event_date) AS first_day, MAX(event_date) AS last_day
        FROM meesho_order_events GROUP BY seller_account
      )
      SELECT 'meesho / ' || e.seller_account AS scope, COUNT(DISTINCT e.suborder_no)::int AS count,
             MIN(e.return_created_date)::text AS first_date, MAX(e.return_created_date)::text AS last_date
      FROM meesho_return_events e
      JOIN covered c ON c.seller_account = e.seller_account
      JOIN meesho_suborders s ON s.seller_account = e.seller_account AND s.suborder_no = e.suborder_no AND NOT s.has_order
      WHERE COALESCE(e.dispatch_date, e.return_created_date) BETWEEN c.first_day AND c.last_day
      GROUP BY e.seller_account`,
  },
  {
    key: 'meesho-future-dates',
    title: 'Meesho dates in the future',
    detail: 'Meesho order, return or payment dates after today usually mean the date was read with the day and month swapped.',
    action: 'Re-upload the Meesho file that contains these rows.',
    sql: `
      SELECT 'meesho orders / ' || seller_account AS scope, COUNT(*)::int AS count, MIN(event_date)::text AS first_date, MAX(event_date)::text AS last_date
      FROM meesho_order_events WHERE event_date > CURRENT_DATE + 1 GROUP BY seller_account
      UNION ALL
      SELECT 'meesho returns / ' || seller_account, COUNT(*)::int, MIN(return_created_date)::text, MAX(return_created_date)::text
      FROM meesho_return_events WHERE return_created_date > CURRENT_DATE + 1 GROUP BY seller_account
      UNION ALL
      SELECT 'meesho payments / ' || seller_account, COUNT(*)::int, MIN(payment_date)::text, MAX(payment_date)::text
      FROM meesho_payment_postings WHERE payment_date > CURRENT_DATE + 1 GROUP BY seller_account`,
  },
  {
    key: 'amazon-orders-before-shipment-ledger',
    title: 'Amazon orders imported before the shipment ledger',
    detail: 'An order whose shipments fell into two monthly Sale Orders files only kept the later file’s quantity and amount. These orders have no shipment history yet.',
    action: 'Re-upload every Sale Orders file imported before the shipment ledger existed. Until all of them are re-uploaded, these orders cover only the shipments of the files re-uploaded so far.',
    sql: `
      SELECT 'amazon' AS scope, COUNT(*)::int AS count,
             MIN(o.order_date)::text AS first_date, MAX(o.order_date)::text AS last_date
      FROM orders o
      WHERE o.marketplace = 'amazon'
        -- Only the Sale Orders upload writes product_amount (before and after
        -- the ledger). order_item_id cannot tell: the settlement backfill
        -- replaces the AMZ:<order>:<sku> key with Amazon's order item code.
        AND o.product_amount IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM amazon_sale_order_shipments s WHERE s.order_id = o.order_id AND s.sku = o.sku)
      HAVING COUNT(*) > 0`,
  },
];

export const DATA_HEALTH_CHECK_KEYS = CHECKS.map(check => check.key);

async function runCheck(pool, { sql, ...check }) {
  try {
    const { rows } = await pool.query(sql);
    const items = rows.filter(row => Number(row.count) > 0).map(row => ({
      scope: row.scope,
      count: Number(row.count),
      firstDate: row.first_date || null,
      lastDate: row.last_date || null,
    }));
    return { ...check, count: items.reduce((sum, item) => sum + item.count, 0), items };
  } catch (error) {
    return { ...check, count: 0, items: [], unavailable: error.message };
  }
}

export async function collectDataHealth(pool) {
  // One check at a time: each is a large join or full-table aggregate, and
  // running all of them together held seven pool connections while dashboards
  // competed for the same (fail-fast) pool.
  const results = [];
  for (const check of CHECKS) results.push(await runCheck(pool, check));
  return {
    checkedAt: new Date().toISOString(),
    issues: results.filter(result => result.count > 0).length,
    checks: results,
  };
}

/**
 * Clear payment columns of Myntra orders that have no payment row left, and
 * put back the status of orders whose only reverse payment was removed (the
 * backfill had set "Return Initiated"), as POST /invoices/backfill-myntra does.
 */
export async function repairMyntraPaymentColumns(pool) {
  const { ordersReset } = await resetOrdersWithoutMyntraPayment(pool, null, null);
  const { ordersRestored } = await restoreMyntraStatusesWithoutReverse(pool, null, null);
  return { ordersReset, ordersRestored };
}
