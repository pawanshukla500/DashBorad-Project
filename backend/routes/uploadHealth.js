import express from 'express';
import { getPool, isDbConfigured } from '../db/index.js';
import { collectDataHealth, repairMyntraPaymentColumns } from '../services/dataHealth.js';
import { refreshOrderSettlementTotals } from '../services/orderSettlementTotals.js';
import { meeshoAccountFrom } from '../services/meeshoConsumerSql.js';

const router = express.Router();

const pct = (n, d) => (d > 0 ? +(n / d * 100).toFixed(1) : 0);

/**
 * Meesho linkage from the suborder identity flags (one row per (account, suborder), kept current by every import and
 * clear): orders with at least one native posting, returns that have their order, and the account-level row counts.
 * `account` null = every Meesho account. Same response shape as the other marketplaces, plus a `meesho` block.
 */
async function meeshoLinkage(pool, account) {
  const [flags, counts] = await Promise.all([
    pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE has_order)::int                         AS orders,
        COUNT(*) FILTER (WHERE has_order AND has_payment)::int         AS settled,
        COUNT(*) FILTER (WHERE has_order AND NOT has_payment)::int     AS orders_missing_payments,
        COUNT(*) FILTER (WHERE has_return)::int                        AS returns,
        COUNT(*) FILTER (WHERE has_return AND has_order)::int          AS returns_matched,
        COUNT(*) FILTER (WHERE has_return AND NOT has_order)::int      AS returns_without_order,
        COUNT(*) FILTER (WHERE has_payment AND NOT has_order)::int     AS payments_without_order
      FROM meesho_suborders
      WHERE ($1::text IS NULL OR seller_account = $1)
    `, [account]),
    pool.query(`
      SELECT
        (SELECT COUNT(*) FROM meesho_ads_cost WHERE ($1::text IS NULL OR seller_account = $1))::int              AS ads,
        (SELECT COUNT(*) FROM meesho_referral_payments WHERE ($1::text IS NULL OR seller_account = $1))::int     AS referral,
        (SELECT COUNT(*) FROM meesho_compensation_recovery WHERE ($1::text IS NULL OR seller_account = $1))::int AS compensation,
        (SELECT COUNT(*) FROM meesho_settlement_items WHERE $1::text IS NULL OR $1::text = 'default')::int       AS legacy_payment_rows
    `, [account]),
  ]);
  const f = flags.rows[0];
  const c = counts.rows[0];
  return {
    configured: true,
    marketplace: 'meesho',
    account,
    orders: f.orders,
    withItemId: f.orders,
    missingItemId: 0,
    itemIdPct: f.orders > 0 ? 100 : 0,
    returns: f.returns,
    settled: f.settled,
    unsettled: f.orders_missing_payments,
    settledPct: pct(f.settled, f.orders),
    returnsMatched: f.returns_matched,
    returnsMatchedPct: pct(f.returns_matched, f.returns),
    meesho: {
      ordersMissingPayments: f.orders_missing_payments,
      returnsWithoutOrder: f.returns_without_order,
      paymentsWithoutOrder: f.payments_without_order,
      adsRows: c.ads,
      referralRows: c.referral,
      compensationRows: c.compensation,
      legacyPaymentRows: c.legacy_payment_rows,
    },
    checklist: [
      { key: 'orders', label: 'Sales / orders', required: true },
      { key: 'returns', label: 'Returns', required: true },
      { key: 'meesho-settlement', label: 'Settlement (payment)', required: true },
    ],
  };
}

/**
 * GET /api/upload/linkage-health?marketplace=flipkart|amazon|all
 * Recon checklist metrics for Uploads.
 */
router.get('/linkage-health', async (req, res) => {
  if (!(await isDbConfigured())) {
    return res.json({ configured: false });
  }
  try {
    const pool = getPool();
    const requestedMarketplace = (req.query.marketplace || '').toLowerCase();
    const marketplace = requestedMarketplace && requestedMarketplace !== 'all'
      ? requestedMarketplace
      : null;
    if (requestedMarketplace === 'meesho') {
      const requestedAccount = req.query.account || req.query.seller_account;
      return res.json(await meeshoLinkage(pool, requestedAccount ? meeshoAccountFrom(requestedAccount) : null));
    }

    // Do not query the unified_settlements VIEW here. For Amazon it expands and
    // aggregates every settlement line before the order match; five browser
    // refreshes could therefore monopolise the pool and block normal uploads.
    // The physical source tables below have narrow lookup indexes and preserve
    // the same linkage rules: Amazon uses (order_id, seller SKU); Flipkart uses
    // order_item_id. Other marketplace settlement importers do not yet write a
    // reconciliation source, so they correctly show zero linked settlements.
    const [r1, r2_fk, r2_amz, r3, r4_fk, r4_amz] = await Promise.all([
      pool.query(`
        SELECT
          COUNT(*)::int AS orders,
          COUNT(*) FILTER (WHERE NULLIF(order_item_id, '') IS NOT NULL)::int AS with_item_id,
          COUNT(*) FILTER (WHERE NULLIF(order_item_id, '') IS NULL)::int AS missing_item_id
        FROM orders
        WHERE ($1::text IS NULL OR COALESCE(marketplace, 'flipkart') = $1)
      `, [marketplace]),
      pool.query(`
        SELECT COUNT(*)::int AS settled
        FROM orders o
        WHERE ($1::text IS NULL OR COALESCE(o.marketplace, 'flipkart') = $1)
          AND COALESCE(o.marketplace, 'flipkart') = 'flipkart'
          AND EXISTS (SELECT 1 FROM fk_settlement_orders f WHERE f.order_item_id = o.order_item_id)
      `, [marketplace]),
      pool.query(`
        SELECT COUNT(*)::int AS settled
        FROM orders o
        WHERE ($1::text IS NULL OR COALESCE(o.marketplace, 'flipkart') = $1)
          AND COALESCE(o.marketplace, 'flipkart') = 'amazon'
          AND EXISTS (
             SELECT 1 FROM amazon_settlement_lines a 
             WHERE a.order_id = o.order_id 
               AND (NULLIF(a.sku, '') IS NULL OR o.sku = a.sku)
          )
      `, [marketplace]),
      pool.query(`
        SELECT COUNT(*)::int AS returns
        FROM returns r
        WHERE ($1::text IS NULL OR COALESCE(r.marketplace, 'flipkart') = $1)
      `, [marketplace]),
      pool.query(`
        SELECT COUNT(*)::int AS matched_to_orders
        FROM returns r
        WHERE ($1::text IS NULL OR COALESCE(r.marketplace, 'flipkart') = $1)
          AND COALESCE(r.marketplace, 'flipkart') = 'flipkart'
          AND EXISTS (SELECT 1 FROM orders o WHERE o.order_item_id = r.order_item_id)
      `, [marketplace]),
      pool.query(`
        SELECT COUNT(*)::int AS matched_to_orders
        FROM returns r
        WHERE ($1::text IS NULL OR COALESCE(r.marketplace, 'flipkart') = $1)
          AND COALESCE(r.marketplace, 'flipkart') = 'amazon'
          AND EXISTS (SELECT 1 FROM orders o WHERE o.order_id = r.order_id AND o.sku = r.sku)
      `, [marketplace])
    ]);

    // Amazon only: how complete the links the API sync fills are (COD / prepaid, warehouse, reimbursements -> orders).
    let amazonLinks = null;
    if (requestedMarketplace === 'amazon') {
      const [facts, reimb] = await Promise.all([
        // payment_method exists only after the SP-API migration, which can still be pending: then the card simply has no link metrics.
        pool.query(`SELECT COUNT(*)::int AS orders, COUNT(payment_method)::int AS with_payment_method, COUNT(warehouse_id)::int AS with_warehouse
                       FROM orders WHERE marketplace = 'amazon'`).catch(() => null),
        // The reimbursements table exists only after the SP-API migration; its absence must not break the card.
        pool.query(`SELECT COUNT(*)::int AS total,
                            COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM orders o WHERE o.marketplace = 'amazon' AND o.order_id = r.amazon_order_id AND o.sku = r.sku))::int AS linked
                       FROM amazon_reimbursements r`).catch(() => ({ rows: [{ total: 0, linked: 0 }] })),
      ]);
      const f = facts?.rows[0]; const m = reimb.rows[0];
      if (f) {
        amazonLinks = {
          paymentMethodPct: pct(f.with_payment_method, f.orders), warehousePct: pct(f.with_warehouse, f.orders),
          reimbursements: m.total, reimbursementsLinkedPct: pct(m.linked, m.total),
        };
      }
    }

    const orders = r1.rows[0].orders;
    const withItemId = r1.rows[0].with_item_id;
    const settled = r2_fk.rows[0].settled + r2_amz.rows[0].settled;
    const totalReturns = r3.rows[0].returns;
    const matchedReturns = r4_fk.rows[0].matched_to_orders + r4_amz.rows[0].matched_to_orders;

    res.json({
      configured: true,
      marketplace: requestedMarketplace || 'all',
      orders,
      withItemId,
      missingItemId: r1.rows[0].missing_item_id || 0,
      itemIdPct: orders > 0 ? +(withItemId / orders * 100).toFixed(1) : 0,
      returns: totalReturns,
      settled,
      unsettled: Math.max(orders - settled, 0),
      settledPct: orders > 0 ? +(settled / orders * 100).toFixed(1) : 0,
      returnsMatched: matchedReturns,
      returnsMatchedPct: totalReturns > 0 ? +(matchedReturns / totalReturns * 100).toFixed(1) : 0,
      ...(amazonLinks ? { amazonLinks } : {}),
      checklist: requestedMarketplace === 'amazon' ? [
        { key: 'amazon-sale-orders', label: 'Sale orders', required: true },
        { key: 'amazon-fba-returns', label: 'FBA returns', required: false },
        { key: 'amazon-flex-returns', label: 'Flex returns', required: false },
        { key: 'amazon-settlement', label: 'Settlement (payment)', required: true },
      ] : [
        { key: 'orders', label: 'Sales / orders', required: true },
        { key: 'returns', label: 'Returns', required: true },
        { key: 'fk-settlement', label: 'FK settlement report', required: true },
      ],
    });
  } catch (e) {
    console.error('[linkage-health]', e);
    res.status(e.status || 500).json({ error: e.message });
  }
});

/**
 * GET /api/upload/data-health
 * Stored rows that show the marks of the old upload parsing / derivation bugs,
 * and what to re-upload or repair (services/dataHealth.js). Run on demand: some
 * checks join large tables, so Uploads never loads it automatically.
 */
router.get('/data-health', async (req, res) => {
  if (!(await isDbConfigured())) return res.json({ configured: false });
  try {
    res.json({ configured: true, ...(await collectDataHealth(getPool())) });
  } catch (e) {
    console.error('[data-health]', e);
    res.status(500).json({ error: e.message });
  }
});

/**
 * POST /api/upload/data-health/repair/myntra-payment-columns
 * Clears payment columns of Myntra orders left without any payment row, then
 * rebuilds the settlement totals read model. Operator / admin (mutation guard on /api/upload).
 */
router.post('/data-health/repair/myntra-payment-columns', async (req, res) => {
  if (!(await isDbConfigured())) return res.status(503).json({ error: 'Database not configured' });
  try {
    const pool = getPool();
    const { ordersReset, ordersRestored } = await repairMyntraPaymentColumns(pool);
    await refreshOrderSettlementTotals(pool);
    res.json({ ok: true, ordersReset, ordersRestored });
  } catch (e) {
    console.error('[data-health repair]', e);
    res.status(500).json({ error: e.message });
  }
});

export default router;
