import express from 'express';
import { getPool } from '../db/index.js';
import { attachRcFees } from '../services/orderFeeService.js';
// GET /order/:id: the drawer's fee check is a drill-down of Payment Check's engine.
import { auditOrder, buildFeeAuditQuery, expectedFeesForOrder, loadRateCard, reconcileRow, toAuditOrder } from '../services/feeAudit.js';
import { amazonStatement, flipkartStatement, ledgerStatement } from '../services/orderStatement.js';
import { compareAmazonRows } from './amazonUpload.js';
import {
  COGS_JOINS, COGS_TOTAL_SQL, COGS_UNIT_SQL, NET_CASH_SQL, SETT_CTE as SHARED_SETT_CTE, SETT_FEE_SQL, applyChargesConfig,
} from '../services/settlementSql.js';
import { sameOrderSql } from '../services/orderScopeSql.js';
import { ORDER_SETTLEMENT_TOTALS_TABLE, SETTLEMENT_FEE_SUMS_SQL } from '../services/orderSettlementTotals.js';
import { nonOrderCashLinesSql } from '../services/statementCash.js';
import { forEachDbBatch } from '../utils/dbBatch.js';
import { optionalQueryText, pagination } from '../utils/requestParams.js';
import { invalidateReportCache, reportCacheMiddleware } from '../services/reportCache.js';
import { MASTER_CATEGORY_JOINS, MASTER_CATEGORY_SQL, masterCategoryFilterSql, masterCategoryScalarSql } from '../services/categorySql.js';
import { brandDisplaySql, brandKey, brandKeySql, brandRawSql } from '../services/brandSql.js';
import { meeshoAccountFrom, meeshoNonOrderLinesSql } from '../services/meeshoConsumerSql.js';
import { APPLICABLE_FIXED_FEE_ORDER_SQL, ORDER_FULFILMENT_SQL, ORDER_RATE_CATEGORY_SQL, ORDER_RATE_MARKETPLACE_SQL, BASE_FULFILMENT_SQL, collectionFulfilmentOrderSql, collectionFulfilmentWhereSql, orderMarketplaceFilterSql } from '../services/orderRateChannel.js';
import { payableStatusSql, RETURNED_STATUSES_SQL } from '../services/orderStatusSql.js';
import { RETURN_CLASS_LABELS, returnClassSql, returnQcSql } from '../services/returnClassSql.js';

const router = express.Router();

export function parseMarketplaceFilter(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') {
    const error = new Error('marketplace filter is invalid');
    error.status = 400;
    throw error;
  }

  const marketplace = value.trim().toLowerCase();
  if (!marketplace || marketplace === 'all') return null;
  if (!/^[a-z0-9][a-z0-9_-]{0,49}$/.test(marketplace)) {
    const error = new Error('marketplace filter is invalid');
    error.status = 400;
    throw error;
  }
  return marketplace;
}

// Read-only report endpoints in this router. They are pure functions of the
// query string (no per-user data) and each one aggregates the full order
// history, so they share the version-validated cache in services/reportCache.js.
// Paginated row lists (/orders, /returns, /sku-orders) are
// deliberately excluded: exports page through them LIST_MAX_PAGE_SIZE
// (10,000) rows at a time.
const REPORT_CACHE_PATHS = new Set([
  '/summary',
  '/sales-trend',
  '/return-trend',
  '/return-reasons',
  '/return-types',
  '/top-products',
  '/fee-breakdown',
  '/profit-analysis',
  '/profit-analysis/unmerged-skus',
  '/sku-return-summary',
  '/filters',
  '/brand-sales',
  '/brand-top-skus',
  '/settlement/summary',
  '/settlement/trend',
  '/settlement/unsettled-summary',
  '/settlement/non-order-detail',
  '/settlement/monthly-statement',
  '/settlement/sale-statement',
]);

/** Kept for existing imports; the cache is shared by every report router. */
export function invalidateDashboardReportCache() {
  invalidateReportCache();
}

router.use(reportCacheMiddleware(req => REPORT_CACHE_PATHS.has(req.path)));

// ── Filter helpers ─────────────────────────────────────────────────────────────
// Month filters compare the date column to a half-open range
// (col >= first day AND col < first day of next month). The previous
// TO_CHAR(col, 'YYYY-MM') = $n computed a string for every row and could not use
// the (marketplace, order_date) / payment_date indexes.
// Returns { where: 'AND col=$1 AND col=$2', values: [...] }
// Array.push() returns the new length (1-based), which is exactly the $N we need.
// The default category filter is the master category (services/categorySql.js)
// as scalar lookups, so it matches the breakdowns (CANONICAL_CATEGORY_SQL)
// even in queries without CATEGORY_JOINS. `columns` lets a query filter dates,
// marketplace and account on other expressions (see GET /returns).
function buildWhere(
  q,
  alias = 'o',
  categoryExpr = null,
  columns = {},
) {
  const conds = [];
  const values = [];
  const isRetJoin = alias.includes('ret');
  const mpCol = columns.marketplace || (isRetJoin ? 'COALESCE(o.marketplace, ret.marketplace)' : `${alias}.marketplace`);
  const saCol = columns.sellerAccount || (isRetJoin ? 'COALESCE(o.seller_account, ret.seller_account)' : `${alias}.seller_account`);
  const dateCol = columns.date || `${alias}.order_date`;

  if (q.startDate)   { conds.push(`${dateCol} >= $${values.push(q.startDate)}`); }
  if (q.endDate)     { conds.push(`${dateCol} <= $${values.push(q.endDate)}`); }
  if (q.category)    {
    const param = `$${values.push(q.category)}`;
    // Queries that already join the category tables pass their own expression; the rest get a set-based lookup.
    conds.push(categoryExpr ? `${categoryExpr} = ${param}` : masterCategoryFilterSql(alias, param, { nullable: columns.categoryNullable }));
  }
  if (q.region)      { conds.push(`${alias}.delivery_state = $${values.push(q.region)}`); }
  if (q.status)      { conds.push(`${alias}.orders_status = $${values.push(q.status)}`); }
  if (q.marketplace && q.marketplace !== 'all') {
    const mp = String(q.marketplace).trim().toLowerCase();
    if (mp === 'myntra_vb') {
      conds.push(`${mpCol} = 'myntra'`);
      conds.push(`COALESCE(${saCol}, 'myntra_vb') = 'myntra_vb'`);
    } else if (mp === 'myntra_ej') {
      conds.push(`${mpCol} = 'myntra'`);
      conds.push(`${saCol} = 'myntra_ej'`);
    } else {
      conds.push(`${mpCol} = $${values.push(mp)}`);
    }
  }
  const sellerAccount = q.sellerAccount || q.seller_account;
  if (sellerAccount && sellerAccount !== 'all' && sellerAccount !== 'default' && sellerAccount !== 'myntra_vb' && sellerAccount !== 'myntra_ej') {
    conds.push(`${saCol} = $${values.push(sellerAccount)}`);
  }
  if (q.brand)       { conds.push(`${brandKeySql(alias)} = $${values.push(brandKey(q.brand))}`); }
  return { where: conds.length ? 'AND ' + conds.join(' AND ') : '', values };
}

function periodExpr(groupBy, col) {
  const g = ['day', 'week', 'month'].includes(groupBy) ? groupBy : 'month';
  if (g === 'day')  return `TO_CHAR(${col}, 'YYYY-MM-DD')`;
  if (g === 'week') return `TO_CHAR(${col}, 'IYYY-"W"IW')`;
  return `TO_CHAR(${col}, 'YYYY-MM')`;
}

// Prefer shared SETT_CTE (single money definition)
// Largest page the list endpoints (orders, returns, settlement orders) serve.
// 100,000-row pages held ~100K rows x ~40 columns in memory (copied again by
// attachRcFees, then stringified); two at once could exhaust the 768 MB heap.
// Exports page through fetchAllPages, so they still get every row.
const LIST_MAX_PAGE_SIZE = 10_000;

const SETT_CTE = SHARED_SETT_CTE;

const MASTER_SKU_SQL = `COALESCE(sm_mp.master_sku, sm_all.master_sku, o.vb_export_sku, o.sku)`;
const CANONICAL_CATEGORY_SQL = MASTER_CATEGORY_SQL;
// The joins CANONICAL_CATEGORY_SQL reads (each matches at most one row).
const CATEGORY_JOINS = MASTER_CATEGORY_JOINS;

function asNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function round2(v) {
  return +asNum(v).toFixed(2);
}

function pct(part, total) {
  return asNum(total) > 0 ? +((asNum(part) / asNum(total)) * 100).toFixed(2) : 0;
}

const STATUS_EXPR = `
  CASE
    WHEN s.order_item_id IS NULL AND (o.orders_status IN ${RETURNED_STATUSES_SQL} OR o.return_type IS NOT NULL) THEN 'Returned / Cancelled'
    WHEN s.order_item_id IS NULL AND NOT (${payableStatusSql('o')}) THEN 'Not Payable'
    WHEN s.order_item_id IS NULL                                   THEN 'Unsettled'
    WHEN COALESCE(s.net_bank,0) < 0                                THEN 'Clawback'
    WHEN COALESCE(s.net_bank,0)=0 AND s.refund_count > 0           THEN 'Fully Returned'
    WHEN COALESCE(s.net_bank,0)>0 AND s.refund_count > 0           THEN 'Partial Return'
    WHEN COALESCE(s.net_bank,0) > 0                                THEN 'Settled'
    ELSE 'Pending'
  END`;

// ── POST /api/fetch ────────────────────────────────────────────────────────────
router.post('/fetch', async (req, res) => {
  try {
    const pool = getPool();
    const { rows } = await pool.query(`
      SELECT
        (SELECT COUNT(*) FROM orders)               AS "ordersCount",
        (SELECT COUNT(*) FROM returns)              AS "returnsCount",
        (SELECT COUNT(*) FROM unified_settlements) AS "settlementsCount"
    `);
    res.json({ ...rows[0], ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Every order item has exactly one outcome, so the outcomes add up to all of them. `kept` is what a marketplace pays a sale for: its
// unpaid part is `unsettledCount`, the rule of Outstanding Payments.
const ORDER_OUTCOMES = ['cancelled', 'courier', 'customer', 'other_return', 'not_delivered', 'kept'];
const ORDER_OUTCOME_SQL = `CASE
            WHEN ret.order_item_id IS NOT NULL THEN CASE ${returnClassSql('ret')}
              WHEN 'pre_dispatch' THEN 'cancelled' WHEN 'courier' THEN 'courier' WHEN 'customer' THEN 'customer' ELSE 'other_return' END
            WHEN o.orders_status = 'Cancelled' THEN 'cancelled'
            WHEN o.orders_status IN ('SH', 'PK', 'Lost', 'Disposed') THEN 'not_delivered'
            WHEN o.return_type IS NOT NULL OR NOT (${payableStatusSql('o')}) THEN 'other_return'
            ELSE 'kept' END`;

// A sale the marketplace still has to pay: not settled, cancelled, returned or in transit. Needs the aliases o, s and ret.
const UNPAID_SALE_SQL = `s.order_item_id IS NULL AND ${payableStatusSql('o')} AND o.return_type IS NULL AND ret.order_item_id IS NULL`;

// ── GET /api/summary ───────────────────────────────────────────────────────────
router.get('/summary', async (req, res) => {
  try {
    const pool = getPool();
    const { where, values } = buildWhere(req.query);
    // Grouped by return class and QC state first, so each CASE runs once per return, then added up.
    const { rows } = await pool.query(`
      ${SETT_CTE}
      SELECT
        COALESCE(SUM(orders), 0)                                             AS "totalOrders",
        COALESCE(SUM(revenue), 0)                                            AS "totalRevenue",
        COALESCE(SUM(revenue), 0)                                            AS "totalSaleAmount",
        -- Bank Received = net settlement cash (glossary). Legacy aliases below.
        COALESCE(SUM(net_bank), 0)                                           AS "bankReceived",
        -- Refunds debited in settlements (refund_amount is stored positive).
        COALESCE(SUM(refunds), 0)                                            AS "totalRefunds",
        COALESCE(SUM(commission), 0)                                         AS "totalCommission",
        COALESCE(SUM(fees), 0)                                               AS "totalFees",
        COALESCE(SUM(unsettled_count), 0)                                    AS "unsettledCount",
        COALESCE(SUM(unsettled_amount), 0)                                   AS "unsettledAmount",
        COALESCE(SUM(orders) FILTER (WHERE return_class IS NOT NULL), 0)     AS "returnCount",
        COALESCE(SUM(orders) FILTER (WHERE return_class = 'customer'), 0)    AS "customerReturns",
        COALESCE(SUM(orders) FILTER (WHERE return_class = 'courier'), 0)     AS "courierReturns",
        COALESCE(SUM(orders) FILTER (WHERE return_class = 'pre_dispatch'), 0)      AS "preDispatchCancellations",
        COALESCE(SUM(orders) FILTER (WHERE return_class = 'request_cancelled'), 0) AS "cancelledReturnRequests",
        COALESCE(SUM(orders) FILTER (WHERE return_class IN ('exchange', 'unclassified')), 0) AS "otherReturns",
        COALESCE(SUM(orders) FILTER (WHERE qc_state = 'good'), 0)            AS "goodReturns",
        COALESCE(SUM(orders) FILTER (WHERE qc_state = 'bad'), 0)             AS "badReturns",
        COALESCE(SUM(orders) FILTER (WHERE qc_state = 'pending'), 0)         AS "pendingCondition",
        COALESCE(SUM(orders) FILTER (WHERE qc_state = 'unclassified'), 0)    AS "unclassifiedCondition",
        COALESCE(SUM(orders) FILTER (WHERE qc_state = 'not_applicable'), 0)  AS "notApplicableCondition",
        ${ORDER_OUTCOMES.map(key => `JSONB_BUILD_OBJECT(
          'orders', COALESCE(SUM(orders) FILTER (WHERE outcome = '${key}'), 0),
          'amount', COALESCE(SUM(revenue) FILTER (WHERE outcome = '${key}'), 0)) AS "outcome_${key}"`).join(',\n        ')}
      FROM (
        SELECT
          CASE WHEN ret.order_item_id IS NOT NULL THEN ${returnClassSql('ret')} END AS return_class,
          CASE WHEN ret.order_item_id IS NOT NULL THEN ${returnQcSql('ret')} END    AS qc_state,
          ${ORDER_OUTCOME_SQL} AS outcome,
          COUNT(*)                    AS orders,
          SUM(o.final_invoice_amount) AS revenue,
          SUM(s.net_bank)             AS net_bank,
          SUM(s.refund_amount)        AS refunds,
          SUM(s.commission)           AS commission,
          SUM(COALESCE(s.fixed_fee,0)+COALESCE(s.collection_fee,0)+
              COALESCE(s.pick_pack_fee,0)+COALESCE(s.shipping_fee,0)+
              COALESCE(s.reverse_shipping,0)+COALESCE(s.franchise_fee,0)+
              COALESCE(s.tcs,0)+COALESCE(s.tds,0)+COALESCE(s.gst_on_mp_fees,0)+COALESCE(s.other_fee,0)) AS fees,
          COUNT(*) FILTER (WHERE ${UNPAID_SALE_SQL}) AS unsettled_count,
          SUM(o.final_invoice_amount) FILTER (WHERE ${UNPAID_SALE_SQL}) AS unsettled_amount
        FROM orders o
        LEFT JOIN order_returns ret ON ${sameOrderSql('ret')}
        LEFT JOIN sett s ON s.order_item_id = o.order_item_id
        WHERE 1=1 ${where}
        GROUP BY 1, 2, 3
      ) part
    `, values);
    const d = rows[0];
    const outcomes = {};
    for (const key of ORDER_OUTCOMES) {
      outcomes[key] = d[`outcome_${key}`];
      delete d[`outcome_${key}`];
    }
    const bankReceived = +(d.bankReceived) || 0;
    res.json({
      ...d,
      outcomes,
      bankReceived,
      // Legacy aliases — same value as bankReceived (do not invent a second number)
      myShare: bankReceived,
      totalSettlement: bankReceived,
      totalRefunds:      +d.totalRefunds      || 0,
      goodReturns:       +d.goodReturns       || 0,
      badReturns:        +d.badReturns        || 0,
      pendingCondition:  +d.pendingCondition  || 0,
      unclassifiedCondition:    +d.unclassifiedCondition    || 0,
      notApplicableCondition:   +d.notApplicableCondition   || 0,
      preDispatchCancellations: +d.preDispatchCancellations || 0,
      cancelledReturnRequests:  +d.cancelledReturnRequests  || 0,
      otherReturns:             +d.otherReturns             || 0,
      unsettledCount:    +d.unsettledCount    || 0,
      unsettledAmount:   +d.unsettledAmount   || 0,
      returnRate:    d.totalOrders > 0 ? (d.returnCount / d.totalOrders) * 100 : 0,
      avgOrderValue: d.totalOrders > 0 ? d.totalRevenue / d.totalOrders : 0,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// The newest period is usually still running, so it is compared with the same days of the period before it, whatever the date filter.
async function samePeriodBefore(pool, query, groupBy, lastDay) {
  const unit = ['day', 'week', 'month'].includes(groupBy) ? groupBy : 'month';
  const { where, values } = buildWhere({ ...query, startDate: undefined, endDate: undefined });
  const last = values.push(lastDay);
  const filterStart = values.push(query.startDate || null);
  const { rows } = await pool.query(`
    WITH period AS (
      SELECT DATE_TRUNC('${unit}', d.last)::date AS start, d.last::date AS last,
             (DATE_TRUNC('${unit}', d.last) - INTERVAL '1 ${unit}')::date AS previous_start,
             (DATE_TRUNC('${unit}', d.last) + INTERVAL '1 ${unit}')::date - 1 AS period_end
      FROM (SELECT $${last}::timestamp AS last) d
    ), span AS (
      SELECT GREATEST(start, $${filterStart}::date) AS first, last, previous_start + (GREATEST(start, $${filterStart}::date) - start) AS previous_first,
             CASE WHEN last = period_end THEN start - 1 ELSE LEAST(previous_start + (last - start), start - 1) END AS previous_last
      FROM period
    )
    SELECT TO_CHAR(first, 'YYYY-MM-DD') AS "from", TO_CHAR(last, 'YYYY-MM-DD') AS "to",
           TO_CHAR(previous_first, 'YYYY-MM-DD') AS "previousFrom", TO_CHAR(previous_last, 'YYYY-MM-DD') AS "previousTo",
           (SELECT COALESCE(SUM(o.final_invoice_amount), 0) FROM orders o
             WHERE o.order_date BETWEEN span.previous_first AND span.previous_last ${where}) AS "previousRevenue"
    FROM span
  `, values);
  return rows[0];
}

// ── GET /api/sales-trend ───────────────────────────────────────────────────────
router.get('/sales-trend', async (req, res) => {
  try {
    const pool = getPool();
    const { groupBy = 'month', ...q } = req.query;
    const { where, values } = buildWhere(q);
    const period = periodExpr(groupBy, 'o.order_date');
    const { rows } = await pool.query(`
      ${SETT_CTE}
      SELECT
        ${period}                                  AS period,
        COALESCE(SUM(o.final_invoice_amount), 0)   AS revenue,
        COALESCE(SUM(COALESCE(s.net_bank, 0)), 0)  AS "myShare",
        COUNT(*)                                   AS orders,
        COUNT(ret.order_item_id)                   AS returns,
        TO_CHAR(MAX(o.order_date), 'YYYY-MM-DD')   AS "lastDay"
      FROM orders o
      LEFT JOIN order_returns ret ON ${sameOrderSql('ret')}
      LEFT JOIN sett s ON s.order_item_id = o.order_item_id
      WHERE 1=1 ${where}
      GROUP BY ${period}
      HAVING COUNT(*) >= 1
      ORDER BY period
    `, values);
    const newest = rows.findLast(row => row.lastDay);
    if (newest) newest.comparison = await samePeriodBefore(pool, q, groupBy, newest.lastDay);
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/return-trend ──────────────────────────────────────────────────────
router.get('/return-trend', async (req, res) => {
  try {
    const pool = getPool();
    const { groupBy = 'month', ...q } = req.query;
    const { where, values } = buildWhere(q);
    const period = periodExpr(groupBy, 'o.order_date');
    const { rows } = await pool.query(`
      SELECT
        ${period}                                                                AS period,
        COUNT(*)                                                                 AS orders,
        COUNT(ret.order_item_id)                                                AS returns,
        COUNT(*) FILTER (WHERE ret.return_class = 'customer')                    AS "customerReturns",
        COUNT(*) FILTER (WHERE ret.return_class = 'courier')                     AS "courierReturns",
        COUNT(*) FILTER (WHERE ret.return_class NOT IN ('customer', 'courier'))  AS "otherReturns",
        CASE WHEN COUNT(*) > 0
          THEN ROUND((COUNT(ret.order_item_id)::numeric / COUNT(*) * 100), 1)
          ELSE 0 END                                                            AS "returnRate"
      FROM orders o
      LEFT JOIN (SELECT r.order_item_id, r.marketplace, r.seller_account, ${returnClassSql('r')} AS return_class FROM order_returns r) ret ON ${sameOrderSql('ret')}
      WHERE 1=1 ${where}
      GROUP BY ${period}
      HAVING COUNT(*) >= 5
      ORDER BY period
    `, values);
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/return-reasons ───────────────────────────────────────────────────
router.get('/return-reasons', async (req, res) => {
  try {
    const pool = getPool();
    const { where, values } = buildWhere(req.query);
    const { rows } = await pool.query(`
      SELECT
        COALESCE(ret.return_reason, 'Unknown') AS reason,
        COUNT(*)                               AS count,
        COALESCE(SUM(o.my_share), 0)           AS amount
      FROM orders o
      INNER JOIN order_returns ret ON ${sameOrderSql('ret')}
      WHERE 1=1 ${where}
      GROUP BY COALESCE(ret.return_reason, 'Unknown')
      ORDER BY count DESC
    `, values);
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/return-types ─────────────────────────────────────────────────────
router.get('/return-types', async (req, res) => {
  try {
    const pool = getPool();
    const { where, values } = buildWhere(req.query);
    const { rows } = await pool.query(`
      SELECT
        ${returnClassSql('ret')} AS type,
        COUNT(*)                 AS count
      FROM orders o
      INNER JOIN order_returns ret ON ${sameOrderSql('ret')}
      WHERE 1=1 ${where}
      GROUP BY 1
      ORDER BY count DESC
    `, values);
    res.json(rows.map(row => ({ ...row, label: RETURN_CLASS_LABELS[row.type] })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/top-products ─────────────────────────────────────────────────────
router.get('/top-products', async (req, res) => {
  try {
    const pool = getPool();
    const { limit = '10', ...q } = req.query;
    const { where, values } = buildWhere(q);
    const topLimit = Math.min(+limit || 10, 100);
    const { rows } = await pool.query(`
      ${SETT_CTE}
      SELECT
        o.sku, o.fsn, o.category,
        COALESCE(SUM(o.final_invoice_amount), 0) AS revenue,
        COALESCE(SUM(COALESCE(s.net_bank, 0)), 0) AS "myShare",
        SUM(COALESCE(o.qty, 1))                  AS units,
        COUNT(ret.order_item_id)                 AS returns,
        CASE WHEN SUM(COALESCE(o.qty,1)) > 0
          THEN (COUNT(ret.order_item_id)::float / SUM(COALESCE(o.qty,1))::float) * 100
          ELSE 0 END                             AS "returnRate"
      FROM orders o
      LEFT JOIN order_returns ret ON ${sameOrderSql('ret')}
      LEFT JOIN sett s ON s.order_item_id = o.order_item_id
      WHERE 1=1 ${where}
      GROUP BY o.sku, o.fsn, o.category
      ORDER BY revenue DESC
      LIMIT $${values.push(topLimit)}
    `, values);
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/fee-breakdown ────────────────────────────────────────────────────
router.get('/fee-breakdown', async (req, res) => {
  try {
    const pool = getPool();
    const { where, values } = buildWhere(req.query);
    const { rows } = await pool.query(`
      ${SETT_CTE}
      SELECT
        COALESCE(SUM(COALESCE(s.commission,0)), 0)        AS commission,
        COALESCE(SUM(COALESCE(s.fixed_fee,0)), 0)         AS "fixedFee",
        COALESCE(SUM(COALESCE(s.collection_fee,0)), 0)    AS "collectionFee",
        COALESCE(SUM(COALESCE(s.pick_pack_fee,0)), 0)     AS "pickPackFee",
        COALESCE(SUM(COALESCE(s.shipping_fee,0)), 0)      AS "shippingFee",
        COALESCE(SUM(COALESCE(s.reverse_shipping,0)), 0)  AS "reverseShipping",
        COALESCE(SUM(COALESCE(s.franchise_fee,0)), 0)     AS "franchiseFee",
        COALESCE(SUM(COALESCE(s.tcs,0)), 0)               AS tcs,
        COALESCE(SUM(COALESCE(s.tds,0)), 0)               AS tds,
        COALESCE(SUM(COALESCE(s.gst_on_mp_fees,0)), 0)    AS "gstOnMp",
        COALESCE(SUM(COALESCE(s.other_fee,0)), 0)         AS "otherFee"
      FROM orders o
      LEFT JOIN sett s ON s.order_item_id = o.order_item_id
      WHERE 1=1 ${where}
    `, values);
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/profit-analysis ──────────────────────────────────────────────────
// The only Profit & Loss report (/profit-loss redirects here in the UI).
// Every grouping uses the same money: Net Bank Receipt = SUM(NET_CASH_SQL),
// Gross Profit = Net Bank − COGS, fees = SETT_FEE_SQL (11 components).
// Groups: summary, trend, category, top listing SKUs, VB EXPORT SKUs,
// seller account, zone; summary.chargesAdjustment applies charges_config.
router.get('/profit-analysis', async (req, res) => {
  try {
    const pool = getPool();
    const { groupBy = 'month', sellerAccount, ...q } = req.query;
    const { where, values } = buildWhere(q, 'o', CANONICAL_CATEGORY_SQL);
    const period = periodExpr(groupBy, 'o.order_date');

    // Extra filter for seller_account (Myntra brand analysis)
    let acctWhere = '';
    if (sellerAccount && sellerAccount !== 'all') {
      acctWhere = ` AND COALESCE(o.seller_account,'default') = $${values.push(sellerAccount)}`;
    }

    const [sumRes, trendRes, catRes, skuRes, accountRes, zoneRes, vbSkuRes, unmergedRes, chargesRes] = await Promise.all([

      // ── Overall summary ──────────────────────────────────────────────────────
      pool.query(`
        ${SETT_CTE}
        SELECT
          COUNT(*)                                                AS "totalOrders",
          COALESCE(SUM(o.final_invoice_amount),0)                AS "grossRevenue",
          COALESCE(SUM(COALESCE(s.net_bank,0)),0)                AS "bankReceived",
          COALESCE(SUM(COALESCE(s.refund_amount,0)),0)           AS "totalRefunds",
          COALESCE(SUM(${NET_CASH_SQL}),0)                       AS "netBank",
          COALESCE(SUM(${COGS_TOTAL_SQL}), 0) AS "totalCogs",
          COALESCE(SUM(${SETT_FEE_SQL}),0)                       AS "fkTotalFees",
          COALESCE(SUM(COALESCE(s.franchise_fee,0)),0)           AS "fkFranchiseFee",
          -- FK-actual fees from settlement
          COALESCE(SUM(COALESCE(s.commission,0)),0)              AS "fkCommission",
          COALESCE(SUM(COALESCE(s.fixed_fee,0)),0)               AS "fkFixedFee",
          COALESCE(SUM(COALESCE(s.collection_fee,0)),0)          AS "fkCollectionFee",
          COALESCE(SUM(COALESCE(s.pick_pack_fee,0)),0)           AS "fkPickPack",
          COALESCE(SUM(COALESCE(s.shipping_fee,0)),0)            AS "fkShipping",
          COALESCE(SUM(COALESCE(s.reverse_shipping,0)),0)        AS "fkReverseShipping",
          COALESCE(SUM(COALESCE(s.tcs,0)),0)                     AS "fkTcs",
          COALESCE(SUM(COALESCE(s.tds,0)),0)                     AS "fkTds",
          COALESCE(SUM(COALESCE(s.gst_on_mp_fees,0)),0)          AS "fkGstOnFees",
          COALESCE(SUM(COALESCE(s.other_fee,0)),0)               AS "fkOtherFee",
          COUNT(ret.order_item_id)                               AS "returnCount",
          COUNT(DISTINCT COALESCE(o.seller_account,'default'))   AS "accountCount"
        FROM orders o
        LEFT JOIN sett s        ON s.order_item_id  = o.order_item_id
        LEFT JOIN order_returns ret ON ${sameOrderSql('ret')}
        ${COGS_JOINS}
        WHERE 1=1 ${where}${acctWhere}
      `, values),

      // ── Trend by period ──────────────────────────────────────────────────────
      pool.query(`
        ${SETT_CTE}
        SELECT
          ${period}                                              AS period,
          COUNT(*)                                               AS orders,
          COALESCE(SUM(o.final_invoice_amount),0)               AS revenue,
          COALESCE(SUM(COALESCE(s.net_bank,0)),0)               AS "bankReceived",
          COALESCE(SUM(COALESCE(s.refund_amount,0)),0)          AS refunds,
          COALESCE(SUM(${NET_CASH_SQL}),0)                      AS "netBank",
          COALESCE(SUM(${COGS_TOTAL_SQL}), 0) AS cogs,
          COALESCE(SUM(${SETT_FEE_SQL}),0)                      AS "fkTotalFees"
        FROM orders o
        LEFT JOIN sett s        ON s.order_item_id  = o.order_item_id
        ${COGS_JOINS}
        WHERE 1=1 ${where}${acctWhere}
        GROUP BY ${period}
        ORDER BY period
      `, values),

      // ── By category ──────────────────────────────────────────────────────────
      pool.query(`
        ${SETT_CTE}
        SELECT
          ${CANONICAL_CATEGORY_SQL} AS category,
          COUNT(*)                                              AS orders,
          COALESCE(SUM(o.final_invoice_amount),0)              AS revenue,
          COALESCE(SUM(COALESCE(s.net_bank,0)),0)              AS "bankReceived",
          COALESCE(SUM(COALESCE(s.refund_amount,0)),0)         AS refunds,
          COALESCE(SUM(${NET_CASH_SQL}),0)                     AS "netBank",
          COALESCE(SUM(${COGS_TOTAL_SQL}), 0) AS cogs,
          COALESCE(SUM(COALESCE(s.commission,0)),0)            AS commission,
          COALESCE(SUM(COALESCE(s.fixed_fee,0)),0)             AS "fixedFee",
          COALESCE(SUM(COALESCE(s.collection_fee,0)),0)        AS "collectionFee",
          COALESCE(SUM(${SETT_FEE_SQL}),0)                     AS "fkTotalFees",
          COUNT(ret.order_item_id)                             AS returns
        FROM orders o
        LEFT JOIN sett s        ON s.order_item_id  = o.order_item_id
        LEFT JOIN order_returns ret ON ${sameOrderSql('ret')}
        ${COGS_JOINS}
        WHERE 1=1 ${where}${acctWhere}
        GROUP BY ${CANONICAL_CATEGORY_SQL}
        ORDER BY revenue DESC
      `, values),

      // ── Top SKUs by revenue ───────────────────────────────────────────────────
      pool.query(`
        ${SETT_CTE}
        SELECT
          o.sku,
          ${MASTER_SKU_SQL} AS "masterSku",
          MAX(${CANONICAL_CATEGORY_SQL}) AS category,
          COUNT(*)                                              AS orders,
          SUM(COALESCE(o.qty,1))                               AS units,
          COALESCE(SUM(o.final_invoice_amount),0)              AS revenue,
          COALESCE(SUM(COALESCE(s.net_bank,0)),0)              AS "bankReceived",
          COALESCE(SUM(COALESCE(s.refund_amount,0)),0)         AS refunds,
          COALESCE(SUM(${NET_CASH_SQL}),0)                     AS "netBank",
          COALESCE(SUM(${COGS_TOTAL_SQL}), 0) AS cogs,
          COALESCE(SUM(${SETT_FEE_SQL}),0)                     AS "fkTotalFees",
          COUNT(ret.order_item_id)                              AS returns
        FROM orders o
        LEFT JOIN sett s        ON s.order_item_id  = o.order_item_id
        LEFT JOIN order_returns ret ON ${sameOrderSql('ret')}
        ${COGS_JOINS}
        WHERE 1=1 ${where}${acctWhere}
        GROUP BY o.sku, ${MASTER_SKU_SQL}
        ORDER BY revenue DESC
        LIMIT 30
      `, values),

      // ── By seller account (Myntra brand breakdown) ────────────────────────────
      pool.query(`
        ${SETT_CTE}
        SELECT
          COALESCE(o.seller_account,'default')                  AS "sellerAccount",
          COUNT(*)                                              AS orders,
          COALESCE(SUM(o.final_invoice_amount),0)              AS revenue,
          COALESCE(SUM(COALESCE(s.net_bank,0)),0)              AS "bankReceived",
          COALESCE(SUM(COALESCE(s.refund_amount,0)),0)         AS refunds,
          COALESCE(SUM(${NET_CASH_SQL}),0)                     AS "netBank",
          COALESCE(SUM(${COGS_TOTAL_SQL}), 0) AS cogs,
          COALESCE(SUM(${SETT_FEE_SQL}),0)                     AS "fkTotalFees",
          COUNT(ret.order_item_id)                             AS returns
        FROM orders o
        LEFT JOIN sett s        ON s.order_item_id  = o.order_item_id
        LEFT JOIN order_returns ret ON ${sameOrderSql('ret')}
        ${COGS_JOINS}
        WHERE 1=1 ${where}
        GROUP BY COALESCE(o.seller_account,'default')
        ORDER BY revenue DESC
      `, values.filter((_, i) => i < values.length - (sellerAccount && sellerAccount !== 'all' ? 1 : 0))),

      // ── By shipping zone ──────────────────────────────────────────────────────
      pool.query(`
        ${SETT_CTE}
        SELECT
          COALESCE(o.shipping_zone,'Unknown')                   AS "shippingZone",
          COUNT(*)                                              AS orders,
          COALESCE(SUM(o.final_invoice_amount),0)              AS revenue,
          COALESCE(SUM(COALESCE(s.net_bank,0)),0)              AS "bankReceived",
          COALESCE(SUM(COALESCE(s.refund_amount,0)),0)         AS refunds,
          COALESCE(SUM(${NET_CASH_SQL}),0)                     AS "netBank",
          COALESCE(SUM(${COGS_TOTAL_SQL}), 0) AS cogs,
          COALESCE(SUM(${SETT_FEE_SQL}),0)                     AS "fkTotalFees",
          COUNT(ret.order_item_id)                             AS returns
        FROM orders o
        LEFT JOIN sett s        ON s.order_item_id  = o.order_item_id
        LEFT JOIN order_returns ret ON ${sameOrderSql('ret')}
        ${COGS_JOINS}
        WHERE 1=1 ${where}${acctWhere}
        GROUP BY COALESCE(o.shipping_zone,'Unknown')
        ORDER BY revenue DESC
      `, values),
      // ── By VB EXPORT SKU (Consolidated Product Profitability) ────────────────
      pool.query(`
        ${SETT_CTE}
        SELECT
          ${MASTER_SKU_SQL} AS "vbExportSku",
          MAX(${CANONICAL_CATEGORY_SQL}) AS category,
          MAX(COALESCE(vsm.weight_slab, sm_all.weight_slab, sm_mp.weight_slab)) AS "weightSlab",
          COUNT(*)                                              AS orders,
          SUM(COALESCE(o.qty,1))                                AS units,
          COALESCE(SUM(o.final_invoice_amount),0)               AS revenue,
          COALESCE(SUM(COALESCE(s.net_bank,0)),0)               AS "bankReceived",
          COALESCE(SUM(COALESCE(s.refund_amount,0)),0)          AS refunds,
          COALESCE(SUM(${NET_CASH_SQL}),0)                      AS "netBank",
          COALESCE(SUM(${COGS_TOTAL_SQL}), 0)                   AS cogs,
          COALESCE(SUM(${SETT_FEE_SQL}),0)                      AS "fkTotalFees",
          COUNT(ret.order_item_id)                              AS returns,
          COUNT(DISTINCT o.sku)                                 AS "listingCount",
          ARRAY_AGG(DISTINCT o.sku) FILTER (WHERE o.sku IS NOT NULL) AS "listingSkus"
        FROM orders o
        LEFT JOIN sett s        ON s.order_item_id  = o.order_item_id
        LEFT JOIN order_returns ret ON ${sameOrderSql('ret')}
        ${COGS_JOINS}
        WHERE 1=1 ${where}${acctWhere}
        -- One row per VB EXPORT SKU (the table keys rows by it). Grouping by a
        -- unit COGS or slab split a SKU whose listings differ into duplicate rows.
        GROUP BY ${MASTER_SKU_SQL}
        ORDER BY revenue DESC
        LIMIT 100
      `, values),

      // ── Unmerged marketplace listings check (Trigger Alert) ─────────────────
      pool.query(`
        SELECT
          COUNT(DISTINCT o.sku)                    AS "unmergedSkuCount",
          COUNT(o.order_item_id)                   AS "unmergedOrderCount",
          COALESCE(SUM(o.final_invoice_amount), 0) AS "unmergedRevenue"
        FROM orders o
        -- The shared WHERE uses CANONICAL_CATEGORY_SQL, which needs these
        -- aliases; without them a category filter failed the whole report.
        ${CATEGORY_JOINS}
        WHERE 1=1 ${where}${acctWhere}
          -- NOT EXISTS, not a join on SKU alone: a SKU listed on two
          -- marketplaces counted each of its orders and rupees twice.
          AND (o.vb_export_sku IS NULL OR NOT EXISTS (SELECT 1 FROM sku_master sm WHERE sm.listing_sku = o.sku))
      `, values),

      // ── Admin charges settings (a failed read never fails the report) ────────
      pool.query('SELECT key, label, source, enabled, custom_type, custom_value FROM charges_config ORDER BY sort_order, id')
        .catch(err => ({ rows: null, error: err })),
    ]);

    // One profit rule for every grouping: Net Bank Receipt (NET_CASH_SQL) − COGS.
    // bankReceived stays the raw settled amount and is never overwritten.
    const withProfit = (r) => {
      const netBank = round2(r.netBank);
      const grossProfit = round2(netBank - asNum(r.cogs));
      return {
        ...r,
        bankReceived: asNum(r.bankReceived),
        refunds: asNum(r.refunds),
        netBank,
        grossProfit,
        profitMarginPct: pct(grossProfit, r.revenue),
        returnRate: asNum(r.orders) > 0 ? +((asNum(r.returns) / asNum(r.orders)) * 100).toFixed(1) : 0,
      };
    };

    // Build summary
    const d = sumRes.rows[0];
    const bankReceived   = asNum(d.bankReceived);
    const totalRefunds   = asNum(d.totalRefunds);
    const totalCogs      = asNum(d.totalCogs);
    const fkTotalFees    = round2(d.fkTotalFees);
    const netBank        = round2(d.netBank);
    const grossProfit    = round2(netBank - totalCogs);
    const grossRevenue   = asNum(d.grossRevenue);
    const totalOrders    = asNum(d.totalOrders);
    const profitMarginPct= pct(grossProfit, grossRevenue);
    const fees = {
      commission:  +d.fkCommission, fixedFee:   +d.fkFixedFee,
      collectionFee: +d.fkCollectionFee, pickPack: +d.fkPickPack,
      shipping: +d.fkShipping, reverseShipping: +d.fkReverseShipping,
      franchiseFee: +d.fkFranchiseFee,
      tcs: +d.fkTcs, tds: +d.fkTds, gstOnFees: +d.fkGstOnFees, otherFee: +d.fkOtherFee || 0,
    };

    const chargeRows = chargesRes.rows;
    if (!chargeRows) {
      console.warn('[profit-analysis] charges_config unavailable:', chargesRes.error?.message);
      // Do not cache a report that could not apply the charges settings.
      res.locals.reportCacheSkip = true;
    }
    const chargesAdjustment = chargeRows
      ? applyChargesConfig({ totalOrders, grossRevenue, netBank, totalCogs, fkTotalFees, fees }, chargeRows)
      : { applied: false, available: false };

    const trend = trendRes.rows.map(withProfit);
    const byCategory = catRes.rows.map(withProfit);
    const byAccount = accountRes.rows.map(withProfit);
    const byZone = zoneRes.rows.map(withProfit);

    const bySkuTop = skuRes.rows.map(r => {
      const row = withProfit(r);
      return {
        ...row,
        gpPerUnit: +r.units > 0 ? +(row.grossProfit / +r.units).toFixed(2) : 0,
        cogsPerUnit: +r.units > 0 ? +(+r.cogs / +r.units).toFixed(2) : 0,
        hasCogs: +r.cogs > 0,
      };
    });

    const byVbSkuTop = (vbSkuRes?.rows || []).map(r => {
      const row = withProfit(r);
      return {
        ...row,
        orders: +r.orders,
        units: +r.units,
        revenue: +r.revenue,
        bankReceived: +r.bankReceived,
        cogs: +r.cogs,
        fkTotalFees: +r.fkTotalFees,
        returns: +r.returns,
        gpPerUnit: +r.units > 0 ? +(row.grossProfit / +r.units).toFixed(2) : 0,
        // Same COGS as the row total (COGS_TOTAL_SQL), so unit and total never disagree.
        cogsPerUnit: +r.units > 0 ? +(+r.cogs / +r.units).toFixed(2) : 0,
        marginPct: +r.revenue > 0 ? +((row.grossProfit / +r.revenue) * 100).toFixed(1) : 0,
        hasCogs: +r.cogs > 0,
        listingCount: +r.listingCount || 1,
        listingSkus: r.listingSkus || [],
      };
    });

    const unmergedRow = unmergedRes?.rows?.[0] || {};
    const unmergedSummary = {
      unmergedSkuCount: +unmergedRow.unmergedSkuCount || 0,
      unmergedOrderCount: +unmergedRow.unmergedOrderCount || 0,
      unmergedRevenue: +unmergedRow.unmergedRevenue || 0,
    };

    const cogsConfigured = grossRevenue > 0 && totalCogs > 0;

    res.json({
      summary: {
        totalOrders, grossRevenue, bankReceived, totalRefunds, netBank,
        netMarginPct: pct(netBank, grossRevenue),
        totalCogs, fkTotalFees,
        grossProfit, profitMarginPct,
        returnCount: +d.returnCount,
        returnRate: totalOrders > 0 ? +((+d.returnCount / totalOrders)*100).toFixed(1) : 0,
        cogsConfigured,
        fees,
        chargesAdjustment,
      },
      trend,
      byCategory,
      bySkuTop,
      byVbSku: byVbSkuTop,
      byAccount,
      byZone,
      unmergedSummary,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/profit-analysis/unmerged-skus ─────────────────────────────────────
router.get('/profit-analysis/unmerged-skus', async (req, res) => {
  try {
    const pool = getPool();
    const { where, values } = buildWhere(req.query, 'o', CANONICAL_CATEGORY_SQL);
    const { rows } = await pool.query(`
      SELECT
        o.sku,
        o.marketplace,
        MAX(${CANONICAL_CATEGORY_SQL})           AS category,
        COUNT(o.order_item_id)                   AS order_count,
        SUM(COALESCE(o.qty, 1))                  AS units,
        COALESCE(SUM(o.final_invoice_amount), 0) AS total_revenue,
        MIN(o.order_date::text)                  AS first_seen,
        MAX(o.order_date::text)                  AS last_seen
      FROM orders o
      ${COGS_JOINS}
      WHERE 1=1 ${where}
        AND (o.vb_export_sku IS NULL OR NOT EXISTS (SELECT 1 FROM sku_master sm WHERE sm.listing_sku = o.sku))
      GROUP BY o.sku, o.marketplace
      ORDER BY order_count DESC
      LIMIT 200;
    `, values);
    res.json({ unmerged: rows, total: rows.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// The marketplace mapping wins over the 'all' mapping. One OR-join matched
// both when both existed and doubled every order, unit and return.
// sku_master is UNIQUE (marketplace, listing_sku), so each join adds at most one row.
const SKU_SUMMARY_MASTER_SKU = `COALESCE(sm_mp.master_sku, sm_all.master_sku, o.sku, 'Unknown')`;
const SKU_SUMMARY_MASTER_JOINS = `LEFT JOIN sku_master sm_mp ON sm_mp.listing_sku = o.sku AND sm_mp.marketplace = o.marketplace
      LEFT JOIN sku_master sm_all ON sm_all.listing_sku = o.sku AND sm_all.marketplace = 'all'`;

export function buildSkuReturnSummaryQuery(skuView = 'listing', where = '') {
  const normalizedSkuView = (skuView || 'listing').toLowerCase();
  let selectSku, groupBySku;
  const masterSku = SKU_SUMMARY_MASTER_SKU;
  if (normalizedSkuView === 'master') {
    selectSku   = `${masterSku} AS sku, NULL::text AS listing_sku`;
    groupBySku  = masterSku;
  } else if (normalizedSkuView === 'both') {
    selectSku   = `${masterSku} AS master_sku, COALESCE(o.sku, 'Unknown') AS sku`;
    groupBySku  = `${masterSku}, COALESCE(o.sku, 'Unknown')`;
  } else {
    // listing (default)
    selectSku   = `COALESCE(o.sku, 'Unknown') AS sku, NULL::text AS listing_sku`;
    groupBySku  = `COALESCE(o.sku, 'Unknown')`;
  }

  const skuJoin = normalizedSkuView !== 'listing' ? SKU_SUMMARY_MASTER_JOINS : '';

  const sql = `
      SELECT
        ${selectSku},
        TO_CHAR(DATE_TRUNC('month', o.order_date), 'Mon-YYYY')                AS month,
        DATE_TRUNC('month', o.order_date)                                     AS month_sort,
        SUM(COALESCE(o.qty, 1))                                               AS gross,
        COALESCE(SUM(COALESCE(r.quantity,1)) FILTER (WHERE ${returnClassSql('r')} = 'customer'), 0) AS returns,
        -- Units that never reached the customer: courier returns and cancellations before dispatch.
        COALESCE(SUM(COALESCE(r.quantity,1)) FILTER (WHERE ${returnClassSql('r')} IN ('courier', 'pre_dispatch')), 0) AS rto
      FROM orders o
      ${skuJoin}
      LEFT JOIN order_returns r
        ON ${sameOrderSql('r')}
        AND r.order_item_id NOT LIKE 'RET_%'
      WHERE 1=1 ${where}
      GROUP BY ${groupBySku}, DATE_TRUNC('month', o.order_date)
      ORDER BY DATE_TRUNC('month', o.order_date), SUM(COALESCE(o.qty,1)) DESC
  `;

  return { skuView: normalizedSkuView, selectSku, groupBySku, skuJoin, sql };
}

// ── GET /api/sku-return-summary ───────────────────────────────────────────────
// skuView: 'listing' (default) | 'master' | 'both'
router.get('/sku-return-summary', async (req, res) => {
  try {
    const pool = getPool();
    const { where, values } = buildWhere(req.query);
    const { sql, skuView } = buildSkuReturnSummaryQuery(req.query.skuView, where);
    const { rows } = await pool.query(sql, values);

    const data = rows.map(r => {
      const gross   = +r.gross;
      const returns = +r.returns;
      const rto     = +r.rto;
      const net     = gross - returns - rto;
      return {
        sku:        r.sku,
        masterSku:  skuView === 'both' ? r.master_sku : null,
        month:      r.month,
        gross,
        returns,
        rto,
        net,
        returnPct:  gross > 0 ? +((returns + rto) / gross * 100).toFixed(2) : 0,
      };
    });

    const months = [...new Set(rows.map(r => r.month))];
    res.json({ months, data, skuView });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/filters ──────────────────────────────────────────────────────────
router.get('/filters', async (req, res) => {
  try {
    const pool = getPool();
    const { rows } = await pool.query(`
      SELECT DISTINCT category AS val, 'category' AS type FROM (
        SELECT category FROM vb_sku_master WHERE category IS NOT NULL AND category <> ''
        UNION
        SELECT category FROM sku_master WHERE category IS NOT NULL AND category <> ''
        UNION
        SELECT vb_export_category FROM orders WHERE vb_export_category IS NOT NULL AND vb_export_category <> ''
        UNION
        SELECT category FROM orders WHERE category IS NOT NULL AND category <> ''
      ) cats
      UNION ALL
      SELECT DISTINCT delivery_state  AS val,'region'         AS type FROM orders WHERE delivery_state  IS NOT NULL
      UNION ALL
      SELECT DISTINCT orders_status   AS val,'status'         AS type FROM orders WHERE orders_status   IS NOT NULL
      UNION ALL
      SELECT DISTINCT selling_channel AS val,'sellingChannel' AS type FROM orders WHERE selling_channel IS NOT NULL
      UNION ALL
      SELECT DISTINCT fulfilment_type AS val,'fulfilmentType' AS type FROM orders WHERE fulfilment_type IS NOT NULL
      UNION ALL
      SELECT raw_brand AS val,'brand' AS type FROM (
        SELECT DISTINCT ON (brand_key) raw_brand
        FROM (
          SELECT ${brandKeySql('o')} AS brand_key, ${brandRawSql('o')} AS raw_brand, COUNT(*) AS c
          FROM orders o
          WHERE o.brand_name IS NOT NULL AND BTRIM(o.brand_name) <> ''
          GROUP BY brand_key, raw_brand
        ) brand_counts
        ORDER BY brand_key, c DESC, raw_brand COLLATE "C"
      ) brands
      UNION ALL
      SELECT DISTINCT marketplace     AS val,'marketplace'    AS type FROM orders WHERE marketplace     IS NOT NULL
    `);
    const g = (t) => rows.filter(r => r.type === t).map(r => r.val).sort();
    res.json({
      categories:      g('category'),
      regions:         g('region'),
      statuses:        g('status'),
      sellingChannels: g('sellingChannel'),
      fulfilmentTypes: g('fulfilmentType'),
      brands:          g('brand'),
      marketplaces:    g('marketplace'),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/orders ───────────────────────────────────────────────────────────
router.get('/orders', async (req, res) => {
  try {
    const pool = getPool();
    const { page, pageSize, offset } = pagination(req.query, { defaultPageSize: 50, maxPageSize: LIST_MAX_PAGE_SIZE });
    const includeRc = req.query.includeRc !== 'false';  // default true
    const { where, values } = buildWhere(req.query);

    // Pick the page's ids first: joining every matching order before LIMIT read the whole history for 50 rows.
    const sort = 'ORDER BY o.order_date DESC NULLS LAST, o.order_item_id, o.id';
    // A category is looked up in one pass first: walking the sort index and probing it per order took 5 s
    // for a rare category, because the planner cannot estimate how many orders one matches.
    const matching = `FROM orders o WHERE 1=1 ${where}`;
    const source = req.query.category
      ? `WITH m AS MATERIALIZED (SELECT o.id, o.order_item_id, o.order_date ${matching}) SELECT o.id, o.order_item_id FROM m o`
      : `SELECT o.id, o.order_item_id ${matching}`;
    const [pageRes, cnt] = await Promise.all([
      pool.query(
        `${source} ${sort} LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
        [...values, pageSize, offset],
      ),
      pool.query(`SELECT COUNT(*) AS total FROM orders o WHERE 1=1 ${where}`, values),
    ]);
    const data = await pool.query(`
        SELECT
          o.order_item_id         AS "orderItemId",
          o.order_id              AS "orderId",
          TO_CHAR(COALESCE(o.order_date, ost.payment_date), 'YYYY-MM-DD') AS "orderDate",
          o.sku, o.fsn, o.category,
          COALESCE(NULLIF(o.brand, ''), o.brand_name) AS "brandName",
          o.weight_slab         AS "weightSlab",
          o.marketplace,
          COALESCE(o.seller_account, 'default') AS "sellerAccount",
          o.fulfilment_type       AS "fulfilmentType",
          o.shipping_zone         AS "shippingZone",
          o.order_type            AS "orderType",
          o.delivery_state        AS "deliveryState",
          o.orders_status         AS "ordersStatus",
          o.qty,
          o.final_invoice_amount  AS "finalInvoiceAmount",
          o.total_share_amount    AS "totalShareAmount",
          -- Fee-audit price base for the rate-card estimate (services/feeAudit.js).
          ost.settled_sale_amount AS "settledSaleAmount",
          ost.settled_quantity AS "settledQuantity",
          COALESCE(NULLIF(o.my_share, 0), ost.net_bank, 0) AS "myShare",
          COALESCE(NULLIF(o.commission, 0), ost.commission, 0) AS "commission",
          COALESCE(NULLIF(ost.fixed_fee, 0), o.fixed_fee, 0) AS "fixedFee",
          COALESCE(NULLIF(ost.collection_fee, 0), o.collection_fee, 0) AS "collectionFee",
          COALESCE(NULLIF(ost.pick_pack_fee, 0), o.pick_pack_fee, 0) AS "pickPackFee",
          COALESCE(NULLIF(ost.shipping_fee, 0), o.shipping_fee, 0) AS "shippingFee",
          COALESCE(NULLIF(ost.reverse_shipping, 0), o.reverse_shipping, 0) AS "reverseShipping",
          COALESCE(NULLIF(ost.franchise_fee, 0), o.franchise, 0) AS "franchise",
          COALESCE(NULLIF(o.settlement_amount, 0), ost.net_bank, 0) AS "settlementAmount",
          ret.return_status       AS "returnStatus",
          ret.return_type         AS "returnType",
          ret.return_reason       AS "returnReason",
          ret.return_sub_reason   AS "returnSubReason",
          TO_CHAR(ret.return_requested_date, 'YYYY-MM-DD') AS "returnRequestedDate",
          TO_CHAR(ret.return_approval_date, 'YYYY-MM-DD') AS "returnApprovalDate",
          ret.return_result       AS "returnResult",
          ret.return_expectation  AS "returnExpectation",
          ret.reverse_logistics_tracking_id AS "reverseLogisticsTrackingId",
          ret.return_completion_type AS "returnCompletionType",
          ret.final_condition     AS "finalCondition",
          -- COGS prefers SKU master, then catalog-level fallback.
          ${COGS_UNIT_SQL} AS cogs,
          ${MASTER_SKU_SQL} AS "masterSku"
        FROM orders o
        LEFT JOIN order_settlement_totals ost ON ost.order_item_id = o.order_item_id
        -- One return row per order: the latest one of the same seller.
        LEFT JOIN LATERAL (
          SELECT * FROM order_returns r WHERE ${sameOrderSql('r')}
          ORDER BY r.return_requested_date DESC NULLS LAST, r.id LIMIT 1
        ) ret ON TRUE
        ${COGS_JOINS}
        WHERE o.id = ANY($1::bigint[])
        ${sort}
      `, [pageRes.rows.map(row => row.id)]);

    // Attach RC fees for pages small enough to compute quickly (skip for bulk exports)
    const rows = (includeRc && data.rows.length <= 100000)
      ? await attachRcFees(data.rows)
      : data.rows;

    res.json({ total: +cnt.rows[0].total, data: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/sku-orders ───────────────────────────────────────────────────────
// All orders + return info for a specific SKU, paginated
// The SKU summary's Master SKU rows carry the master SKU, so their drill-down
// matches through the same sku_master mapping the summary groups by.
export function buildSkuOrdersFilter(skuView) {
  return String(skuView || '').toLowerCase() === 'master'
    ? { join: SKU_SUMMARY_MASTER_JOINS, match: `${SKU_SUMMARY_MASTER_SKU} = $1` }
    : { join: '', match: 'o.sku = $1' };
}

router.get('/sku-orders', async (req, res) => {
  try {
    const pool     = getPool();
    const sku      = req.query.sku || '';
    const skuFilter = buildSkuOrdersFilter(req.query.skuView);
    const { page, offset } = pagination(req.query, { defaultPageSize: 50, maxPageSize: 50 });
    const pageSize = 50;

    const [data, cnt, summary] = await Promise.all([
      pool.query(`
        SELECT
          o.order_item_id                                        AS "orderItemId",
          TO_CHAR(COALESCE(o.order_date, ost.payment_date), 'DD-Mon-YYYY') AS "orderDate",
          o.category,
          o.delivery_state                                       AS "deliveryState",
          o.orders_status                                        AS "orderStatus",
          o.final_invoice_amount                                 AS "invoiceAmount",
          COALESCE(NULLIF(o.my_share, 0), ost.net_bank, 0)       AS "myShare",
          ret.return_type                                        AS "returnType",
          ret.return_reason                                      AS "returnReason",
          ret.return_status                                      AS "returnStatus",
          ret.return_completion_type                             AS "returnCompletionType",
          TO_CHAR(ret.return_requested_date, 'DD-Mon-YYYY')     AS "returnDate"
        FROM orders o
        LEFT JOIN order_settlement_totals ost ON ost.order_item_id = o.order_item_id
        LEFT JOIN order_returns ret ON ${sameOrderSql('ret')}
        ${skuFilter.join}
        WHERE ${skuFilter.match}
        ORDER BY o.order_date DESC NULLS LAST, o.order_item_id
        LIMIT $2 OFFSET $3
      `, [sku, pageSize, offset]),
      pool.query(`SELECT COUNT(*) AS total FROM orders o ${skuFilter.join} WHERE ${skuFilter.match}`, [sku]),
      pool.query(`
        SELECT
          COUNT(*)                                                                    AS "totalOrders",
          COALESCE(SUM(o.final_invoice_amount), 0)                                  AS "totalInvoice",
          COALESCE(SUM(o.my_share), 0)                                              AS "totalMyShare",
          COUNT(ret.order_item_id)                                                   AS "returnCount",
          COUNT(ret.order_item_id) FILTER (WHERE ${returnClassSql('ret')} = 'customer') AS "customerReturns",
          COUNT(ret.order_item_id) FILTER (WHERE ${returnClassSql('ret')} IN ('courier', 'pre_dispatch')) AS "courierReturns"
        FROM orders o
        LEFT JOIN order_returns ret ON ${sameOrderSql('ret')}
        ${skuFilter.join}
        WHERE ${skuFilter.match}
      `, [sku]),
    ]);

    const s = summary.rows[0];
    res.json({
      sku,
      total:          +cnt.rows[0].total,
      totalOrders:    +s.totalOrders,
      totalInvoice:   +s.totalInvoice  || 0,
      totalMyShare:   +s.totalMyShare  || 0,
      returnCount:    +s.returnCount,
      customerReturns:+s.customerReturns,
      courierReturns: +s.courierReturns,
      returnRate:     s.totalOrders > 0 ? +(s.returnCount / s.totalOrders * 100).toFixed(1) : 0,
      data: data.rows,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// The order a stored return belongs to, at most one per return. Amazon return
// rows carry the LPN/RMA in order_item_id and link by (order_id, sku), exactly
// like the order_returns view; every other marketplace links by order item id
// (synthetic RET_* keys never match an order) within its own marketplace and
// seller account.
export const RETURN_ORDER_JOIN = `
        LEFT JOIN LATERAL (
          SELECT matched.*
          FROM (
            SELECT o1.* FROM orders o1
            WHERE ret.marketplace IS DISTINCT FROM 'amazon'
              AND ret.order_item_id NOT LIKE 'RET\\_%'
              AND ${sameOrderSql('o1', 'ret')}
            UNION ALL
            SELECT o2.* FROM orders o2
            WHERE ret.marketplace = 'amazon'
              AND o2.marketplace = 'amazon'
              AND o2.order_id = ret.order_id
              AND o2.sku = ret.sku
          ) matched
          ORDER BY (matched.marketplace IS NOT DISTINCT FROM ret.marketplace) DESC, matched.order_date DESC NULLS LAST, matched.id
          LIMIT 1
        ) o ON TRUE`;

/**
 * The unfiltered counts of RETURN_ORDER_JOIN, set-based (4 s of per-return lookups on 344k returns otherwise).
 * Amazon picks the same order per (order_id, sku) as the join does; order_item_id is unique for the rest.
 */
export const RETURN_COUNTS_SQL = `
  SELECT COUNT(*) AS total, COUNT(DISTINCT COALESCE(o1.id, o2.id)) AS orders,
         COUNT(*) FILTER (WHERE o1.id IS NULL AND o2.id IS NULL) AS unmatched
  FROM returns ret
  LEFT JOIN orders o1
    ON ret.marketplace IS DISTINCT FROM 'amazon' AND ret.order_item_id NOT LIKE 'RET\\_%' AND ${sameOrderSql('o1', 'ret')}
  LEFT JOIN (
    SELECT DISTINCT ON (order_id, sku) id, order_id, sku FROM orders WHERE marketplace = 'amazon'
    ORDER BY order_id, sku, order_date DESC NULLS LAST, id
  ) o2 ON ret.marketplace = 'amazon' AND o2.order_id = ret.order_id AND o2.sku = ret.sku`;

// ── GET /api/returns ──────────────────────────────────────────────────────────
/**
 * SQL for the Returns list and its count. Every return is listed, matched to
 * its order or not. Marketplace and account come from the return itself when no
 * order matched, and the date range applies to the order date, or to the
 * return date for unmatched returns. Filtering on o.* alone silently turned
 * the LEFT JOIN into an inner join: with any filter set, Amazon returns (whose
 * order_item_id is the LPN/RMA) and every unmatched return disappeared.
 */
export function buildReturnsListQueries(query, { pageSize, offset }) {
  const columns = {
    date: 'COALESCE(o.order_date, ret.return_requested_date)',
    marketplace: 'COALESCE(o.marketplace, ret.marketplace)',
    sellerAccount: 'COALESCE(o.seller_account, ret.seller_account)',
    categoryNullable: true,
  };
  // The page reads returns newest first and stops at LIMIT, so it tests the category row by row; the count
  // reads every return, so it looks the category up in one pass. Both bind the same values.
  const { where, values } = buildWhere(query, 'o', masterCategoryScalarSql('o'), columns);
  const count = buildWhere(query, 'o', null, columns);
  const countValues = count.values;
  const dataSql = `
        SELECT
          COALESCE(ret.order_item_id, o.order_item_id)        AS "orderItemId",
          COALESCE(o.order_id, ret.order_id)                   AS "orderId",
          TO_CHAR(o.order_date, 'DD-Mon-YYYY')                AS "orderDate",
          COALESCE(o.sku, ret.sku)                             AS sku,
          ${masterCategoryScalarSql('o')}                      AS category,
          o.delivery_state                                     AS "deliveryState",
          o.final_invoice_amount                               AS "finalInvoiceAmount",
          COALESCE(o.my_share, 0)                              AS "myShare",
          ret.return_id                                        AS "returnId",
          ret.return_type                                      AS "returnType",
          ret.return_reason                                    AS "returnReason",
          ret.return_sub_reason                                AS "returnSubReason",
          ret.return_status                                    AS "returnStatus",
          ret.return_completion_type                           AS "returnCompletionType",
          ret.final_condition                                  AS "finalCondition",
          TO_CHAR(ret.return_requested_date, 'DD-Mon-YYYY')   AS "returnDate"
        FROM returns ret
        ${RETURN_ORDER_JOIN}
        WHERE 1=1 ${where}
        ORDER BY ret.return_requested_date DESC NULLS LAST, o.order_date DESC NULLS LAST, ret.order_item_id, ret.id
        LIMIT $${values.push(pageSize)} OFFSET $${values.push(offset)}
      `;
  // Filters read the matched order, so they need the per-return match; without any, two hash joins count the same.
  const countSql = count.where
    ? `
        SELECT COUNT(*) AS total, COUNT(DISTINCT o.id) AS orders, COUNT(*) FILTER (WHERE o.id IS NULL) AS unmatched
        FROM returns ret
        ${RETURN_ORDER_JOIN}
        WHERE 1=1 ${count.where}
      `
    : RETURN_COUNTS_SQL;
  return { dataSql, dataValues: values, countSql, countValues };
}

router.get('/returns', async (req, res) => {
  try {
    const pool = getPool();
    const { pageSize, offset } = pagination(req.query, { defaultPageSize: 50, maxPageSize: LIST_MAX_PAGE_SIZE });
    const { dataSql, dataValues, countSql, countValues } = buildReturnsListQueries(req.query, { pageSize, offset });
    const [data, cnt] = await Promise.all([
      pool.query(dataSql, dataValues),
      pool.query(countSql, countValues),
    ]);
    // orders + unmatched + further records of the same order = total, so the list ties to the Returns headline.
    const { total, orders, unmatched } = cnt.rows[0];
    res.json({ total: +total, orders: +orders, unmatched: +unmatched, data: data.rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/settlement/summary ───────────────────────────────────────────────
router.get('/settlement/summary', async (req, res) => {
  try {
    const pool = getPool();
    const { where, values } = buildWhere(req.query);
    const { rows } = await pool.query(`
      ${SETT_CTE}
      SELECT
        COUNT(*) AS "totalOrders",
        SUM(CASE WHEN s.order_item_id IS NOT NULL AND COALESCE(s.net_bank,0)>0 AND s.refund_count=0 THEN 1 ELSE 0 END) AS "settledCount",
        SUM(CASE WHEN s.order_item_id IS NOT NULL AND COALESCE(s.net_bank,0)>0 AND s.refund_count>0 THEN 1 ELSE 0 END) AS "partialReturnCount",
        SUM(CASE WHEN s.order_item_id IS NOT NULL AND COALESCE(s.net_bank,0)=0 AND s.refund_count>0 THEN 1 ELSE 0 END) AS "fullyReturnedCount",
        SUM(CASE WHEN s.order_item_id IS NOT NULL AND COALESCE(s.net_bank,0)<0                       THEN 1 ELSE 0 END) AS "clawbackCount",
        SUM(CASE WHEN ${UNPAID_SALE_SQL} THEN 1 ELSE 0 END) AS "unsettledCount",
        COALESCE(SUM(CASE WHEN COALESCE(s.net_bank,0)>0 THEN s.net_bank ELSE 0 END),0)       AS "totalBankReceived",
        COALESCE(SUM(CASE WHEN COALESCE(s.net_bank,0)<0 THEN ABS(s.net_bank) ELSE 0 END),0)  AS "totalDeducted",
        COALESCE(SUM(COALESCE(s.net_bank,0)),0)                                               AS "netBank",
        COALESCE(SUM(COALESCE(s.refund_amount,0)),0)                                          AS "totalRefundAmount",
        CASE WHEN COUNT(*) > 0
          THEN SUM(CASE WHEN s.order_item_id IS NOT NULL THEN 1 ELSE 0 END)::float/COUNT(*)*100
          ELSE 0 END AS "settlementRate"
      FROM orders o
      LEFT JOIN sett s ON s.order_item_id = o.order_item_id
      LEFT JOIN order_returns ret ON ${sameOrderSql('ret')}
      WHERE 1=1 ${where}
    `, values);
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/settlement/trend ─────────────────────────────────────────────────
router.get('/settlement/trend', async (req, res) => {
  try {
    const pool = getPool();
    const { groupBy = 'month', startDate, endDate } = req.query;
    const conds = [];
    const values = [];
    if (startDate) { conds.push(`fs.payment_date >= $${values.push(startDate)}`); }
    if (endDate)   { conds.push(`fs.payment_date <= $${values.push(endDate)}`);   }
    const where  = conds.length ? 'AND ' + conds.join(' AND ') : '';
    const period = periodExpr(groupBy, 'fs.payment_date');
    const { rows } = await pool.query(`
      SELECT
        ${period} AS period,
        SUM(CASE WHEN fs.bank_settlement>0 THEN fs.bank_settlement ELSE 0 END)      AS received,
        SUM(CASE WHEN fs.bank_settlement<0 THEN ABS(fs.bank_settlement) ELSE 0 END) AS deducted,
        SUM(fs.bank_settlement)                                                      AS net,
        COUNT(CASE WHEN fs.bank_settlement>0 THEN 1 END)                             AS count
      FROM unified_settlements fs
      WHERE 1=1 ${where}
      GROUP BY ${period}
      ORDER BY period
    `, values);
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/settlement/unsettled-summary ─────────────────────────────────────
router.get('/settlement/unsettled-summary', async (req, res) => {
  try {
    const pool = getPool();
    const { where, values } = buildWhere(req.query, 'o', CANONICAL_CATEGORY_SQL);

    const [bycat, tot] = await Promise.all([
      pool.query(`
        SELECT
          ${CANONICAL_CATEGORY_SQL} AS category,
          COUNT(*)                             AS count,
          COALESCE(SUM(o.final_invoice_amount),0) AS "orderAmount"
        FROM orders o
        ${COGS_JOINS}
        WHERE NOT EXISTS (SELECT 1 FROM ${ORDER_SETTLEMENT_TOTALS_TABLE} fs WHERE fs.order_item_id=o.order_item_id)
        AND ${payableStatusSql('o')}
        AND o.return_type IS NULL
        AND NOT EXISTS (SELECT 1 FROM returns r WHERE ${sameOrderSql('r')})
        AND 1=1 ${where}
        GROUP BY ${CANONICAL_CATEGORY_SQL}
        ORDER BY count DESC
      `, values),
      pool.query(`
        SELECT COUNT(*) AS total, COALESCE(SUM(o.final_invoice_amount),0) AS "totalAmount"
        FROM orders o
        ${COGS_JOINS}
        WHERE NOT EXISTS (SELECT 1 FROM ${ORDER_SETTLEMENT_TOTALS_TABLE} fs WHERE fs.order_item_id=o.order_item_id)
        AND ${payableStatusSql('o')}
        AND o.return_type IS NULL
        AND NOT EXISTS (SELECT 1 FROM returns r WHERE ${sameOrderSql('r')})
        AND 1=1 ${where}
      `, values),
    ]);
    res.json({ total: +tot.rows[0].total, totalAmount: +tot.rows[0].totalAmount, byCategory: bycat.rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// The Amazon branch of unified_settlements computes order_item_id, so a filter on it alone cannot reach that
// branch's index and every lookup aggregated the whole Amazon ledger (~400 ms, ~1 GB of buffers). Its
// order_id is a plain grouping column: restricting the branch to the looked-up orders uses the index.
export const amazonLedgerScopeSql = (param, prefix = '') =>
  `(${prefix}marketplace IS DISTINCT FROM 'amazon' OR ${prefix}order_id = ANY(${param}::text[]))`;

/** Every Amazon order id whose ledger rows can carry `id` (an order id or order item id). */
export async function amazonOrderIdsFor(db, id, orderRows) {
  const ids = new Set([id, ...orderRows.map(row => row.orderId ?? row.order_id)]);
  // Ledger rows without an orders row are keyed 'AMZ:<order>:<sku>' or by their settlement item code.
  if (id.startsWith('AMZ:')) ids.add(id.split(':')[1]);
  if (!orderRows.length) {
    const { rows } = await db.query(
      'SELECT DISTINCT order_id FROM amazon_settlement_reporting_rollups WHERE order_item_code = $1', [id],
    );
    rows.forEach(row => ids.add(row.order_id));
  }
  return [...ids].filter(Boolean);
}

// ── GET /api/order/:orderItemId ───────────────────────────────────────────────
// Seller account of a Meesho statement: 'default' unless ?seller_account= names one, 'all' = every account (null). Only the Meesho
// parts of a statement read it; every other marketplace ignores it.
const meeshoStatementAccount = req => {
  const requested = String(req.query.seller_account || req.query.account || '').trim();
  return requested.toLowerCase() === 'all' ? null : meeshoAccountFrom(requested);
};

// Sums two statement rows of the same month (an all-marketplace statement adds the Meesho figures to the generic ones).
const mergeMonthRow = (into, add) => {
  for (const [key, value] of Object.entries(add)) {
    if (key === 'month') continue;
    if (key === 'period_start') into[key] = into[key] && into[key] < value ? into[key] : value;
    else if (key === 'period_end') into[key] = into[key] && into[key] > value ? into[key] : value;
    else into[key] = (+into[key] || 0) + (+value || 0);
  }
};

// Meesho rows of one suborder (events and postings), without the bookkeeping columns of the import.
const MEESHO_DRAWER_NOISE = `ARRAY['id','row_fingerprint','revision','source_job','source_row','created_at','updated_at']::text[]`;
const meeshoDrawerRows = async (client, table, order, id, account) => (await client.query(
  `SELECT to_jsonb(t) - ${MEESHO_DRAWER_NOISE} AS row FROM ${table} t WHERE t.seller_account = $2 AND t.suborder_no = $1 ORDER BY ${order}`,
  [id, account],
)).rows.map(r => r.row);

router.get('/order/:orderItemId', async (req, res) => {
  try {
    const pool = getPool();
    const id = req.params.orderItemId;
    // A Meesho suborder number is unique only inside its seller account ('default' unless ?account= names one).
    const meeshoAccount = meeshoAccountFrom(String(req.query.account || req.query.seller_account || '').trim());
    const auditQuery = buildFeeAuditQuery({ orderItemId: id });
    // One REPEATABLE READ snapshot for the whole drawer: the settlement
    // lines (unified_settlements) and the fee audit (order_settlement_totals)
    // must agree within one response, even if an import commits mid-read.
    const client = await pool.connect();
    let orderRes, retRes, settRes, auditRes;
    let meesho = null;
    let amazonRows = null;
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      orderRes = await client.query(`
        SELECT
          o.order_item_id                              AS "orderItemId",
          o.order_id                                   AS "orderId",
          TO_CHAR(COALESCE(o.order_date, ost.payment_date), 'DD-Mon-YYYY') AS "orderDate",
          o.category, o.sku, o.marketplace,
          ${MASTER_CATEGORY_SQL}                       AS "masterCategory",
          ${MASTER_SKU_SQL}                            AS "masterSku",
          COALESCE(vsm.product_name, sm_mp.product_name, sm_all.product_name, o.product_name) AS "productName",
          o.fulfilment_type                            AS "fulfilmentType",
          o.selling_channel                            AS "sellingChannel",
          o.delivery_state                             AS "deliveryState",
          o.delivery_city                              AS "deliveryCity",
          o.delivery_pincode                           AS "deliveryPincode",
          o.orders_status                              AS "ordersStatus",
          o.qty, o.weight_slab AS "weightSlab", o.shipping_zone AS "shippingZone",
          o.final_invoice_amount                       AS "finalInvoiceAmount",
          o.total_share_amount                         AS "totalShareAmount",
          COALESCE(NULLIF(o.my_share, 0), ost.net_bank, 0)        AS "myShare",
          COALESCE(NULLIF(o.commission, 0), ost.commission, 0)    AS "commission",
          COALESCE(NULLIF(ost.fixed_fee, 0), o.fixed_fee, 0)      AS "fixedFee",
          COALESCE(NULLIF(ost.collection_fee, 0), o.collection_fee, 0) AS "collectionFee",
          COALESCE(NULLIF(ost.pick_pack_fee, 0), o.pick_pack_fee, 0)   AS "pickPackFee",
          COALESCE(NULLIF(ost.shipping_fee, 0), o.shipping_fee, 0)     AS "shippingFee",
          COALESCE(NULLIF(ost.reverse_shipping, 0), o.reverse_shipping, 0) AS "reverseShipping",
          COALESCE(NULLIF(ost.franchise_fee, 0), o.franchise, 0)  AS "franchise",
          o.tcs, o.tds, o.gst_on_mp AS "gstOnMp",
          COALESCE(NULLIF(o.settlement_amount, 0), ost.net_bank, 0) AS "settlementAmount",
          COALESCE(o.seller_account, 'default')        AS "sellerAccount",
          o.order_type                                 AS "orderType",
          TO_CHAR(COALESCE(o.order_date, ost.payment_date), 'YYYY-MM-DD') AS "rawDate",
          COALESCE(NULLIF(o.brand, ''), o.brand_name)  AS "brandName"
        FROM orders o
        LEFT JOIN order_settlement_totals ost ON ost.order_item_id = o.order_item_id
        ${CATEGORY_JOINS}
        WHERE o.order_item_id = $1 AND (o.marketplace IS DISTINCT FROM 'meesho' OR o.seller_account = $2)
      `, [id, meeshoAccount]);
      retRes = await client.query(`
        SELECT
          return_id                                         AS "returnId",
          order_item_id                                     AS "orderItemId",
          return_type                                       AS "returnType",
          return_status                                     AS "returnStatus",
          return_result                                     AS "returnResult",
          return_reason                                     AS "returnReason",
          return_sub_reason                                 AS "returnSubReason",
          TO_CHAR(return_requested_date, 'DD-Mon-YYYY')     AS "returnRequestedDate",
          TO_CHAR(return_approval_date, 'DD-Mon-YYYY')      AS "returnApprovalDate",
          return_expectation                                AS "returnExpectation",
          return_completion_type                            AS "returnCompletionType",
          quantity, final_condition AS "finalCondition",
          primary_pv_output AS "primaryPvOutput",
          detailed_pv_output AS "detailedPvOutput",
          fulfilment_type AS "fulfilmentType"
        FROM order_returns WHERE order_item_id = $1 AND (marketplace IS DISTINCT FROM 'meesho' OR seller_account = $2)
      `, [id, meeshoAccount]);
      const amazonIds = await amazonOrderIdsFor(client, id, orderRes.rows);
      settRes = await client.query(`
        SELECT
          neft_id                                           AS "neftId",
          neft_type                                         AS "neftType",
          TO_CHAR(payment_date, 'DD-Mon-YYYY')              AS "paymentDate",
          bank_settlement                                   AS "bankSettlement",
          input_gst_tcs                                     AS "inputGstTcs",
          income_tax_credits                                AS "incomeTaxCredits",
          sale_amount                                       AS "saleAmount",
          total_offer_amount                                AS "totalOfferAmount",
          my_share                                          AS "myShare",
          customer_addons                                   AS "customerAddons",
          marketplace_fee                                   AS "marketplaceFee",
          taxes, refund,
          commission_rate                                   AS "commissionRate",
          commission,
          fixed_fee                                         AS "fixedFee",
          collection_fee                                    AS "collectionFee",
          pick_pack_fee                                     AS "pickPackFee",
          shipping_fee                                      AS "shippingFee",
          reverse_shipping                                  AS "reverseShipping",
          no_cost_emi_fee                                   AS "noCostEmiFee",
          customer_addon_recovery                           AS "customerAddonRecovery",
          franchise_fee                                     AS "franchiseFee",
          shopsy_marketing_fee                              AS "shopsyMarketingFee",
          cancellation_fee                                  AS "cancellationFee",
          installation_fee                                  AS "installationFee",
          tech_visit_fee                                    AS "techVisitFee",
          uninstallation_fee                                AS "uninstallationFee",
          protection_fund                                   AS "protectionFund",
          offer_adjustments                                 AS "offerAdjustments",
          tcs, tds,
          gst_on_mp_fees                                    AS "gstOnMpFees",
          offer_amount_discount_mp                          AS "offerAmountDiscountMp",
          return_type                                       AS "returnType",
          item_return_status                                AS "itemReturnStatus",
          fulfilment_type                                   AS "fulfilmentType",
          tier, quantity,
          mp_other_fee                                      AS "mpOtherFee",
          spf_received_amount                               AS "spfReceivedAmount",
          order_id                                          AS "orderId",
          marketplace, seller_account                       AS "sellerAccount"
        FROM unified_settlements
        WHERE order_item_id = $1 AND (marketplace IS DISTINCT FROM 'meesho' OR seller_account = $2)
          AND ${amazonLedgerScopeSql('$3')}
        ORDER BY payment_date, neft_id
      `, [id, meeshoAccount, amazonIds]);
      auditRes = await client.query(auditQuery.text, auditQuery.values);
      // Meesho: every payment posting, return event and order event of the suborder (additive; the keys above are unchanged).
      const isMeesho = (await client.query(
        'SELECT 1 FROM meesho_suborders WHERE seller_account = $2 AND suborder_no = $1', [id, meeshoAccount],
      )).rows.length > 0;
      if (isMeesho) {
        const [postings, returnEvents, orderEvents] = await Promise.all([
          meeshoDrawerRows(client, 'meesho_payment_postings', 't.payment_date, t.transaction_id', id, meeshoAccount),
          meeshoDrawerRows(client, 'meesho_return_events', 't.return_created_date, t.id', id, meeshoAccount),
          meeshoDrawerRows(client, 'meesho_order_events', 't.event_date, t.id', id, meeshoAccount),
        ]);
        meesho = { account: meeshoAccount, postings, returnEvents, orderEvents };
      }
      // Amazon's engine reads its own ledger, so it runs inside the same snapshot as the rest of the drawer.
      const [ordered, settled] = [orderRes.rows[0], settRes.rows[0]];
      const amazonOrderId = ordered?.orderId || settled?.orderId;
      if ((ordered?.marketplace || settled?.marketplace) === 'amazon' && amazonOrderId) {
        const account = ordered?.sellerAccount || settled?.sellerAccount || 'default';
        ({ rows: amazonRows } = await compareAmazonRows(client, { order_id: amazonOrderId, seller_account: account }));
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    const settlementRows = settRes.rows;
    const bankReceived   = settlementRows.reduce((s, r) => s + (+r.bankSettlement || 0), 0);
    const refundTotal    = settlementRows.reduce((s, r) => s + (r.refund < 0 ? +r.refund : 0), 0);
    const hasRefund      = settlementRows.some(r => +r.refund < 0);

    // Allow settlement-only lookup (order may not be in orders table)
    if (!orderRes.rows.length && !settlementRows.length) {
      return res.status(404).json({ error: 'Order not found' });
    }

    let settlementStatus = 'Unsettled';
    if (settlementRows.length) {
      if (bankReceived < 0)                     settlementStatus = 'Clawback';
      else if (bankReceived === 0 && hasRefund) settlementStatus = 'Fully Returned';
      else if (bankReceived > 0 && hasRefund)   settlementStatus = 'Partial Return';
      else if (bankReceived > 0)                settlementStatus = 'Settled';
      else                                      settlementStatus = 'Pending';
    }

    // ── Rate-card check: the same engine, columns and ±₹2 rule as Payment Check ──
    let rcAudit = null;
    let audit = null;
    let statement = null;
    const auditRow = auditRes.rows.find(r => r.marketplace !== 'meesho' || r.seller_account === meeshoAccount) || null;
    if (auditRow && auditRow.marketplace !== 'amazon') {
      // No swallow: loadRateCard throws only when its query failed (an
      // unconfigured card loads as empty rows), so a failure must surface as
      // the outer 500, not as "does not cover this marketplace".
      {
        const rc = await loadRateCard(auditRow.marketplace || 'flipkart', auditRow.seller_account);
        audit = auditOrder(rc, auditRow);
        if (['flipkart', 'shopsy'].includes(toAuditOrder(auditRow).marketplace)) {
          statement = flipkartStatement(audit.reco || reconcileRow(rc, auditRow), auditRow.ledger);
        }
        // The card that priced the order: the commission row in force on its order date.
        const card = rc ? expectedFeesForOrder(rc, auditRow, auditRow.ledger?.order_date ? { orderDate: auditRow.ledger.order_date } : {}).commissionMeta : null;
        rcAudit = {
          status: audit.status,
          configured: Boolean(rc),
          feeBase: audit.feeBase,
          quantity: audit.quantity,
          invoiceAmount: audit.invoiceAmount,
          rateCategory: audit.rateCategory,
          rateCategoryKey: audit.rateCategoryKey,
          effectiveFrom: card?.startDate || null,
          effectiveTo: card?.endDate || null,
          tolerance: 2,
          lines: audit.lines,
          issues: audit.issues,
          totalOvercharge: audit.totalOvercharge,
          totalUndercharge: audit.totalUndercharge,
          expected: audit.expected ? {
            commissionRate: audit.expected.commissionRate,
            gstOnFees: audit.expected.gstOnFees,
            totalFees: audit.expected.totalFees,
          } : null,
        };
      }
    }

    // ── Expected vs actual statement, from whichever engine prices this marketplace ──
    const order = orderRes.rows[0] || null;
    const marketplace = auditRow?.marketplace || order?.marketplace || settlementRows[0]?.marketplace || 'flipkart';
    if (!statement && amazonRows) {
      statement = amazonStatement(amazonRows.filter(row => !order?.sku || !row.sku || row.sku === order.sku));
    }
    if (!statement && marketplace !== 'amazon' && (order || settlementRows.length)) {
      statement = ledgerStatement({ marketplace, rows: settlementRows, audit, invoiceAmount: order?.finalInvoiceAmount });
    }

    res.json({
      order:         orderRes.rows[0] || null,
      returnInfo:    retRes.rows[0]   || null,
      settlementRows,
      bankReceived,
      refundAmount:  Math.abs(refundTotal),
      settlementStatus,
      rcAudit,
      statement,
      meesho,
    });
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ── GET /settlement/non-order-detail ──────────────────────────────────────────
// Returns individual rows from non-order NEFT charge tables for a given month
// source: 'storage' | 'ads' | 'google_ads' | 'spf'
// month:  'YYYY-MM'
router.get('/settlement/non-order-detail', async (req, res) => {
  try {
    const pool = getPool();
    const { source } = req.query;
    const month = typeof req.query.month === 'string' ? req.query.month.trim() : '';
    if (!source || !month) return res.status(400).json({ error: 'source and month are required' });
    if (!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month)) {
      return res.status(400).json({ error: 'month must use YYYY-MM format' });
    }
    const marketplace = parseMarketplaceFilter(req.query.marketplace);

    const mpCond = marketplace ? `AND COALESCE(marketplace,'flipkart') = $2` : '';
    const params = marketplace ? [month, marketplace] : [month];

    // Meesho's account-level lines (signed as exported: ads and recoveries negative), for the chosen seller account.
    const meeshoLineSources = { meesho_ads: "= 'ads'", meesho_referral: "= 'referral'", meesho_platform: "IN ('platform_compensation', 'platform_recovery')" };
    if (Object.hasOwn(meeshoLineSources, source)) {
      const account = meeshoStatementAccount(req);
      const { rows } = await pool.query(`
        SELECT TO_CHAR(n.line_date,'YYYY-MM-DD') AS date, n.kind, n.reference, n.description, n.seller_account AS "sellerAccount", n.amount
        FROM (${meeshoNonOrderLinesSql()}) n
        WHERE n.kind ${meeshoLineSources[source]}
          AND n.line_date >= TO_DATE($1, 'YYYY-MM') AND n.line_date < (TO_DATE($1, 'YYYY-MM') + INTERVAL '1 month')::date
          AND ($2::text IS NULL OR n.seller_account = $2::text)
        ORDER BY n.line_date, n.reference LIMIT 500`, [month, account]);
      return res.json({ source, month, total: rows.reduce((t, r) => t + (+r.amount || 0), 0), rows });
    }

    let sql;
    switch (source) {
      case 'storage':
        sql = `
          SELECT TO_CHAR(payment_date,'YYYY-MM-DD') AS date,
                 neft_id, service_name,
                 fsn, listing_id, warehouse_state, product_sub_category,
                 chargeable_weight_slab,
                 ABS(COALESCE(storage_fee,0))        AS storage_fee,
                 ABS(COALESCE(removal_fee,0))         AS removal_fee,
                 ABS(COALESCE(marketplace_fees,0))    AS marketplace_fees,
                 ABS(COALESCE(settlement_value,0))    AS amount
          FROM fk_storage_recall
          WHERE payment_date >= TO_DATE($1, 'YYYY-MM') AND payment_date < (TO_DATE($1, 'YYYY-MM') + INTERVAL '1 month')::date ${mpCond}
          ORDER BY ABS(settlement_value) DESC LIMIT 500`;
        break;
      case 'ads':
        sql = `
          SELECT TO_CHAR(payment_date,'YYYY-MM-DD') AS date,
                 neft_id, transaction_type, campaign_id,
                 ABS(COALESCE(wallet_redeem,0))        AS wallet_redeem,
                 ABS(COALESCE(gst_on_ads,0))           AS gst_on_ads,
                 ABS(COALESCE(settlement_value,0))      AS amount
          FROM fk_ads
          WHERE payment_date >= TO_DATE($1, 'YYYY-MM') AND payment_date < (TO_DATE($1, 'YYYY-MM') + INTERVAL '1 month')::date ${mpCond}
          ORDER BY ABS(settlement_value) DESC LIMIT 500`;
        break;
      case 'google_ads':
        sql = `
          SELECT TO_CHAR(payment_date,'YYYY-MM-DD') AS date,
                 neft_id, service_name, service_details, service_order_id,
                 TO_CHAR(purchase_date,'YYYY-MM-DD')   AS purchase_date,
                 ABS(COALESCE(total_amount,0))          AS total_amount,
                 ABS(COALESCE(service_amount,0))        AS service_amount,
                 ABS(COALESCE(gst_on_service,0))        AS gst_on_service,
                 ABS(COALESCE(settlement_value,0))      AS amount
          FROM fk_google_ads
          WHERE payment_date >= TO_DATE($1, 'YYYY-MM') AND payment_date < (TO_DATE($1, 'YYYY-MM') + INTERVAL '1 month')::date ${mpCond}
          ORDER BY ABS(settlement_value) DESC LIMIT 500`;
        break;
      // SPF Claims Received: positive settlement_value — FK credits you (wrong product, approved warehouse claims)
      case 'spf_claims':
        sql = `
          SELECT TO_CHAR(payment_date,'YYYY-MM-DD') AS date,
                 neft_id, claim_id, protection_reason, seller_sku, fsn,
                 COALESCE(selling_price,0)            AS selling_price,
                 COALESCE(settlement_value,0)         AS amount
          FROM fk_spf_claims
          WHERE payment_date >= TO_DATE($1, 'YYYY-MM') AND payment_date < (TO_DATE($1, 'YYYY-MM') + INTERVAL '1 month')::date ${mpCond}
            AND settlement_value > 0
          ORDER BY settlement_value DESC LIMIT 500`;
        break;
      // SPF Warehouse Loss / Recovery: negative settlement_value — FK deducts from you
      case 'spf_loss':
        sql = `
          SELECT TO_CHAR(payment_date,'YYYY-MM-DD') AS date,
                 neft_id, claim_id, protection_reason, seller_sku, fsn,
                 COALESCE(selling_price,0)            AS selling_price,
                 ABS(COALESCE(settlement_value,0))    AS amount
          FROM fk_spf_claims
          WHERE payment_date >= TO_DATE($1, 'YYYY-MM') AND payment_date < (TO_DATE($1, 'YYYY-MM') + INTERVAL '1 month')::date ${mpCond}
            AND settlement_value < 0
          ORDER BY ABS(settlement_value) DESC LIMIT 500`;
        break;
      // Legacy: all SPF rows combined (kept for backward compat)
      case 'spf':
        sql = `
          SELECT TO_CHAR(payment_date,'YYYY-MM-DD') AS date,
                 neft_id, claim_id, protection_reason, seller_sku, fsn,
                 COALESCE(selling_price,0)           AS selling_price,
                 COALESCE(settlement_value,0)        AS amount
          FROM fk_spf_claims
          WHERE payment_date >= TO_DATE($1, 'YYYY-MM') AND payment_date < (TO_DATE($1, 'YYYY-MM') + INTERVAL '1 month')::date ${mpCond}
          ORDER BY settlement_value DESC LIMIT 500`;
        break;
      default:
        return res.status(400).json({ error: `Unknown source: ${source}` });
    }

    const { rows } = await pool.query(sql, params);
    const total = rows.reduce((s, r) => s + (+r.amount || 0), 0);
    res.json({ source, month, total, rows });
  } catch (err) {
    console.error('[non-order-detail]', err);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ── GET /settlement/monthly-statement ─────────────────────────────────────────
// Turns a stored fee into a charge: unified_settlements holds Flipkart charges negative, every other marketplace's positive.
const CHARGE_SIGN_SQL = `(CASE WHEN COALESCE(marketplace, 'flipkart') IN ('flipkart', 'shopsy') THEN -1 ELSE 1 END)`;

router.get('/settlement/monthly-statement', async (req, res) => {
  try {
    const pool = getPool();
    const marketplace = parseMarketplaceFilter(req.query.marketplace);
    // The filter bar sends a Myntra account id (myntra_vb / myntra_ej), which
    // never equals the view's marketplace ('myntra'): those statements were
    // always empty. unified_settlements now carries seller_account.
    const isMyntraAccount = marketplace === 'myntra_vb' || marketplace === 'myntra_ej';
    const mpCond = !marketplace ? ''
      : isMyntraAccount ? "AND marketplace = 'myntra' AND seller_account = $1"
        : "AND COALESCE(marketplace, 'flipkart') = $1";
    const mpParams = marketplace ? [marketplace] : [];
    const includeFlipkartOnlyCharges = !marketplace || marketplace === 'flipkart';
    const M = `TO_CHAR(payment_date, 'YYYY-MM')`;
    // Meesho payment rows are signed postings (a charge positive, a credit negative; no paid-row gate, no ABS): they are summed by
    // their own query below and never go through the generic paid-row / ABS statement.
    const includeMeesho = !marketplace || marketplace === 'meesho';
    const meeshoAccount = includeMeesho ? meeshoStatementAccount(req) : null;

    const [ordRes, spfRes, storRes, adsRes, gadsRes, meeshoRes, meeshoLinesRes] = await Promise.all([
      // Grouped per order first: COUNT(DISTINCT) over every settlement row forced a sort of the whole view on disk.
      pool.query(`
        SELECT month,
          TO_CHAR(MIN(period_start), 'YYYY-MM-DD') AS period_start,
          TO_CHAR(MAX(period_end), 'YYYY-MM-DD') AS period_end,
          ${['gross_sales', 'offer_amount', 'my_share', 'returns_reversal', 'net_orders', 'commission', 'fixed_fee',
    'collection_fee', 'pick_pack_fee', 'shipping_fee', 'reverse_shipping', 'franchise_fee', 'tcs', 'tds', 'gst_on_mp_fees']
    .map(column => `SUM(${column}) AS ${column}`).join(', ')},
          COUNT(*) FILTER (WHERE sold AND order_item_id IS NOT NULL) AS sale_count,
          COUNT(*) FILTER (WHERE returned AND order_item_id IS NOT NULL) AS return_count
        FROM (
          SELECT ${M} AS month, order_item_id,
            MIN(payment_date) AS period_start,
            MAX(payment_date) AS period_end,
            SUM(CASE WHEN bank_settlement>0 THEN COALESCE(sale_amount,0)        ELSE 0 END) AS gross_sales,
            SUM(CASE WHEN bank_settlement>0 THEN COALESCE(total_offer_amount,0) ELSE 0 END) AS offer_amount,
            SUM(CASE WHEN bank_settlement>0 THEN COALESCE(my_share,0)           ELSE 0 END) AS my_share,
            SUM(CASE WHEN bank_settlement<0 THEN ABS(COALESCE(sale_amount,0))   ELSE 0 END) AS returns_reversal,
            SUM(bank_settlement) AS net_orders,
            ${['commission', 'fixed_fee', 'collection_fee', 'pick_pack_fee', 'shipping_fee', 'reverse_shipping',
    'franchise_fee', 'tcs', 'tds', 'gst_on_mp_fees']
    .map(column => `SUM(CASE WHEN bank_settlement>0 THEN ${CHARGE_SIGN_SQL} * COALESCE(${column},0) ELSE 0 END) AS ${column}`).join(', ')},
            BOOL_OR(bank_settlement>0) AS sold,
            BOOL_OR(bank_settlement<0) AS returned
          FROM unified_settlements WHERE payment_date IS NOT NULL AND marketplace IS DISTINCT FROM 'meesho' ${mpCond}
          GROUP BY 1, 2
        ) per_order
        GROUP BY month`, mpParams),

      pool.query(`
        SELECT ${M} AS month, SUM(settlement_value) AS spf_total
        FROM fk_spf_claims WHERE payment_date IS NOT NULL ${includeFlipkartOnlyCharges ? '' : 'AND 1=0'} GROUP BY ${M}`),

      pool.query(`
        SELECT ${M} AS month,
          SUM(CASE WHEN service_name ILIKE '%storage%' THEN settlement_value ELSE 0 END) AS storage_total,
          SUM(CASE WHEN service_name ILIKE '%recall%' OR service_name ILIKE '%removal%'  THEN settlement_value ELSE 0 END) AS recall_total,
          SUM(settlement_value) AS stor_total
        FROM fk_storage_recall WHERE payment_date IS NOT NULL ${includeFlipkartOnlyCharges ? '' : 'AND 1=0'} GROUP BY ${M}`),

      pool.query(`
        SELECT ${M} AS month, SUM(settlement_value) AS ads_total
        FROM fk_ads WHERE payment_date IS NOT NULL ${includeFlipkartOnlyCharges ? '' : 'AND 1=0'} GROUP BY ${M}`),

      pool.query(`
        SELECT ${M} AS month, SUM(settlement_value) AS google_ads_total
        FROM fk_google_ads WHERE payment_date IS NOT NULL ${includeFlipkartOnlyCharges ? '' : 'AND 1=0'} GROUP BY ${M}`),

      includeMeesho ? pool.query(`
        SELECT ${M} AS month,
          TO_CHAR(MIN(payment_date), 'YYYY-MM-DD') AS period_start,
          TO_CHAR(MAX(payment_date), 'YYYY-MM-DD') AS period_end,
          SUM(COALESCE(sale_amount, 0))      AS gross_sales,
          -SUM(COALESCE(refund, 0))          AS returns_reversal,
          SUM(bank_settlement)               AS net_orders,
          SUM(COALESCE(commission, 0))       AS commission,
          SUM(COALESCE(fixed_fee, 0))        AS fixed_fee,
          SUM(COALESCE(pick_pack_fee, 0))    AS pick_pack_fee,
          SUM(COALESCE(shipping_fee, 0))     AS shipping_fee,
          SUM(COALESCE(reverse_shipping, 0)) AS reverse_shipping,
          SUM(COALESCE(tcs, 0))              AS tcs,
          SUM(COALESCE(tds, 0))              AS tds,
          SUM(COALESCE(gst_on_mp_fees, 0))   AS gst_on_mp_fees,
          SUM(COALESCE(mp_other_fee, 0))     AS meesho_other_fee,
          SUM(COALESCE(spf_received_amount, 0)) AS meesho_claims,
          COUNT(DISTINCT CASE WHEN COALESCE(sale_amount, 0) > 0 THEN order_item_id END) AS sale_count,
          COUNT(DISTINCT CASE WHEN COALESCE(refund, 0) < 0 THEN order_item_id END)      AS return_count
        FROM unified_settlements
        WHERE payment_date IS NOT NULL AND marketplace = 'meesho' AND ($1::text IS NULL OR seller_account = $1::text)
        GROUP BY ${M}`, [meeshoAccount]) : Promise.resolve({ rows: [] }),

      // Ads, referral payments and platform compensation / recovery: paid outside every order settlement, so they add to the net.
      includeMeesho ? pool.query(`
        SELECT TO_CHAR(n.line_date, 'YYYY-MM') AS month,
          SUM(CASE WHEN n.kind = 'ads' THEN n.amount ELSE 0 END)      AS meesho_ads,
          SUM(CASE WHEN n.kind = 'referral' THEN n.amount ELSE 0 END) AS meesho_referral,
          SUM(CASE WHEN n.kind IN ('platform_compensation', 'platform_recovery') THEN n.amount ELSE 0 END) AS meesho_platform
        FROM (${meeshoNonOrderLinesSql()}) n
        WHERE ($1::text IS NULL OR n.seller_account = $1::text)
        GROUP BY TO_CHAR(n.line_date, 'YYYY-MM')`, [meeshoAccount]) : Promise.resolve({ rows: [] }),
    ]);

    const mm = {};
    for (const r of ordRes.rows)  { mm[r.month] = { ...r }; }
    for (const r of [...meeshoRes.rows, ...meeshoLinesRes.rows]) { if (!mm[r.month]) mm[r.month] = { month: r.month }; mergeMonthRow(mm[r.month], r); }
    for (const r of spfRes.rows)  { if (!mm[r.month]) mm[r.month] = { month: r.month }; mm[r.month].spf_total = r.spf_total; }
    for (const r of storRes.rows) { if (!mm[r.month]) mm[r.month] = { month: r.month }; Object.assign(mm[r.month], { storage_total: r.storage_total, recall_total: r.recall_total, stor_total: r.stor_total }); }
    for (const r of adsRes.rows)  { if (!mm[r.month]) mm[r.month] = { month: r.month }; mm[r.month].ads_total = r.ads_total; }
    for (const r of gadsRes.rows) { if (!mm[r.month]) mm[r.month] = { month: r.month }; mm[r.month].google_ads_total = r.google_ads_total; }

    const months = Object.keys(mm).sort();
    const allData = [];

    for (const month of months) {
      const d = mm[month];
      const gs = +(d.gross_sales || 0);
      const period = d.period_start && d.period_end ? `${d.period_start} — ${d.period_end}` : month;

      const row = (description, category, net, credits, debits) => ({
        month, period, description, category,
        credits: credits ?? (net >= 0 ? +net.toFixed(2) : 0),
        debits:  debits  ?? (net <  0 ? +(-net).toFixed(2) : 0),
        net: +net.toFixed(2),
        pct: gs > 0 ? +(net / gs * 100).toFixed(2) : 0,
      });

      if (gs > 0)                            allData.push(row('Sale Amount',             'Revenue',     gs, gs, 0));
      if ((d.returns_reversal||0) > 0.01)    allData.push(row('Returns Reversal',        'Return Cost', -(+(d.returns_reversal)||0), 0, +(d.returns_reversal)||0));
      if (Math.abs(+(d.offer_amount)||0) > 0.01) allData.push(row('Offer Amount (MP Share)', 'Adjustment', +(d.offer_amount)||0));
      if (Math.abs(+(d.my_share)||0) > 0.01) allData.push(row('My Share (Seller Offers)','Adjustment',  +(d.my_share)||0));
      if (Math.abs(+d.commission||0) > 0.01)          allData.push(row('Commission',              'Marketplace Fee',-(d.commission||0)));
      if (Math.abs(+d.fixed_fee||0) > 0.01)           allData.push(row('Fixed Fee',               'Marketplace Fee',-(d.fixed_fee||0)));
      if (Math.abs(+d.collection_fee||0) > 0.01)      allData.push(row('Collection Fee',          'Marketplace Fee',-(d.collection_fee||0)));
      if (Math.abs(+d.pick_pack_fee||0) > 0.01)       allData.push(row('Pick & Pack Fee',         'Marketplace Fee',-(d.pick_pack_fee||0)));
      if (Math.abs(+d.shipping_fee||0) > 0.01)        allData.push(row('Shipping Fee',            'Marketplace Fee',-(d.shipping_fee||0)));
      if (Math.abs(+d.reverse_shipping||0) > 0.01)    allData.push(row('Reverse Shipping',        'Marketplace Fee',-(d.reverse_shipping||0)));
      if (Math.abs(+d.franchise_fee||0) > 0.01)       allData.push(row('Franchise Fee',           'Marketplace Fee',-(d.franchise_fee||0)));
      if (Math.abs(+d.tcs||0) > 0.01)                 allData.push(row('TCS',                     'Tax',         -(d.tcs||0)));
      if (Math.abs(+d.tds||0) > 0.01)                 allData.push(row('TDS',                     'Tax',         -(d.tds||0)));
      if (Math.abs(+d.gst_on_mp_fees||0) > 0.01)      allData.push(row('GST on MP Fees',          'Tax',         -(d.gst_on_mp_fees||0)));
      if ((d.fk_other_fee||0) > 0.01)        allData.push(row('Other Amazon Fees',       'Amazon Fee',  -(d.fk_other_fee||0)));
      if (Math.abs(+d.meesho_other_fee||0) > 0.01) allData.push(row('Other Meesho fees',      'Marketplace Fee',-(+d.meesho_other_fee||0)));
      // Meesho claims are already inside the settled amount (net_orders): shown as a line, never added to the total again.
      if (Math.abs(+d.meesho_claims||0) > 0.01)    allData.push(row('Meesho claims (in settled amount)', 'Adjustment', +(d.meesho_claims||0)));
      if (d.spf_total)                        allData.push(row('SPF Claims',              'Adjustment',  +(d.spf_total||0)));
      if (d.storage_total)                    allData.push(row('Storage Fee',             'Marketplace Fee',+(d.storage_total||0)));
      if (d.recall_total)                     allData.push(row('Recall / Removal Fee',    'Marketplace Fee',+(d.recall_total||0)));
      if (d.ads_total)                        allData.push(row('Marketplace Ads',            'Marketplace Fee',+(d.ads_total||0)));
      if (d.google_ads_total)                 allData.push(row('Google Ads',              'Marketplace Fee',+(d.google_ads_total||0)));
      if (Math.abs(+d.meesho_ads||0) > 0.01)      allData.push(row('Meesho ads',              'Marketplace Fee',+(d.meesho_ads||0)));
      if (Math.abs(+d.meesho_referral||0) > 0.01) allData.push(row('Meesho referral payments', 'Adjustment',    +(d.meesho_referral||0)));
      if (Math.abs(+d.meesho_platform||0) > 0.01) allData.push(row('Meesho platform compensation / recovery', 'Adjustment', +(d.meesho_platform||0)));

      const totalNet = +(d.net_orders||0) + +(d.spf_total||0) + +(d.stor_total||0) + +(d.ads_total||0) + +(d.google_ads_total||0)
        + +(d.meesho_ads||0) + +(d.meesho_referral||0) + +(d.meesho_platform||0);
      allData.push(row('NET SETTLED', 'Total', totalNet, totalNet >= 0 ? totalNet : 0, totalNet < 0 ? -totalNet : 0));
    }

    res.json({ months, data: allData });
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ── POST /api/settlement/push-report ─────────────────────────────────────────
// Rebuilds reconciliation_reports in ONE transaction with a set-based
// INSERT ... SELECT. It used to DELETE in autocommit, load every order into
// Node, then insert in batches: ~300K rows sat in the heap, and a timeout or
// crash part-way left the report table empty or half-filled.
const RECONCILIATION_REPORT_COLUMNS = [
  'order_date', 'order_item_id', 'order_id', 'category', 'fulfilment_type',
  'delivery_state', 'invoice_amount', 'bank_received', 'refund_debited',
  'net_settlement', 'return_reason', 'return_type', 'settlement_status',
];

export const PUSH_REPORT_SQL = `
      ${SETT_CTE}
      INSERT INTO reconciliation_reports (${RECONCILIATION_REPORT_COLUMNS.join(', ')})
      SELECT
        TO_CHAR(o.order_date, 'YYYY-MM-DD')    AS order_date,
        o.order_item_id,
        o.order_id,
        o.category,
        o.fulfilment_type,
        o.delivery_state,
        o.final_invoice_amount                 AS invoice_amount,
        COALESCE(s.net_bank, 0)                AS bank_received,
        COALESCE(s.refund_amount, 0)           AS refund_debited,
        ${NET_CASH_SQL}                        AS net_settlement,
        ret.return_reason,
        ret.return_type,
        ${STATUS_EXPR}                         AS settlement_status
      FROM orders o
      LEFT JOIN sett s      ON s.order_item_id = o.order_item_id
      LEFT JOIN order_returns ret ON ${sameOrderSql('ret')}
    `;

router.post('/settlement/push-report', async (req, res) => {
  let client;
  try {
    client = await getPool().connect();
    await client.query('BEGIN');
    await client.query('DELETE FROM reconciliation_reports');
    const { rowCount } = await client.query(PUSH_REPORT_SQL);
    await client.query('COMMIT');
    res.json({ ok: true, rows: rowCount || 0 });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error(err);
    res.status(500).json({ error: err.message });
  } finally {
    client?.release();
  }
});

// ── GET /api/settlement/sale-statement ───────────────────────────────────────
// Order-date based statement: sale → returns → FK fees (settled only) → bank received → carry forward
router.get('/settlement/sale-statement', async (req, res) => {
  try {
    const pool = getPool();
    const marketplace = parseMarketplaceFilter(req.query.marketplace);
    let mpCond = '';
    let settlementMpCond = '';
    const mpParams = [];
    // unified_settlements carries seller_account: the Myntra VB and EJ cash
    // flows used to both include every Myntra payment (seller 10708 + 45833).
    if (marketplace === 'myntra_vb') {
      mpCond = "AND o.marketplace = 'myntra' AND COALESCE(o.seller_account, 'myntra_vb') = 'myntra_vb'";
      settlementMpCond = "AND marketplace = 'myntra' AND COALESCE(seller_account, 'myntra_vb') = 'myntra_vb'";
    } else if (marketplace === 'myntra_ej') {
      mpCond = "AND o.marketplace = 'myntra' AND o.seller_account = 'myntra_ej'";
      settlementMpCond = "AND marketplace = 'myntra' AND seller_account = 'myntra_ej'";
    } else if (marketplace === 'myntra') {
      mpCond = "AND o.marketplace = 'myntra'";
      settlementMpCond = "AND marketplace = 'myntra'";
    } else if (marketplace) {
      mpParams.push(marketplace);
      mpCond = `AND ${orderMarketplaceFilterSql(`$${mpParams.length}`)}`;
      settlementMpCond = `AND COALESCE(marketplace, 'flipkart') = $${mpParams.length}`;
    }
    // Meesho: one seller account ('default' unless named, 'all' = every account); its cash comes from signed postings (below).
    const includeMeesho = !marketplace || marketplace === 'meesho';
    const meeshoAccount = includeMeesho ? meeshoStatementAccount(req) : null;
    if (marketplace === 'meesho' && meeshoAccount) {
      mpParams.push(meeshoAccount);
      mpCond += ` AND o.seller_account = $${mpParams.length}`;
    }

    // Per-sale-month aggregation. Fees come from order_settlement_totals, the
    // same rule as every other tab: Flipkart is the signed sum of all rows
    // (a reversal is a credit), other marketplaces their paid-row columns.
    const { rows: saleRows } = await pool.query(`
      SELECT
        TO_CHAR(DATE_TRUNC('month', o.order_date), 'Mon-YYYY')            AS sale_month,
        TO_CHAR(DATE_TRUNC('month', o.order_date), 'YYYY-MM')             AS month_key,
        DATE_TRUNC('month', o.order_date)                                  AS month_sort,
        COUNT(*)                                                           AS order_count,
        SUM(o.final_invoice_amount)                                        AS gross_sale,
        -- Returns / clawback from settlement
        COALESCE(SUM(CASE WHEN s.order_item_id IS NOT NULL THEN s.refund_amount ELSE 0 END), 0)  AS return_amount,
        COUNT(CASE WHEN s.order_item_id IS NOT NULL THEN 1 END)            AS settled_count,
        -- Carry forward: sales the marketplace still has to pay, the rule of Sales and Outstanding Payments
        COUNT(*) FILTER (WHERE ${UNPAID_SALE_SQL})                         AS pending_count,
        COUNT(CASE WHEN s.refund_amount > 0.01      THEN 1 END)            AS return_count,
        -- Bank received (settled orders net)
        COALESCE(SUM(CASE WHEN s.order_item_id IS NOT NULL THEN s.net_bank ELSE 0 END), 0)       AS bank_received,
        -- Pending invoice total
        COALESCE(SUM(o.final_invoice_amount) FILTER (WHERE ${UNPAID_SALE_SQL}), 0) AS pending_invoice,
        -- VB-calculated fees for pending orders (from orders export columns)
        COALESCE(SUM(
          ABS(COALESCE(o.commission,0)) + ABS(COALESCE(o.fixed_fee,0)) +
          ABS(COALESCE(o.collection_fee,0)) + ABS(COALESCE(o.pick_pack_fee,0)) +
          ABS(COALESCE(o.shipping_fee,0))
        ) FILTER (WHERE ${UNPAID_SALE_SQL}), 0)                            AS pending_vb_fees,
        -- Marketplace fees (settled orders only, from order_settlement_totals)
        COALESCE(SUM(s.commission), 0)       AS mp_commission,
        COALESCE(SUM(s.fixed_fee), 0)        AS mp_fixed_fee,
        COALESCE(SUM(s.collection_fee), 0)   AS mp_collection_fee,
        COALESCE(SUM(s.pick_pack_fee), 0)    AS mp_pick_pack_fee,
        COALESCE(SUM(s.shipping_fee), 0)     AS mp_shipping_fee,
        COALESCE(SUM(s.reverse_shipping), 0) AS mp_reverse_shipping,
        COALESCE(SUM(s.franchise_fee), 0)    AS mp_franchise_fee,
        COALESCE(SUM(s.tcs), 0)              AS mp_tcs,
        COALESCE(SUM(s.tds), 0)              AS mp_tds,
        COALESCE(SUM(s.gst_on_mp_fees), 0)   AS mp_gst,
        COALESCE(SUM(s.other_fee), 0)        AS mp_other
      FROM orders o
      LEFT JOIN ${ORDER_SETTLEMENT_TOTALS_TABLE} s ON s.order_item_id = o.order_item_id
      LEFT JOIN order_returns ret ON ${sameOrderSql('ret')}
      WHERE o.order_date IS NOT NULL ${mpCond}
      GROUP BY DATE_TRUNC('month', o.order_date)
      ORDER BY DATE_TRUNC('month', o.order_date)
    `, mpParams);

    const saleData = saleRows.map(r => {
      const grossSale      = +r.gross_sale      || 0;
      const returnAmount   = +r.return_amount   || 0;
      const bankReceived   = +r.bank_received   || 0;
      const pendingInvoice = +r.pending_invoice || 0;
      const pendingVbFees  = +r.pending_vb_fees || 0;
      const pendingExpectedNet = Math.max(0, pendingInvoice - pendingVbFees);

      // Marketplace fees of settled orders; Payment Check owns charged vs expected.
      const totalMpFees = [
        r.mp_commission, r.mp_fixed_fee, r.mp_collection_fee, r.mp_pick_pack_fee, r.mp_shipping_fee,
        r.mp_reverse_shipping, r.mp_franchise_fee, r.mp_tcs, r.mp_tds, r.mp_gst, r.mp_other,
      ].reduce((sum, value) => sum + (+value || 0), 0);

      const settlementPct = grossSale > 0 ? +(bankReceived / grossSale * 100).toFixed(1) : 0;

      return {
        saleMonth:       r.sale_month,
        // YYYY-MM from SQL, so no client-side UTC month shift.
        monthKey:        r.month_key,
        monthSort:       r.month_sort,
        orderCount:      +r.order_count,
        grossSale,
        returnAmount,
        netSale:         grossSale - returnAmount,
        totalMpFees:     +totalMpFees.toFixed(2),
        bankReceived,
        settledCount:    +r.settled_count,
        pendingCount:    +r.pending_count,
        returnCount:     +r.return_count,
        pendingInvoice,
        pendingVbFees,
        pendingExpectedNet,
        settlementPct,
      };
    });

    // Cash flow view: money received, by payment month. bank_settlement is already net of fees and includes SPF, so
    // neither is applied again; only Myntra keeps the refunded principal in it (see NET_CASH_SQL). Fees use the
    // order_settlement_totals rule and, like SPF, are information only.
    const { rows: cashRows } = await pool.query(`
      SELECT TO_CHAR(s.month_sort, 'Mon-YYYY') AS payment_month, s.month_sort, s.settled_count, s.cash_in, s.spf,
        ${SETT_FEE_SQL} AS cash_out
      FROM (
        SELECT
          DATE_TRUNC('month', payment_date)   AS month_sort,
          COUNT(DISTINCT order_item_id)       AS settled_count,
          SUM(bank_settlement + CASE WHEN marketplace = 'myntra' THEN refund ELSE 0 END) AS cash_in,
          SUM(protection_fund)                AS spf,
          ${SETTLEMENT_FEE_SUMS_SQL}
        FROM unified_settlements
        WHERE payment_date IS NOT NULL AND marketplace IS DISTINCT FROM 'meesho' ${settlementMpCond}
        GROUP BY DATE_TRUNC('month', payment_date)
      ) s
      ORDER BY s.month_sort
    `, marketplace === 'meesho' ? [marketplace] : mpParams);

    // Meesho cash by payment month: the settled amount of every posting (already net of every fee, claims and compensation).
    const extraRows = [];
    if (includeMeesho) {
      const [postings, lines] = await Promise.all([
        pool.query(`
          SELECT TO_CHAR(DATE_TRUNC('month', payment_date), 'Mon-YYYY') AS payment_month, DATE_TRUNC('month', payment_date) AS month_sort,
                 COUNT(DISTINCT order_item_id) AS settled_count, SUM(bank_settlement) AS cash_in
          FROM unified_settlements
          WHERE payment_date IS NOT NULL AND marketplace = 'meesho' AND ($1::text IS NULL OR seller_account = $1::text)
          GROUP BY DATE_TRUNC('month', payment_date)`, [meeshoAccount]),
        pool.query(`
          SELECT TO_CHAR(DATE_TRUNC('month', n.line_date), 'Mon-YYYY') AS payment_month, DATE_TRUNC('month', n.line_date) AS month_sort,
                 SUM(CASE WHEN n.kind = 'ads' THEN n.amount ELSE 0 END)      AS ads,
                 SUM(CASE WHEN n.kind = 'referral' THEN n.amount ELSE 0 END) AS referral,
                 SUM(CASE WHEN n.kind IN ('platform_compensation', 'platform_recovery') THEN n.amount ELSE 0 END) AS platform
          FROM (${meeshoNonOrderLinesSql()}) n
          WHERE ($1::text IS NULL OR n.seller_account = $1::text)
          GROUP BY DATE_TRUNC('month', n.line_date)`, [meeshoAccount]),
      ]);
      extraRows.push(...postings.rows, ...lines.rows);
    }
    // Account-level lines paid or deducted outside any order settlement (ads, storage, claims, deductions).
    const nonOrderSql = nonOrderCashLinesSql(marketplace);
    if (nonOrderSql) {
      const { rows } = await pool.query(`
        SELECT TO_CHAR(DATE_TRUNC('month', line_date), 'Mon-YYYY') AS payment_month, DATE_TRUNC('month', line_date) AS month_sort,
               SUM(CASE WHEN kind = 'ads' THEN amount ELSE 0 END)     AS ads,
               SUM(CASE WHEN kind = 'storage' THEN amount ELSE 0 END) AS storage,
               SUM(CASE WHEN kind = 'other' THEN amount ELSE 0 END)   AS other
        FROM (${nonOrderSql}) n
        WHERE line_date IS NOT NULL
        GROUP BY DATE_TRUNC('month', line_date)`);
      extraRows.push(...rows);
    }
    const byMonth = new Map(cashRows.map(r => [String(+r.month_sort), r]));
    for (const r of extraRows) {
      const key = String(+r.month_sort);
      const into = byMonth.get(key) || { payment_month: r.payment_month, month_sort: r.month_sort };
      for (const field of ['settled_count', 'cash_in', 'ads', 'storage', 'referral', 'platform', 'other']) {
        into[field] = (+into[field] || 0) + (+r[field] || 0);
      }
      if (!byMonth.has(key)) { byMonth.set(key, into); cashRows.push(into); }
    }
    cashRows.sort((a, b) => a.month_sort - b.month_sort);

    const cashFlow = cashRows.map(r => {
      const [cashIn, cashOut, spf, storage, ads, referral, platform, other] =
        [r.cash_in, r.cash_out, r.spf, r.storage, r.ads, r.referral, r.platform, r.other].map(v => +v || 0);
      return {
        paymentMonth:  r.payment_month,
        monthSort:     r.month_sort,
        settledCount:  +r.settled_count || 0,
        cashIn, cashOut, spf, storage, ads, referral, platform, other,
        // cashOut (fees) and spf are already inside cashIn.
        totalReceived: cashIn + storage + ads + referral + platform + other,
      };
    });

    res.json({ saleData, cashFlow });
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ── GET /api/search-order?q=<order_id or order_item_id> ──────────────────────
// Exact IDs first: users paste a full order / order item id, and equality
// uses the order_item_id / order_id indexes on every table and pushes into each
// unified_settlements branch. Only when nothing matches exactly does a
// substring search run, and only on orders (trigram-indexed by
// ensureSearchTrigramIndexes when pg_trgm is available); the matched orders'
// settlements and returns are then fetched by exact id. The previous ILIKE
// '%q%' scanned all orders, returns and the whole unified_settlements view on
// every keystroke. LIKE wildcards typed by the user are matched literally.
export function searchOrderQueries(condition) {
  return {
    orders: `
        SELECT
          o.order_item_id, o.order_id, o.sku, o.category,
          o.marketplace, o.orders_status, o.order_date::text AS order_date,
          o.final_invoice_amount, o.settlement_amount,
          o.delivery_state, o.fulfilment_type,
          o.commission, o.fixed_fee, o.shipping_fee
        FROM orders o
        WHERE o.order_item_id ${condition} OR o.order_id ${condition}
        ORDER BY o.order_date DESC, o.order_item_id
        LIMIT 20
      `,
    settlements: `
        SELECT
          s.order_item_id, s.order_id, s.marketplace,
          TO_CHAR(s.payment_date,'YYYY-MM-DD') AS payment_date,
          s.bank_settlement, s.protection_fund,
          s.neft_id, s.refund, s.commission,
          s.fixed_fee, s.collection_fee, s.pick_pack_fee,
          s.shipping_fee
        FROM unified_settlements s
        WHERE (s.order_item_id ${condition} OR s.order_id ${condition}) AND ${amazonLedgerScopeSql('$2', 's.')}
        ORDER BY s.payment_date DESC
        LIMIT 30
      `,
    returns: `
        SELECT
          r.order_item_id, r.order_id,
          r.return_type, r.return_reason,
          r.return_date::text AS return_date,
          r.quantity
        FROM returns r
        WHERE r.order_item_id ${condition} OR r.order_id ${condition}
        ORDER BY r.return_date DESC
        LIMIT 10
      `,
  };
}

export function likeContainsPattern(text) {
  return `%${String(text).replace(/[\\%_]/g, match => `\\${match}`)}%`;
}

router.get('/search-order', async (req, res) => {
  try {
    const pool = getPool();
    const q = optionalQueryText(req.query.q, 'Search query', { maxLength: 100 });
    if (!q || q.length < 3) return res.json({ orders: [], settlements: [], returns: [] });

    const run = async (condition, param) => {
      const sql = searchOrderQueries(condition);
      const orders = await pool.query(sql.orders, [param]);
      const amazonIds = await amazonOrderIdsFor(pool, q, orders.rows);
      const [settlements, returns] = await Promise.all([
        pool.query(sql.settlements, [param, amazonIds]),
        pool.query(sql.returns, [param]),
      ]);
      return { orders: orders.rows, settlements: settlements.rows, returns: returns.rows };
    };

    let found = await run('= $1', q);
    if (!found.orders.length && !found.settlements.length && !found.returns.length) {
      const sql = searchOrderQueries('ILIKE $1');
      const { rows: orders } = await pool.query(sql.orders, [likeContainsPattern(q)]);
      const ids = [...new Set(orders.flatMap(order => [order.order_item_id, order.order_id]).filter(Boolean))];
      if (ids.length) {
        const byIds = searchOrderQueries('= ANY($1::text[])');
        const [settlements, returns] = await Promise.all([
          pool.query(byIds.settlements, [ids, ids]),
          pool.query(byIds.returns, [ids]),
        ]);
        found = { orders, settlements: settlements.rows, returns: returns.rows };
      } else {
        found = { orders, settlements: [], returns: [] };
      }
    }
    res.json(found);
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ── GET /api/brand-sales ──────────────────────────────────────────────────────
// Returns: { combined: [{brand,orders,revenue,myShare,fees,returns,returnRate}],
//            byMarketplace: [{brand,marketplace,orders,revenue,myShare,returns,returnRate}] }
router.get('/brand-sales', async (req, res) => {
  try {
    const pool = getPool();
    const { where, values } = buildWhere(req.query);

    const [combinedRes, byMpRes] = await Promise.all([
      pool.query(`
        ${SETT_CTE.replace(/;\s*$/, '')}, raw AS (
          SELECT
            ${brandKeySql('o')}                                             AS brand_key,
            ${brandRawSql('o')}                                             AS raw_brand,
            COUNT(*)                                                             AS orders,
            COALESCE(SUM(o.final_invoice_amount), 0)                            AS revenue,
            COALESCE(SUM(COALESCE(s.net_bank,0)), 0)                            AS "myShare",
            COALESCE(SUM(
              COALESCE(s.commission,0) + COALESCE(s.fixed_fee,0) +
              COALESCE(s.collection_fee,0) + COALESCE(s.pick_pack_fee,0)
            ), 0)                                                               AS fees,
            COUNT(ret.order_item_id)                                            AS returns
          FROM orders o
          LEFT JOIN order_returns ret ON ${sameOrderSql('ret')}
          LEFT JOIN sett s ON s.order_item_id = o.order_item_id
          WHERE 1=1 ${where}
          GROUP BY brand_key, raw_brand
        ), mode AS (
          SELECT brand_key, ${brandDisplaySql('raw_brand', 'orders')} AS brand
          FROM raw
          GROUP BY brand_key
        )
        SELECT
          mode.brand                                                              AS brand,
          SUM(raw.orders)                                                         AS orders,
          SUM(raw.revenue)                                                        AS revenue,
          SUM(raw."myShare")                                                      AS "myShare",
          SUM(raw.fees)                                                           AS fees,
          SUM(raw.returns)                                                        AS returns
        FROM raw JOIN mode USING (brand_key)
        GROUP BY brand_key, mode.brand
        ORDER BY revenue DESC NULLS LAST
      `, values),
      pool.query(`
        ${SETT_CTE.replace(/;\s*$/, '')}, raw AS (
          SELECT
            ${brandKeySql('o')}                                             AS brand_key,
            ${brandRawSql('o')}                                             AS raw_brand,
            COALESCE(o.marketplace, 'Unknown')                                  AS marketplace,
            COUNT(*)                                                             AS orders,
            COALESCE(SUM(o.final_invoice_amount), 0)                            AS revenue,
            COALESCE(SUM(COALESCE(s.net_bank,0)), 0)                            AS "myShare",
            COUNT(ret.order_item_id)                                            AS returns
          FROM orders o
          LEFT JOIN order_returns ret ON ${sameOrderSql('ret')}
          LEFT JOIN sett s ON s.order_item_id = o.order_item_id
          WHERE 1=1 ${where}
          GROUP BY brand_key, raw_brand, COALESCE(o.marketplace, 'Unknown')
        ), totals AS (
          SELECT brand_key, raw_brand, SUM(orders) AS c
          FROM raw
          GROUP BY brand_key, raw_brand
        ), mode AS (
          SELECT brand_key, ${brandDisplaySql('raw_brand', 'c')} AS brand
          FROM totals
          GROUP BY brand_key
        )
        SELECT
          mode.brand                                                              AS brand,
          raw.marketplace                                                         AS marketplace,
          SUM(raw.orders)                                                         AS orders,
          SUM(raw.revenue)                                                        AS revenue,
          SUM(raw."myShare")                                                      AS "myShare",
          SUM(raw.returns)                                                        AS returns
        FROM raw JOIN mode USING (brand_key)
        GROUP BY brand_key, mode.brand, raw.marketplace
        ORDER BY marketplace, revenue DESC NULLS LAST
      `, values),
    ]);

    const toRr = r => +r.orders > 0 ? +((+r.returns / +r.orders) * 100).toFixed(1) : 0;

    res.json({
      combined:      combinedRes.rows.map(r => ({ ...r, returnRate: toRr(r) })),
      byMarketplace: byMpRes.rows.map(r => ({ ...r, returnRate: toRr(r) })),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/brand-top-skus ───────────────────────────────────────────────────
// Returns object keyed by brand: { BrandName: [{sku,title,orders,revenue,myShare,returnCount,returnRate}] }
// Each brand has top 25 SKUs ranked by revenue.
router.get('/brand-top-skus', async (req, res) => {
  try {
    const pool = getPool();
    const { where, values } = buildWhere(req.query);

    const { rows } = await pool.query(`
      ${SETT_CTE.replace(/;\s*$/, '')},
      raw_agg AS (
        SELECT
          ${brandKeySql('o')}                                             AS brand_key,
          ${brandRawSql('o')}                                             AS raw_brand,
          COALESCE(o.sku, 'Unknown')                                          AS sku,
          COALESCE(MAX(COALESCE(sm_mp.product_name, sm_all.product_name)), MAX(ret.product_title), COALESCE(o.sku, 'Unknown')) AS title,
          COUNT(*)                                                             AS orders,
          COALESCE(SUM(o.final_invoice_amount), 0)                            AS revenue,
          COALESCE(SUM(COALESCE(s.net_bank,0)), 0)                            AS "myShare",
          COUNT(ret.order_item_id)                                            AS "returnCount"
        FROM orders o
        LEFT JOIN order_returns ret ON ${sameOrderSql('ret')}
        LEFT JOIN sett s ON s.order_item_id = o.order_item_id
        -- One row each from the marketplace and 'all' mappings: an OR-join
        -- matched both and doubled orders, revenue and returns.
        LEFT JOIN sku_master sm_mp
          ON sm_mp.listing_sku = o.sku AND sm_mp.marketplace = COALESCE(o.marketplace, 'flipkart')
        LEFT JOIN sku_master sm_all
          ON sm_all.listing_sku = o.sku AND sm_all.marketplace = 'all'
        WHERE 1=1 ${where}
        GROUP BY brand_key, raw_brand, COALESCE(o.sku, 'Unknown')
      ),
      totals AS (
        SELECT brand_key, raw_brand, SUM(orders) AS c
        FROM raw_agg
        GROUP BY brand_key, raw_brand
      ),
      mode AS (
        SELECT brand_key, ${brandDisplaySql('raw_brand', 'c')} AS brand
        FROM totals
        GROUP BY brand_key
      ),
      agg AS (
        SELECT
          brand_key,
          sku,
          (ARRAY_AGG(title ORDER BY revenue DESC, title COLLATE "C"))[1]       AS title,
          SUM(orders)                                                         AS orders,
          SUM(revenue)                                                        AS revenue,
          SUM("myShare")                                                      AS "myShare",
          SUM("returnCount")                                                  AS "returnCount"
        FROM raw_agg
        GROUP BY brand_key, sku
      ),
      ranked AS (
        SELECT *,
          ROW_NUMBER() OVER (
            PARTITION BY brand_key
            ORDER BY revenue DESC NULLS LAST
          ) AS rn
        FROM agg
      )
      SELECT mode.brand, ranked.sku, ranked.title, ranked.orders, ranked.revenue, ranked."myShare", ranked."returnCount"
      FROM ranked JOIN mode USING (brand_key)
      WHERE rn <= 25
      ORDER BY mode.brand, revenue DESC NULLS LAST
    `, values);

    // Group by brand
    const byBrand = {};
    for (const row of rows) {
      const rr = +row.orders > 0 ? +((+row.returnCount / +row.orders) * 100).toFixed(1) : 0;
      if (!byBrand[row.brand]) byBrand[row.brand] = [];
      byBrand[row.brand].push({ ...row, returnRate: rr });
    }
    res.json(byBrand);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/order-items-summary ──────────────────────────────────────────────
// Unified order lifecycle view: one row per order item with order metadata,
// return status, settlement totals, COGS, and VB Export master mapping.
router.get('/order-items-summary', async (req, res) => {
  try {
    const pool = getPool();
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(200, Math.max(10, parseInt(req.query.pageSize, 10) || 50));
    const offset = (page - 1) * pageSize;

    const conds = [];
    const values = [];
    const marketplace = typeof req.query.marketplace === 'string' ? req.query.marketplace.trim().toLowerCase() : '';
    if (marketplace === 'myntra_vb' || marketplace === 'myntra_ej') {
      // Filter-bar account ids map to marketplace + seller_account.
      values.push(marketplace);
      conds.push(`marketplace = 'myntra' AND seller_account = $${values.length}`);
    } else if (marketplace && marketplace !== 'all') {
      values.push(marketplace);
      conds.push(`marketplace = $${values.length}`);
    }
    if (req.query.startDate) { values.push(req.query.startDate); conds.push(`order_date >= $${values.length}`); }
    if (req.query.endDate)   { values.push(req.query.endDate);   conds.push(`order_date <= $${values.length}`); }
    if (req.query.category)  { values.push(req.query.category);  conds.push(`canonical_category = $${values.length}`); }
    if (req.query.sellerAccount && req.query.sellerAccount !== 'all') {
      values.push(req.query.sellerAccount);
      conds.push(`seller_account = $${values.length}`);
    }
    if (req.query.orderId) {
      values.push(req.query.orderId);
      conds.push(`order_id = $${values.length}`);
    }
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';

    const [dataRes, countRes] = await Promise.all([
      pool.query(`SELECT * FROM order_items_summary ${where} ORDER BY order_date DESC, order_item_id LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, pageSize, offset]),
      pool.query(`SELECT COUNT(*) AS total FROM order_items_summary ${where}`, values),
    ]);

    const total = +countRes.rows[0]?.total || 0;
    res.json({
      rows: dataRes.rows,
      total,
      page,
      pageSize,
      pages: Math.max(1, Math.ceil(total / pageSize)),
    });
  } catch (err) {
    console.error('[order-items-summary]', err);
    res.status(500).json({ error: err.message });
  }
});

export default router;
