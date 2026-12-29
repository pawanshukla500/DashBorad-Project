import express from 'express';
import { getPool, isDbConfigured } from '../db/index.js';
import { ORDER_SETTLEMENT_TOTALS_TABLE } from '../services/orderSettlementTotals.js';
import { orderScopeSql, orderTotalsSql, sameOrderSql } from '../services/orderScopeSql.js';
import { pagination } from '../utils/requestParams.js';
import { classifyMyntraNod, summarizeMyntraNod } from '../services/myntraNodClassification.js';
import {
  channelMarketplaces,
  computeOutstandingMatrix,
  storedAccounts,
  getOutstandingConfig,
  updateOutstandingConfig,
} from '../services/outstandingPaymentsService.js';
import { reportCacheMiddleware } from '../services/reportCache.js';
import { LIVE_ORDERS, STORED_ORDERS } from '../services/orderFacts.js';
import { ORDER_FACTS, readTogether } from '../services/reportStore.js';
import { MASTER_CATEGORY_SQL, MASTER_CATEGORY_JOINS, masterCategoryScalarSql } from '../services/categorySql.js';
import {
  meeshoAccountFrom, meeshoLegacyUnsupersededSql, meeshoNonOrderLinesSql, unsettledOrderSql,
} from '../services/meeshoConsumerSql.js';
import { IST_TODAY_SQL, payableStatusSql, RETURNED_STATUSES_SQL } from '../services/orderStatusSql.js';

const router = express.Router();

// Aggregate reads share the version-validated report cache and its compute
// gate (services/reportCache.js). The Outstanding matrix alone ran ~5 s per
// view with no cache. Row-detail endpoints (/items, /unsettled,
// /outstanding/orders, /outstanding/invoices, /by-order) stay uncached.
const RECONCILE_CACHE_PATHS = new Set([
  '/summary',
  '/unified-linkup',
  '/outstanding/summary',
  '/outstanding/config',
  '/non-order',
]);
router.use(reportCacheMiddleware(req => RECONCILE_CACHE_PATHS.has(req.path)));

// ── GET /api/reconcile/unified-linkup ───────────────────────────────────────────────
router.get('/unified-linkup', async (req, res) => {
  if (!(await isDbConfigured())) return res.json({ configured: false, data: [], total: 0 });
  try {
    const pool = getPool();
    const { page, pageSize, offset } = pagination(req.query, { defaultPageSize: 50, maxPageSize: 200 });

    const { where, values } = buildFilters(req.query, {
      alias: 'o',
      dateColumn: 'order_date',
      categoryColumn: masterCategoryScalarSql('o'),
      ordersOnly: true,
    });

    // One row per order: the page is chosen from orders alone, with the filters the count uses,
    // and returns and settlements are added up per order afterwards, so neither can multiply the other.
    const [data, cnt] = await Promise.all([
      pool.query(`
        SELECT
          o.id, o.order_id, o.order_item_id, o.order_date, o.marketplace, o.seller_account,
          o.sku, ${MASTER_CATEGORY_SQL} AS category, o.fulfilment_type, o.orders_status, o.final_invoice_amount
        FROM orders o
        ${MASTER_CATEGORY_JOINS}
        WHERE 1=1 ${where}
        ORDER BY o.order_date DESC NULLS LAST, o.id DESC
        LIMIT $${values.length + 1} OFFSET $${values.length + 2}
      `, [...values, pageSize, offset]),
      pool.query(`SELECT COUNT(*) AS total FROM orders o WHERE 1=1 ${where}`, values),
    ]);
    const orderIds = data.rows.map(row => row.id);
    const itemIds = data.rows.map(row => row.order_item_id);
    const marketplaces = [...new Set(data.rows.map(row => (row.marketplace === 'shopsy' ? 'flipkart' : row.marketplace)))];
    const [returned, settled] = orderIds.length ? await Promise.all([
      pool.query(`
        SELECT DISTINCT ON (o.id) o.id, rt.return_status, rt.return_type, rt.return_reason
        FROM orders o
        JOIN order_returns rt ON ${sameOrderSql('rt')}
        WHERE o.id = ANY($1) AND rt.order_item_id = ANY($2)
        ORDER BY o.id, rt.return_requested_date DESC NULLS LAST, rt.id DESC
      `, [orderIds, itemIds]),
      // The ids and marketplaces are repeated on the view so PostgreSQL reads only the branches and rows this page needs.
      pool.query(`
        SELECT o.id,
          SUM(s.sale_amount)     AS total_sale_amount,
          SUM(s.bank_settlement) AS total_bank_settlement,
          SUM(s.refund)          AS total_refund,
          COUNT(*)               AS settlement_count
        FROM orders o
        JOIN unified_settlements s ON ${sameOrderSql('s')}
        WHERE o.id = ANY($1) AND s.order_item_id = ANY($2) AND s.marketplace = ANY($3)
        GROUP BY o.id
      `, [orderIds, itemIds, marketplaces]),
    ]) : [{ rows: [] }, { rows: [] }];
    const returnOf = new Map(returned.rows.map(row => [row.id, row]));
    const settlementOf = new Map(settled.rows.map(row => [row.id, row]));
    const NO_RETURN = { return_status: null, return_type: null, return_reason: null };
    const NO_SETTLEMENT = { total_sale_amount: 0, total_bank_settlement: 0, total_refund: 0, settlement_count: 0 };
    const rows = data.rows.map(row => ({ ...row, ...(returnOf.get(row.id) || NO_RETURN), ...(settlementOf.get(row.id) || NO_SETTLEMENT) }));

    res.json({ data: rows, total: +cnt.rows[0].total, page, pageSize });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});


// The UI selects Myntra by account (myntra_vb / myntra_ej), while orders,
// invoices and unified_settlements store marketplace = 'myntra' plus
// seller_account. Comparing the account id with `marketplace` matched nothing,
// and the summary then fell through to its all-marketplace branch.
export function marketplaceScope(q = {}) {
  let marketplace = q.marketplace && q.marketplace !== 'all' ? String(q.marketplace).toLowerCase() : null;
  const requestedAccount = q.seller_account || q.sellerAccount || null;
  let sellerAccount = requestedAccount;
  if (sellerAccount === 'all') sellerAccount = null;
  if (marketplace === 'myntra_vb' || marketplace === 'myntra_ej') {
    sellerAccount = sellerAccount || marketplace;
    marketplace = 'myntra';
  }
  // A Meesho suborder number is only unique inside its seller account: Meesho reports always have one, 'all' asks for every account.
  if (marketplace === 'meesho' && !requestedAccount) sellerAccount = 'default';
  return { mkt: marketplace, sellerAcc: sellerAccount };
}

// An optional YYYY-MM-DD query value that names a real day; anything else would reach PostgreSQL and answer 500.
function badDateRange({ startDate, endDate } = {}) {
  return [startDate, endDate].some(d => d && !(/^\d{4}-\d{2}-\d{2}$/.test(d) && new Date(`${d}T00:00:00Z`).toJSON()?.startsWith(d)));
}
const DATE_ERROR = 'startDate and endDate must be YYYY-MM-DD';

// ── Filter builder ────────────────────────────────────────────────────────────
export function buildFilters(q, {
  alias = 'fko',
  dateColumn = 'payment_date',
  categoryColumn = 'product_sub_category',
  ordersOnly = false, // `alias` is orders: the settlement filters ask whether any settlement of the order matches
} = {}) {
  const onSettlement = condition => (ordersOnly
    ? `EXISTS (SELECT 1 FROM unified_settlements s WHERE ${sameOrderSql('s', alias)} AND ${condition('s')})`
    : condition(alias));
  const conds  = [];
  const values = [];
  // Both aliases in use (orders, unified_settlements) carry seller_account.
  const { mkt, sellerAcc } = marketplaceScope(q);
  if (mkt) { conds.push(`${alias}.marketplace = $${values.push(mkt)}`); }
  if (sellerAcc) { conds.push(`${alias}.seller_account = $${values.push(sellerAcc)}`); }
  if (q.startDate)      { conds.push(`${alias}.${dateColumn} >= $${values.push(q.startDate)}`); }
  if (q.endDate)        { conds.push(`${alias}.${dateColumn} <= $${values.push(q.endDate)}`); }
  if (q.category) {
    const colExpr = categoryColumn.includes('(') || categoryColumn.includes('.') ? categoryColumn : `${alias}.${categoryColumn}`;
    conds.push(`${colExpr} = $${values.push(q.category)}`);
  }
  if (q.neftId)         { const neft = `$${values.push(q.neftId)}`; conds.push(onSettlement(s => `${s}.neft_id = ${neft}`)); }
  if (q.orderId)        { conds.push(`(${alias}.order_id = $${values.push(q.orderId)} OR ${alias}.order_item_id = $${values.push(q.orderId)})`); }
  if (q.suspiciousOnly === '1') {
    conds.push(`(${alias}.marketplace IS DISTINCT FROM 'meesho' AND ${onSettlement(s => `${s}.bank_settlement < 0`)} AND NOT EXISTS (SELECT 1 FROM order_returns rx WHERE ${sameOrderSql('rx', alias)}))`);
  }
  return { where: conds.length ? ' AND ' + conds.join(' AND ') : '', values };
}

// Total deduction expression. A Meesho posting row carries signed net fees (a charge is positive, a credit negative) and a
// Flipkart row the export's signs (a charge is negative, a reversal positive, Marketplace Fee holding every fee before tax):
// both are summed signed, because an ABS would turn a credit into a second charge. The other branches of the view are unsigned.
const DEDUCTIONS_SQL = `CASE WHEN fko.marketplace = 'meesho' THEN
    COALESCE(fko.commission,0) + COALESCE(fko.fixed_fee,0) + COALESCE(fko.pick_pack_fee,0) + COALESCE(fko.shipping_fee,0) +
    COALESCE(fko.reverse_shipping,0) + COALESCE(fko.tcs,0) + COALESCE(fko.tds,0) + COALESCE(fko.gst_on_mp_fees,0) + COALESCE(fko.mp_other_fee,0)
  WHEN fko.marketplace = 'flipkart' THEN
    -(COALESCE(fko.marketplace_fee,0) + COALESCE(fko.tcs,0) + COALESCE(fko.tds,0) + COALESCE(fko.gst_on_mp_fees,0))
  ELSE
  ABS(COALESCE(fko.commission,0))              + ABS(COALESCE(fko.fixed_fee,0))          +
  ABS(COALESCE(fko.collection_fee,0))          + ABS(COALESCE(fko.pick_pack_fee,0))      +
  ABS(COALESCE(fko.shipping_fee,0))            + ABS(COALESCE(fko.reverse_shipping,0))   +
  ABS(COALESCE(fko.no_cost_emi_fee,0))         + ABS(COALESCE(fko.installation_fee,0))   +
  ABS(COALESCE(fko.tech_visit_fee,0))          + ABS(COALESCE(fko.uninstallation_fee,0)) +
  ABS(COALESCE(fko.customer_addon_recovery,0)) + ABS(COALESCE(fko.franchise_fee,0))      +
  ABS(COALESCE(fko.shopsy_marketing_fee,0))    + ABS(COALESCE(fko.cancellation_fee,0))   +
  ABS(COALESCE(fko.tcs,0)) + ABS(COALESCE(fko.tds,0)) + ABS(COALESCE(fko.gst_on_mp_fees,0))
  END
`;

// Meesho claims (column AM) are a positive money-in on a posting; the legacy table kept them per settlement row. `account` is the
// bind parameter holding the seller account (null = every account); without one the totals cover all accounts.
const accountOnly = (account, column) => (account ? ` AND (${account}::text IS NULL OR ${column} = ${account}::text)` : '');
const meeshoClaimsTotalSql = account => `
          COALESCE((SELECT SUM(p.claims) FROM meesho_payment_postings p WHERE COALESCE(p.claims, 0) <> 0${accountOnly(account, 'p.seller_account')}), 0) +
          COALESCE((SELECT SUM(l.claims) FROM meesho_settlement_items l WHERE COALESCE(l.claims, 0) <> 0${accountOnly(account, "'default'")} AND ${meeshoLegacyUnsupersededSql('l')}), 0)`;
const meeshoLineTotalSql = (kind, account) => `COALESCE((SELECT SUM(n.amount) FROM (${meeshoNonOrderLinesSql()}) n WHERE n.kind ${kind}${accountOnly(account, 'n.seller_account')}), 0)`;

// ── GET /api/reconcile/summary ────────────────────────────────────────────────
router.get('/summary', async (req, res) => {
  if (!(await isDbConfigured())) return res.json({ configured: false });
  try {
    const pool = getPool();
    const { where, values } = buildFilters(req.query);

    const { mkt, sellerAcc } = marketplaceScope(req.query);

    let unsettleWhere = '';
    const unsettleVals = [];
    if (mkt) {
      unsettleWhere += ` AND o.marketplace = $${unsettleVals.push(mkt)}`;
    }
    if (sellerAcc && sellerAcc !== 'all') {
      unsettleWhere += ` AND o.seller_account = $${unsettleVals.push(sellerAcc)}`;
    }

    let nonOrdQuery;
    if (mkt === 'flipkart') {
      nonOrdQuery = pool.query(`
        SELECT
          COALESCE((SELECT SUM(settlement_value) FROM fk_spf_claims),     0) AS spf_total,
          COALESCE((SELECT SUM(settlement_value) FROM fk_storage_recall), 0) AS storage_total,
          COALESCE((SELECT SUM(settlement_value) FROM fk_ads),            0) AS ads_total,
          COALESCE((SELECT SUM(settlement_value) FROM fk_google_ads),     0) AS google_ads_total,
          0 AS myntra_nod_total,
          0 AS meesho_claims_total
      `);
    } else if (mkt === 'amazon') {
      nonOrdQuery = pool.query(`
        SELECT
          COALESCE((SELECT SUM(amount) FROM amazon_settlement_lines WHERE amount_type = 'FBA Inventory Reimbursement' OR amount_description IN ('SAFE-T Reimbursement', 'Reimbursement for Lost packages')), 0) AS spf_total,
          COALESCE((SELECT SUM(amount) FROM amazon_settlement_lines WHERE (amount_type ILIKE '%Storage%' OR amount_type ILIKE '%Removal%')), 0) AS storage_total,
          COALESCE((SELECT SUM(amount) FROM amazon_settlement_lines WHERE amount_type = 'Cost of Advertising'), 0) AS ads_total,
          0 AS google_ads_total,
          0 AS myntra_nod_total,
          0 AS meesho_claims_total
      `);
    } else if (mkt === 'myntra') {
      // Bound parameter, never string-spliced: a query string value inside the
      // SQL text ran as the API's database user (stacked statements included).
      const accountValues = (sellerAcc && sellerAcc !== 'all') ? [String(sellerAcc)] : [];
      const myntraAccFilter = accountValues.length ? 'AND seller_account = $1' : '';
      nonOrdQuery = pool.query(`
        SELECT
          0 AS spf_total,
          0 AS storage_total,
          0 AS ads_total,
          0 AS google_ads_total,
          COALESCE((SELECT SUM(amount_received) FROM mp_invoices WHERE marketplace = 'myntra' ${myntraAccFilter} AND (order_type = 'nod' OR notes ILIKE '%nod%' OR invoice_number ILIKE '%nod%')), 0) AS myntra_nod_total,
          0 AS meesho_claims_total
      `, accountValues);
    } else if (mkt === 'meesho') {
      nonOrdQuery = pool.query(`
        SELECT
          0 AS spf_total,
          0 AS storage_total,
          ${meeshoLineTotalSql("= 'ads'", '$1')} AS ads_total,
          0 AS google_ads_total,
          0 AS myntra_nod_total,
          ${meeshoClaimsTotalSql('$1')} AS meesho_claims_total,
          ${meeshoLineTotalSql("= 'referral'", '$1')} AS meesho_referral_total,
          ${meeshoLineTotalSql("IN ('platform_compensation', 'platform_recovery')", '$1')} AS meesho_platform_total
      `, [sellerAcc]);
    } else {
      nonOrdQuery = pool.query(`
        SELECT
          COALESCE((SELECT SUM(settlement_value) FROM fk_spf_claims),     0) +
          COALESCE((SELECT SUM(amount) FROM amazon_settlement_lines WHERE amount_type = 'FBA Inventory Reimbursement' OR amount_description IN ('SAFE-T Reimbursement', 'Reimbursement for Lost packages')), 0) AS spf_total,
          COALESCE((SELECT SUM(settlement_value) FROM fk_storage_recall), 0) +
          COALESCE((SELECT SUM(amount) FROM amazon_settlement_lines WHERE (amount_type ILIKE '%Storage%' OR amount_type ILIKE '%Removal%')), 0) AS storage_total,
          COALESCE((SELECT SUM(settlement_value) FROM fk_ads),            0) +
          COALESCE((SELECT SUM(amount) FROM amazon_settlement_lines WHERE amount_type = 'Cost of Advertising'), 0) +
          ${meeshoLineTotalSql("= 'ads'")} AS ads_total,
          COALESCE((SELECT SUM(settlement_value) FROM fk_google_ads),     0) AS google_ads_total,
          COALESCE((SELECT SUM(amount_received) FROM mp_invoices WHERE marketplace = 'myntra' AND (order_type = 'nod' OR notes ILIKE '%nod%' OR invoice_number ILIKE '%nod%')), 0) AS myntra_nod_total,
          ${meeshoClaimsTotalSql()} AS meesho_claims_total,
          ${meeshoLineTotalSql("= 'referral'")} AS meesho_referral_total,
          ${meeshoLineTotalSql("IN ('platform_compensation', 'platform_recovery')")} AS meesho_platform_total
      `);
    }

    const [sett, unsett, nonOrd] = await Promise.all([
      pool.query(`
        SELECT
          COUNT(*)                                    AS total_rows,
          COUNT(DISTINCT fko.order_item_id)           AS settled_items,
          SUM(COALESCE(fko.sale_amount, 0))           AS total_sale,
          SUM(COALESCE(fko.total_offer_amount, 0))    AS total_offer,
          SUM(${DEDUCTIONS_SQL})                      AS total_deductions,
          SUM(COALESCE(fko.bank_settlement, 0))       AS bank_received,
          COUNT(DISTINCT CASE WHEN r.return_id IS NOT NULL THEN fko.order_item_id END)
                                                      AS returned_items,
          -- Several postings for one Meesho suborder are the normal shape (one per transaction), never a duplicate settlement,
          -- and a negative posting is an RTO / return-shipping row: neither is counted for Meesho.
          SUM(CASE WHEN fko.marketplace IS DISTINCT FROM 'meesho' AND sc.cnt > 1 THEN 1 ELSE 0 END) AS multi_settled_rows,
          SUM(CASE
                WHEN fko.marketplace IS DISTINCT FROM 'meesho' AND fko.bank_settlement < 0 AND r.return_id IS NULL THEN 1 ELSE 0
              END)                                    AS suspicious_negative,
          MIN(fko.payment_date)                       AS period_start,
          MAX(fko.payment_date)                       AS period_end,
          COUNT(DISTINCT fko.neft_id)                 AS neft_count
        FROM unified_settlements fko
        LEFT JOIN order_returns r ON ${sameOrderSql('r', 'fko')}
        LEFT JOIN (
          SELECT u.order_item_id, ${orderScopeSql('u')} AS order_scope, COUNT(*) AS cnt
          FROM   unified_settlements u
          WHERE  u.marketplace IS DISTINCT FROM 'meesho'
          GROUP BY u.order_item_id, order_scope
        ) sc ON ${orderTotalsSql('sc', 'fko')}
        WHERE 1=1 ${where}
      `, values),
      pool.query(`
        SELECT
          COUNT(*)                                      AS unsettled_items,
          SUM(COALESCE(o.final_invoice_amount, 0))      AS unsettled_amount
        FROM orders o
        WHERE ${unsettledOrderSql('o')}
        AND ${payableStatusSql('o')}
        AND o.return_type IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM order_returns ret WHERE ${sameOrderSql('ret')}
        )
        ${unsettleWhere}
      `, unsettleVals),
      nonOrdQuery,
    ]);

    res.json({
      ...sett.rows[0],
      ...unsett.rows[0],
      nonOrder: nonOrd.rows[0],
    });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ── GET /api/reconcile/items ──────────────────────────────────────────────────
router.get('/items', async (req, res) => {
  if (!(await isDbConfigured())) return res.json({ configured: false, data: [], total: 0 });
  try {
    const pool = getPool();
    const { page, pageSize, offset } = pagination(req.query, { defaultPageSize: 50, maxPageSize: 200 });

    const { where, values } = buildFilters(req.query);
    const dataValues = [...values, pageSize, offset];
    const pageSizeParam = `$${values.length + 1}`;
    const offsetParam   = `$${values.length + 2}`;

    const [data, cnt] = await Promise.all([
      pool.query(`
        SELECT
          fko.order_item_id, fko.order_id,
          fko.order_date, fko.payment_date, fko.neft_id,
          fko.seller_sku, fko.product_sub_category AS category,
          fko.fulfilment_type, fko.shipping_zone, fko.quantity,
          fko.return_type, fko.item_return_status, fko.commission_rate,
          fko.sale_amount, fko.total_offer_amount, fko.my_share, fko.bank_settlement,
          fko.commission, fko.fixed_fee, fko.collection_fee, fko.pick_pack_fee,
          fko.shipping_fee, fko.reverse_shipping, fko.no_cost_emi_fee,
          fko.installation_fee, fko.tech_visit_fee, fko.uninstallation_fee,
          fko.customer_addon_recovery, fko.franchise_fee,
          fko.shopsy_marketing_fee, fko.cancellation_fee,
          fko.tcs, fko.tds, fko.gst_on_mp_fees,
          fko.offer_amount_discount_mp, fko.total_discount_mp_fee,
          (${DEDUCTIONS_SQL}) AS total_deductions,
          COUNT(*) OVER (PARTITION BY fko.order_item_id, CASE WHEN fko.marketplace = 'meesho' THEN fko.seller_account END) AS settlement_count,
          CASE
            WHEN fko.marketplace IS DISTINCT FROM 'meesho' AND fko.bank_settlement < 0 AND r.return_id IS NULL THEN 1
            ELSE 0
          END AS suspicious_negative,
          r.return_status, r.return_reason, r.return_type AS ret_type,
          o.category AS order_category, o.orders_status
        FROM unified_settlements fko
        LEFT JOIN orders  o ON ${sameOrderSql('o', 'fko')}
        LEFT JOIN order_returns r ON ${sameOrderSql('r', 'fko')}
        WHERE 1=1 ${where}
        ORDER BY fko.payment_date DESC, fko.order_item_id, fko.neft_id
        LIMIT ${pageSizeParam} OFFSET ${offsetParam}
      `, dataValues),
      pool.query(`
        SELECT COUNT(*) AS total
        FROM unified_settlements fko
        WHERE 1=1 ${where}
      `, values),
    ]);

    res.json({ data: data.rows, total: +cnt.rows[0].total, page, pageSize });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ── GET /api/reconcile/unsettled ──────────────────────────────────────────────
router.get('/unsettled', async (req, res) => {
  if (!(await isDbConfigured())) return res.json({ configured: false, data: [], total: 0 });
  try {
    const pool = getPool();
    const { page, pageSize, offset } = pagination(req.query, { defaultPageSize: 50, maxPageSize: 200 });

    const { mkt, sellerAcc } = marketplaceScope(req.query);

    let filterSql = '';
    const vals = [];
    if (mkt) {
      filterSql += ` AND o.marketplace = $${vals.push(mkt)}`;
    }
    if (sellerAcc) {
      filterSql += ` AND o.seller_account = $${vals.push(sellerAcc)}`;
    }

    const dataVals = [...vals, pageSize, offset];

    const [data, cnt] = await Promise.all([
      pool.query(`
        SELECT
          o.order_item_id, o.order_id,
          TO_CHAR(o.order_date, 'YYYY-MM-DD') AS order_date,
          o.sku, o.category, o.fulfilment_type,
          o.orders_status, o.final_invoice_amount,
          o.weight_slab, o.shipping_zone, o.marketplace, o.seller_account,
          rt.return_status, rt.return_type AS ret_type, rt.return_reason
        FROM orders o
        LEFT JOIN order_returns rt ON ${sameOrderSql('rt')}
        WHERE ${unsettledOrderSql('o')}
        AND ${payableStatusSql('o')}
        AND o.return_type IS NULL
        AND rt.order_item_id IS NULL
        ${filterSql}
        ORDER BY o.order_date DESC NULLS LAST
        LIMIT $${vals.length + 1} OFFSET $${vals.length + 2}
      `, dataVals),
      pool.query(`
        SELECT COUNT(*) AS total
        FROM orders o
        LEFT JOIN order_returns rt ON ${sameOrderSql('rt')}
        WHERE ${unsettledOrderSql('o')}
        AND ${payableStatusSql('o')}
        AND o.return_type IS NULL
        AND rt.order_item_id IS NULL
        ${filterSql}
      `, vals),
    ]);

    res.json({ data: data.rows, total: +cnt.rows[0].total, page, pageSize });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ── GET /api/reconcile/outstanding/summary ────────────────────────────────────
// Consolidated and marketplace-wise overview of outstanding amounts & aging (B2C & D2C)
router.get('/outstanding/summary', async (req, res) => {
  if (!(await isDbConfigured())) return res.json({ configured: false });
  const { startDate = null, endDate = null } = req.query;
  if (badDateRange(req.query)) return res.status(400).json({ error: DATE_ERROR });
  try {
    const pool = getPool();
    const { mkt, sellerAcc } = marketplaceScope(req.query);
    const result = await computeOutstandingMatrix(pool, { marketplace: mkt, sellerAccount: sellerAcc, startDate, endDate });
    res.json(result);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ── GET /api/reconcile/outstanding/config ──────────────────────────────────────
router.get('/outstanding/config', async (req, res) => {
  if (!(await isDbConfigured())) return res.json({ configured: false, data: [] });
  try {
    const pool = getPool();
    const configs = await getOutstandingConfig(pool);
    res.json({ success: true, data: configs });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ── PUT /api/reconcile/outstanding/config/:channelKey ─────────────────────────
router.put('/outstanding/config/:channelKey', async (req, res) => {
  if (!(await isDbConfigured())) return res.json({ configured: false });
  const body = req.body || {};
  const dayField = key => {
    const value = body[key];
    if (value === undefined || value === null || value === '') return { value: null };
    const n = Number(value);
    return Number.isInteger(n) && n >= 0 && n <= 365 ? { value: n } : { error: `${key} must be a whole number of days between 0 and 365` };
  };
  const grace = dayField('grace_period_days');
  const cycle = dayField('payment_cycle_days');
  const invalid = grace.error || cycle.error
    || (body.is_active !== undefined && body.is_active !== null && typeof body.is_active !== 'boolean' ? 'is_active must be true or false' : null);
  if (invalid) return res.status(400).json({ error: invalid });
  try {
    const pool = getPool();
    const updated = await updateOutstandingConfig(pool, req.params.channelKey, {
      grace_period_days: grace.value,
      payment_cycle_days: cycle.value,
      is_active: typeof body.is_active === 'boolean' ? body.is_active : null,
    });
    if (!updated) {
      return res.status(404).json({ error: `Channel configuration not found for '${req.params.channelKey}'` });
    }
    res.json({ success: true, data: updated });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ── GET /api/reconcile/outstanding/orders ──────────────────────────────────────
router.get('/outstanding/orders', async (req, res) => {
  if (badDateRange(req.query)) return res.status(400).json({ error: DATE_ERROR });
  const { page, pageSize, offset } = pagination(req.query, { defaultPageSize: 50, maxPageSize: 200 });
  if (!(await isDbConfigured())) return res.json({ configured: false, data: [], total: 0, total_amount: 0, page, pageSize });
  try {
    const pool = getPool();
    const { mkt, sellerAcc } = marketplaceScope(req.query);
    const agingBucket = req.query.aging_bucket || req.query.agingBucket || null;
    const status = req.query.status || null;
    const search = (req.query.search || '').trim();
    const startDate = req.query.startDate || null;
    const endDate = req.query.endDate || null;
    const type = (req.query.type || req.query.tab || 'unsettled').toLowerCase();

    let filterSql = '';
    const vals = [];

    if (mkt) filterSql += ` AND o.marketplace = ANY($${vals.push(channelMarketplaces(mkt))})`;
    if (sellerAcc && sellerAcc !== 'all') filterSql += ` AND o.seller_account = ANY($${vals.push(storedAccounts(sellerAcc))})`;
    if (startDate) filterSql += ` AND o.order_date >= $${vals.push(startDate)}`;
    if (endDate) filterSql += ` AND o.order_date <= $${vals.push(endDate)}`;

    if (type === 'returns') {
      filterSql += ` AND (o.orders_status IN ${RETURNED_STATUSES_SQL} OR o.return_type IS NOT NULL OR rt.order_item_id IS NOT NULL)`;
      if (status && status !== 'all') filterSql += ` AND o.orders_status = $${vals.push(status)}`;
    } else {
      filterSql += ` AND ${payableStatusSql('o')} AND o.return_type IS NULL AND rt.order_item_id IS NULL`;
      if (status && status !== 'all') filterSql += ` AND o.orders_status = $${vals.push(status)}`;
    }

    if (agingBucket && agingBucket !== 'all') {
      const b = String(agingBucket).toLowerCase().replace(/\s+/g, '').replace(/days/g, '');
      if (b === '0-15' || b === '0_15') {
        filterSql += ` AND (${IST_TODAY_SQL} - o.order_date::date) <= 15`;
      } else if (b === '16-30' || b === '16_30') {
        filterSql += ` AND (${IST_TODAY_SQL} - o.order_date::date) > 15 AND (${IST_TODAY_SQL} - o.order_date::date) <= 30`;
      } else if (b === '31-60' || b === '31_60') {
        filterSql += ` AND (${IST_TODAY_SQL} - o.order_date::date) > 30 AND (${IST_TODAY_SQL} - o.order_date::date) <= 60`;
      } else if (b === '60+' || b === '60_plus' || b === '60plus') {
        filterSql += ` AND ((${IST_TODAY_SQL} - o.order_date::date) > 60 OR o.order_date IS NULL)`;
      }
    }

    if (search) {
      filterSql += ` AND (o.order_id ILIKE $${vals.push(`%${search}%`)} OR o.order_item_id ILIKE $${vals.push(`%${search}%`)} OR o.sku ILIKE $${vals.push(`%${search}%`)})`;
    }

    const dataVals = [...vals, pageSize, offset];
    // The stored per-order rows answer unless the list is searched: search uses the trigram indexes of orders.
    const listed = (sql, values) => (client, fresh) => client.query(sql(fresh[ORDER_FACTS] ? STORED_ORDERS : LIVE_ORDERS), values);

    // One snapshot: the page of rows and the total above it count the same orders.
    const [data, cnt] = await readTogether(pool, search ? [] : [ORDER_FACTS], [
      // OFFSET 0 keeps the sort and LIMIT outside: with them inside, the planner expected to stop early and looped the
      // whole returns view once per order.
      listed(source => `
        SELECT * FROM (SELECT
          o.order_item_id, o.order_id,
          TO_CHAR(o.order_date, 'YYYY-MM-DD') AS order_date,
          COALESCE(${IST_TODAY_SQL} - o.order_date::date, 999) AS days_outstanding,
          CASE
            WHEN ${IST_TODAY_SQL} - o.order_date::date <= 15 THEN '0-15 days'
            WHEN ${IST_TODAY_SQL} - o.order_date::date <= 30 THEN '16-30 days'
            WHEN ${IST_TODAY_SQL} - o.order_date::date <= 60 THEN '31-60 days'
            ELSE '60+ days'
          END AS aging_bucket,
          o.sku, o.category, o.fulfilment_type,
          o.orders_status, o.final_invoice_amount,
          o.qty, o.weight_slab, o.shipping_zone, o.marketplace, o.seller_account,
          rt.return_status,
          COALESCE(rt.return_type, o.return_type) AS ret_type,
          rt.return_reason
        ${source.from('rt')}
        WHERE ${source.unsettled} ${filterSql}
        OFFSET 0) unpaid
        ORDER BY order_date DESC NULLS LAST, order_item_id
        LIMIT $${vals.length + 1} OFFSET $${vals.length + 2}
      `, dataVals),
      listed(source => `
        SELECT
          COUNT(*) AS total,
          ROUND(COALESCE(SUM(o.final_invoice_amount), 0), 2) AS total_amount
        ${source.from('rt')}
        WHERE ${source.unsettled} ${filterSql}
      `, vals),
    ]);

    res.json({
      data: data.rows,
      total: Number(cnt.rows[0].total || 0),
      total_amount: Number(cnt.rows[0].total_amount || 0),
      page,
      pageSize,
      type,
    });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ── GET /api/reconcile/outstanding/invoices ────────────────────────────────────
router.get('/outstanding/invoices', async (req, res) => {
  if (badDateRange(req.query)) return res.status(400).json({ error: DATE_ERROR });
  const { page, pageSize, offset } = pagination(req.query, { defaultPageSize: 50, maxPageSize: 200 });
  if (!(await isDbConfigured())) return res.json({ configured: false, data: [], total: 0, total_pending: 0, total_net_payable: 0, total_received: 0, page, pageSize });
  try {
    const pool = getPool();
    const { mkt, sellerAcc } = marketplaceScope(req.query);
    const search = (req.query.search || '').trim();

    let filterSql = '';
    const vals = [];
    if (mkt) filterSql += ` AND marketplace = ANY($${vals.push(channelMarketplaces(mkt))})`;
    if (sellerAcc && sellerAcc !== 'all') filterSql += ` AND COALESCE(seller_account, 'default') = ANY($${vals.push(storedAccounts(sellerAcc))})`;
    if (req.query.startDate) filterSql += ` AND invoice_date >= $${vals.push(req.query.startDate)}`;
    if (req.query.endDate) filterSql += ` AND invoice_date <= $${vals.push(req.query.endDate)}`;
    if (search) {
      filterSql += ` AND (invoice_number ILIKE $${vals.push(`%${search}%`)} OR sku ILIKE $${vals.push(`%${search}%`)} OR order_release_id ILIKE $${vals.push(`%${search}%`)})`;
    }

    const dataVals = [...vals, pageSize, offset];

    const [data, cnt] = await Promise.all([
      pool.query(`
        SELECT
          id, marketplace, seller_account, invoice_number, invoice_date, dispatch_date,
          sku, product_title, quantity, invoice_amount, net_payable, amount_received,
          ROUND(net_payable - amount_received, 2) AS pending_balance,
          payment_date, payment_reference, status, notes,
          COALESCE(${IST_TODAY_SQL} - invoice_date::date, 999) AS days_outstanding
        FROM mp_invoices
        WHERE net_payable > amount_received ${filterSql}
        ORDER BY invoice_date DESC NULLS LAST, id
        LIMIT $${vals.length + 1} OFFSET $${vals.length + 2}
      `, dataVals),
      pool.query(`
        SELECT
          COUNT(*) AS total,
          ROUND(COALESCE(SUM(net_payable - amount_received), 0), 2) AS total_pending,
          ROUND(COALESCE(SUM(net_payable), 0), 2) AS total_net_payable,
          ROUND(COALESCE(SUM(amount_received), 0), 2) AS total_received
        FROM mp_invoices
        WHERE net_payable > amount_received ${filterSql}
      `, vals),
    ]);

    res.json({
      data: data.rows,
      total: Number(cnt.rows[0].total || 0),
      total_pending: Number(cnt.rows[0].total_pending || 0),
      total_net_payable: Number(cnt.rows[0].total_net_payable || 0),
      total_received: Number(cnt.rows[0].total_received || 0),
      page,
      pageSize,
    });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ── GET /api/reconcile/by-order ───────────────────────────────────────────────
// Search by order_id → returns all item_ids under that order with settlement status
router.get('/by-order', async (req, res) => {
  if (!(await isDbConfigured())) return res.json({ configured: false, data: [] });
  const orderId = (req.query.orderId || '').trim();
  if (!orderId) return res.json({ data: [] });
  try {
    const pool = getPool();
    // A Meesho suborder number is unique only inside its seller account: 'default' unless one (or 'all') is asked for.
    const meeshoAccount = meeshoAccountFrom(String(req.query.seller_account || req.query.sellerAccount || '').trim());
    const { rows } = await pool.query(`
      SELECT
        o.order_id,
        o.marketplace,
        o.seller_account,
        o.order_item_id,
        o.order_date,
        o.sku,
        o.category,
        o.fulfilment_type,
        o.orders_status,
        o.final_invoice_amount,
        o.qty,
        -- Settlement columns (may be NULL if not yet settled)
        fko.neft_id,
        fko.payment_date,
        fko.sale_amount,
        fko.bank_settlement,
        fko.commission,
        fko.fixed_fee,
        fko.collection_fee,
        fko.pick_pack_fee,
        fko.shipping_fee,
        fko.reverse_shipping,
        fko.tcs,
        fko.tds,
        fko.gst_on_mp_fees,
        fko.return_type     AS settlement_return_type,
        fko.item_return_status,
        -- Return info
        rt.return_status,
        rt.return_reason,
        CASE WHEN fko.order_item_id IS NOT NULL THEN true ELSE false END AS is_settled
      FROM orders o
      -- LATERAL + OFFSET 0 pushes this item's id into every branch of both views; a plain join read the whole ledger.
      -- The order_id test lets the Amazon branch use its index instead of aggregating every Amazon line.
      LEFT JOIN LATERAL (
        SELECT * FROM unified_settlements u
        WHERE ${sameOrderSql('u')} AND (u.marketplace IS DISTINCT FROM 'amazon' OR u.order_id = $1)
        OFFSET 0
      ) fko ON TRUE
      LEFT JOIN LATERAL (
        SELECT * FROM order_returns r WHERE ${sameOrderSql('r')} OFFSET 0
      ) rt ON TRUE
      WHERE o.order_id = $1
        AND (o.marketplace IS DISTINCT FROM 'meesho' OR $2::text = 'all' OR o.seller_account = $2::text)
      ORDER BY o.order_item_id, fko.payment_date
    `, [orderId, meeshoAccount]);

    // A Meesho suborder paid in several transactions comes back as several rows: its invoice and its item count once.
    const seenMeesho = new Set();
    const orderLines = rows.filter(r => r.marketplace !== 'meesho' || (!seenMeesho.has(`${r.seller_account}|${r.order_item_id}`) && seenMeesho.add(`${r.seller_account}|${r.order_item_id}`)));
    const totalInvoice   = orderLines.reduce((s, r) => s + (+r.final_invoice_amount || 0), 0);
    const totalSettled   = rows.filter(r => r.is_settled).reduce((s, r) => s + (+r.bank_settlement || 0), 0);
    const settledItems   = [...new Set(rows.filter(r => r.is_settled).map(r => r.order_item_id))];
    const unsettledItems = [...new Set(rows.filter(r => !r.is_settled).map(r => r.order_item_id))];

    res.json({
      orderId,
      totalItems:    orderLines.length,
      settledCount:  settledItems.length,
      unsettledCount: unsettledItems.length,
      totalInvoice:  +totalInvoice.toFixed(2),
      totalSettled:  +totalSettled.toFixed(2),
      items: rows,
    });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ── GET /api/reconcile/non-order ──────────────────────────────────────────────
router.get('/non-order', async (req, res) => {
  if (!(await isDbConfigured())) return res.json({ configured: false });
  try {
    const pool = getPool();
    // marketplace=myntra_vb / myntra_ej names the account too (an explicit
    // seller_account still wins); a bare "myntra" stays account-wide.
    const { sellerAcc } = marketplaceScope(req.query);
    const myntraParams = [];
    let myntraAccFilter = '';
    if (sellerAcc) {
      myntraParams.push(sellerAcc);
      myntraAccFilter = `AND seller_account = $${myntraParams.length}`;
    }

    // The Meesho and Myntra panels ask for their own marketplace and read only
    // its list, but every call ran all seven queries, including full scans of
    // amazon_settlement_lines. With a marketplace given, only its list is
    // queried (the others come back empty); without one, all are returned.
    const requestedMp = String(req.query.marketplace || '').trim().toLowerCase();
    const onlyLists = requestedMp === 'meesho'
      ? ['meeshoClaims']
      : (requestedMp === 'myntra' || requestedMp.startsWith('myntra_')) ? ['myntraNod'] : null;
    const nonOrderQuery = (name, sql, params) => (!onlyLists || onlyLists.includes(name)
      ? pool.query(sql, params)
      : Promise.resolve({ rows: [] }));

    const [spf, storage, ads, gads, amazon, myntraNod, meeshoClaims] = await Promise.all([
      nonOrderQuery('spf', `
        SELECT neft_id, payment_date, claim_id, settlement_value, protection_reason, seller_sku, fsn FROM fk_spf_claims 
        UNION ALL 
        SELECT settlement_id AS neft_id, posted_date AS payment_date, order_id AS claim_id, amount AS settlement_value, amount_description AS protection_reason, sku AS seller_sku, order_item_code AS fsn FROM amazon_settlement_lines WHERE (amount_type = 'FBA Inventory Reimbursement' OR amount_description IN ('SAFE-T Reimbursement', 'Reimbursement for Lost packages')) AND (order_id !~ '^\\d{3}-\\d{7}-\\d{7}$' OR order_id IS NULL) 
        ORDER BY payment_date DESC
      `),
      nonOrderQuery('storage', `
        SELECT neft_id, payment_date, service_name, settlement_value, fsn, storage_fee, removal_fee, warehouse_state FROM fk_storage_recall 
        UNION ALL 
        SELECT settlement_id AS neft_id, posted_date AS payment_date, amount_type AS service_name, amount AS settlement_value, order_item_code AS fsn, CASE WHEN amount_type ILIKE '%Storage%' THEN amount ELSE 0 END AS storage_fee, CASE WHEN amount_type ILIKE '%Removal%' THEN amount ELSE 0 END AS removal_fee, NULL AS warehouse_state FROM amazon_settlement_lines WHERE (amount_type ILIKE '%Removal%' OR amount_type ILIKE '%Storage%') AND (order_id !~ '^\\d{3}-\\d{7}-\\d{7}$' OR order_id IS NULL) 
        ORDER BY payment_date DESC
      `),
      nonOrderQuery('ads', `
        SELECT neft_id, payment_date, transaction_type, settlement_value, campaign_id, gst_on_ads FROM fk_ads 
        UNION ALL 
        SELECT settlement_id AS neft_id, posted_date AS payment_date, amount_description AS transaction_type, amount AS settlement_value, order_id AS campaign_id, 0 AS gst_on_ads FROM amazon_settlement_lines WHERE amount_type = 'Cost of Advertising' 
        ORDER BY payment_date DESC
      `),
      nonOrderQuery('googleAds', `SELECT neft_id, payment_date, service_name, settlement_value, total_amount, gst_on_service FROM fk_google_ads ORDER BY payment_date DESC`),
      nonOrderQuery('amazonNonOrder', `
        SELECT settlement_id AS neft_id, posted_date AS payment_date, transaction_type, amount_type, amount_description AS service_name, amount AS settlement_value, order_id AS reference_id FROM amazon_settlement_lines 
        WHERE (order_id !~ '^\\d{3}-\\d{7}-\\d{7}$' OR order_id IS NULL) 
          AND NOT (amount_type = 'FBA Inventory Reimbursement' OR amount_description IN ('SAFE-T Reimbursement', 'Reimbursement for Lost packages')) 
          AND NOT (amount_type ILIKE '%Removal%' OR amount_type ILIKE '%Storage%') 
          AND NOT (amount_type = 'Cost of Advertising') 
        ORDER BY posted_date DESC
      `),
      nonOrderQuery('myntraNod', `
        SELECT
          payment_reference AS neft_id,
          payment_date,
          order_release_id,
          order_line_id,
          invoice_number,
          seller_account,
          amount_received AS settlement_value,
          COALESCE(notes, 'Non-Order Deduction') AS description
        FROM mp_invoices
        WHERE marketplace = 'myntra' ${myntraAccFilter}
          AND (order_type = 'nod' OR notes ILIKE '%nod%' OR invoice_number ILIKE '%nod%')
        ORDER BY payment_date DESC
      `, myntraParams),

      // Claims (AM) of every posting, plus the account-level lines that sit outside any order settlement: ads, referral
      // payments and platform compensation / recovery. Signed as exported (a cost or a recovery is negative). `type` and
      // `account` are new; the legacy columns keep their names.
      nonOrderQuery('meeshoClaims', `
        SELECT neft_id, payment_date, order_item_id, sku, settlement_value, description, transaction_id, type, account
        FROM (
          SELECT p.transaction_id AS neft_id, p.payment_date, p.suborder_no AS order_item_id, p.supplier_sku AS sku,
                 p.claims AS settlement_value, COALESCE(NULLIF(p.claims_reason, ''), 'Claims') AS description,
                 p.transaction_id, 'claim'::text AS type, p.seller_account AS account
          FROM meesho_payment_postings p
          WHERE COALESCE(p.claims, 0) <> 0 AND ($1::text IS NULL OR p.seller_account = $1::text)
          UNION ALL
          SELECT n.reference, n.line_date, NULL, NULL, n.amount, n.description, n.reference, n.kind, n.seller_account
          FROM (${meeshoNonOrderLinesSql()}) n
          WHERE $1::text IS NULL OR n.seller_account = $1::text
          UNION ALL
          SELECT l.settlement_id, l.payment_date, l.order_item_id, l.sku, l.claims,
                 COALESCE(l.transaction_type, 'Claims/Compensation'), l.settlement_id, 'claim', 'default'
          FROM meesho_settlement_items l
          WHERE COALESCE(l.claims, 0) <> 0 AND ($1::text IS NULL OR $1::text = 'default') AND ${meeshoLegacyUnsupersededSql('l')}
        ) x
        ORDER BY payment_date DESC NULLS LAST
      `, [sellerAcc]),
    ]);

    const enrichedMyntraNod = myntraNod.rows.map(row => {
      const c = classifyMyntraNod(row.invoice_number, row.description, row.settlement_value);
      return {
        ...row,
        category: c.category,
        category_label: c.categoryLabel,
        is_credit: c.isCredit,
      };
    });
    const myntraNodSummary = summarizeMyntraNod(enrichedMyntraNod);

    res.json({
      spf: spf.rows,
      storage: storage.rows,
      ads: ads.rows,
      googleAds: gads.rows,
      amazonNonOrder: amazon.rows,
      myntraNod: enrichedMyntraNod,
      myntraNodSummary,
      meeshoClaims: meeshoClaims.rows,
    });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

export default router;
