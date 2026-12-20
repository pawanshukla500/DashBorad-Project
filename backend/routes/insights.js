import express from 'express';
import { getPool, isDbConfigured } from '../db/index.js';
import { SETT_CTE } from '../services/settlementSql.js';
import { ORDER_SETTLEMENT_TOTALS_TABLE } from '../services/orderSettlementTotals.js';
import { MASTER_CATEGORY_JOINS, MASTER_CATEGORY_SQL } from '../services/categorySql.js';
import { reportCacheMiddleware } from '../services/reportCache.js';
import {
  meeshoAccountFrom, meeshoAccountJoinSql, meeshoLegacyUnsupersededSql, meeshoNonOrderLinesSql, meeshoPaidSql,
} from '../services/meeshoConsumerSql.js';

// Category breakdowns group by the master category (services/categorySql.js),
// never the raw marketplace taxonomy in orders.category: "Women Kurtas",
// "Kurta Sets" and "Apparel" must not fragment one product line, and orders
// without a category are counted as 'Uncategorized' instead of dropped.
const CATEGORY = MASTER_CATEGORY_SQL;

const router = express.Router();

// Every insights endpoint is a read-only, full-history aggregate that depends
// only on its query string, so all GETs share the report cache and gate.
router.use(reportCacheMiddleware(() => true));

function buildWhere(q, alias = 'o') {
  const conds = [];
  const values = [];
  if (q.startDate) { conds.push(`${alias}.order_date >= $${values.push(q.startDate)}`); }
  if (q.endDate)   { conds.push(`${alias}.order_date <= $${values.push(q.endDate)}`); }
  if (q.marketplace && q.marketplace !== 'all') {
    const mp = String(q.marketplace).trim().toLowerCase();
    if (mp === 'myntra_vb') {
      conds.push(`${alias}.marketplace = 'myntra' AND COALESCE(${alias}.seller_account, 'myntra_vb') = 'myntra_vb'`);
    } else if (mp === 'myntra_ej') {
      conds.push(`${alias}.marketplace = 'myntra' AND ${alias}.seller_account = 'myntra_ej'`);
    } else {
      conds.push(`${alias}.marketplace = $${values.push(mp)}`);
    }
  }
  return { where: conds.length ? 'AND ' + conds.join(' AND ') : '', values };
}

// GET /api/insights/marketplace-summary
router.get('/marketplace-summary', async (req, res) => {
  try {
    if (!(await isDbConfigured())) return res.status(503).json({ error: 'DB not configured' });
    const pool = getPool();
    const conds = []; const values = [];
    if (req.query.startDate) { conds.push(`o.order_date >= $${values.push(req.query.startDate)}`); }
    if (req.query.endDate)   { conds.push(`o.order_date <= $${values.push(req.query.endDate)}`); }
    const where = conds.length ? 'AND ' + conds.join(' AND ') : '';

    const { rows } = await pool.query(`
      ${SETT_CTE}
      SELECT
        CASE
          WHEN o.marketplace = 'myntra' THEN COALESCE(o.seller_account, 'myntra_vb')
          ELSE COALESCE(o.marketplace, 'Unknown')
        END                                                                       AS marketplace,
        COUNT(o.order_item_id)                                                    AS orders,
        COALESCE(SUM(o.final_invoice_amount), 0)                                  AS revenue,
        COALESCE(SUM(COALESCE(s.net_bank,0)), 0)                                  AS settlement,
        COUNT(r.order_item_id)                                                    AS returns,
        ROUND(COUNT(r.order_item_id)::numeric / NULLIF(COUNT(o.order_item_id),0)*100,1) AS return_rate,
        COALESCE(SUM(COALESCE(s.commission,0)), 0)                                AS commission,
        COALESCE(SUM(COALESCE(s.fixed_fee,0)), 0)                                 AS fixed_fee,
        COALESCE(SUM(COALESCE(s.pick_pack_fee,0)), 0)                             AS pick_pack_fee,
        COALESCE(SUM(COALESCE(s.shipping_fee,0)), 0)                              AS shipping_fee,
        COALESCE(SUM(
          COALESCE(s.commission,0) + COALESCE(s.fixed_fee,0) +
          COALESCE(s.collection_fee,0) + COALESCE(s.pick_pack_fee,0) +
          COALESCE(s.shipping_fee,0)
        ), 0)                                                                     AS total_fees
      FROM orders o
      LEFT JOIN order_returns r ON r.order_item_id = o.order_item_id ${meeshoAccountJoinSql('r')}
      LEFT JOIN sett s ON s.order_item_id = o.order_item_id
      WHERE 1=1 ${where}
      GROUP BY CASE
        WHEN o.marketplace = 'myntra' THEN COALESCE(o.seller_account, 'myntra_vb')
        ELSE COALESCE(o.marketplace, 'Unknown')
      END
      ORDER BY revenue DESC
    `, values);
    res.json({ marketplaces: rows });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// GET /api/insights/return-heatmap
router.get('/return-heatmap', async (req, res) => {
  try {
    if (!(await isDbConfigured())) return res.status(503).json({ error: 'DB not configured' });
    const pool = getPool();
    const { where, values } = buildWhere(req.query);

    const [matrixRes, catRes, stateRes, reasonRes] = await Promise.all([
      pool.query(`
        SELECT
          ${CATEGORY} AS category, o.delivery_state AS state, o.marketplace,
          COUNT(o.order_item_id)  AS orders,
          COUNT(r.order_item_id)  AS returns,
          ROUND(COUNT(r.order_item_id)::numeric / NULLIF(COUNT(o.order_item_id),0)*100,1) AS return_rate,
          COALESCE(SUM(CASE WHEN r.order_item_id IS NOT NULL THEN o.final_invoice_amount ELSE 0 END),0) AS return_value
        FROM orders o
        ${MASTER_CATEGORY_JOINS}
        LEFT JOIN order_returns r ON r.order_item_id = o.order_item_id ${meeshoAccountJoinSql('r')}
        WHERE 1=1 ${where}
          AND o.delivery_state IS NOT NULL AND o.delivery_state <> '' AND o.delivery_state <> '-'
        GROUP BY 1, o.delivery_state, o.marketplace
        ORDER BY return_rate DESC NULLS LAST
      `, values),
      pool.query(`
        SELECT
          ${CATEGORY} AS category, o.marketplace,
          COUNT(o.order_item_id)  AS orders,
          COUNT(r.order_item_id)  AS returns,
          ROUND(COUNT(r.order_item_id)::numeric / NULLIF(COUNT(o.order_item_id),0)*100,1) AS return_rate,
          COALESCE(SUM(o.final_invoice_amount),0) AS revenue,
          COALESCE(SUM(CASE WHEN r.order_item_id IS NOT NULL THEN o.final_invoice_amount ELSE 0 END),0) AS return_value
        FROM orders o
        ${MASTER_CATEGORY_JOINS}
        LEFT JOIN order_returns r ON r.order_item_id = o.order_item_id ${meeshoAccountJoinSql('r')}
        WHERE 1=1 ${where}
        GROUP BY 1, o.marketplace
        ORDER BY returns DESC NULLS LAST
      `, values),
      pool.query(`
        SELECT
          o.delivery_state AS state, o.marketplace,
          COUNT(o.order_item_id)  AS orders,
          COUNT(r.order_item_id)  AS returns,
          ROUND(COUNT(r.order_item_id)::numeric / NULLIF(COUNT(o.order_item_id),0)*100,1) AS return_rate
        FROM orders o
        LEFT JOIN order_returns r ON r.order_item_id = o.order_item_id ${meeshoAccountJoinSql('r')}
        WHERE 1=1 ${where}
          AND o.delivery_state IS NOT NULL AND o.delivery_state <> '' AND o.delivery_state <> '-'
        GROUP BY o.delivery_state, o.marketplace
        ORDER BY returns DESC NULLS LAST
        LIMIT 25
      `, values),
      pool.query(`
        SELECT
          r.return_reason, ${CATEGORY} AS category, o.marketplace,
          COUNT(*) AS count
        FROM order_returns r
        JOIN orders o ON o.order_item_id = r.order_item_id ${meeshoAccountJoinSql('o', 'r')}
        ${MASTER_CATEGORY_JOINS}
        WHERE r.return_reason IS NOT NULL AND r.return_reason <> '' ${where}
        GROUP BY r.return_reason, 2, o.marketplace
        ORDER BY count DESC
        LIMIT 60
      `, values),
    ]);

    res.json({
      matrix: matrixRes.rows,
      byCategory: catRes.rows,
      byState: stateRes.rows,
      byReason: reasonRes.rows,
    });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// GET /api/insights/rto-risk
router.get('/rto-risk', async (req, res) => {
  try {
    if (!(await isDbConfigured())) return res.status(503).json({ error: 'DB not configured' });
    const pool = getPool();
    const { where, values } = buildWhere(req.query);

    const [skuRes, stateCatRes] = await Promise.all([
      pool.query(`
        SELECT
          o.sku, ${CATEGORY} AS category, o.marketplace,
          COUNT(o.order_item_id)  AS orders,
          COUNT(r.order_item_id)  AS returns,
          ROUND(COUNT(r.order_item_id)::numeric / NULLIF(COUNT(o.order_item_id),0)*100,1) AS return_rate,
          COALESCE(SUM(o.final_invoice_amount),0) AS revenue,
          COALESCE(SUM(CASE WHEN r.order_item_id IS NOT NULL THEN o.final_invoice_amount ELSE 0 END),0) AS return_value
        FROM orders o
        ${MASTER_CATEGORY_JOINS}
        LEFT JOIN order_returns r ON r.order_item_id = o.order_item_id ${meeshoAccountJoinSql('r')}
        WHERE 1=1 ${where}
          AND o.sku IS NOT NULL AND o.sku <> ''
        GROUP BY o.sku, 2, o.marketplace
        HAVING COUNT(o.order_item_id) >= 3
        ORDER BY return_rate DESC NULLS LAST
        LIMIT 50
      `, values),
      pool.query(`
        SELECT
          o.delivery_state AS state, ${CATEGORY} AS category, o.marketplace,
          COUNT(o.order_item_id)  AS orders,
          COUNT(r.order_item_id)  AS returns,
          ROUND(COUNT(r.order_item_id)::numeric / NULLIF(COUNT(o.order_item_id),0)*100,1) AS return_rate
        FROM orders o
        ${MASTER_CATEGORY_JOINS}
        LEFT JOIN order_returns r ON r.order_item_id = o.order_item_id ${meeshoAccountJoinSql('r')}
        WHERE 1=1 ${where}
          AND o.delivery_state IS NOT NULL AND o.delivery_state <> '' AND o.delivery_state <> '-'
        GROUP BY o.delivery_state, 2, o.marketplace
        HAVING COUNT(o.order_item_id) >= 5
        ORDER BY return_rate DESC NULLS LAST
        LIMIT 80
      `, values),
    ]);

    res.json({ bySku: skuRes.rows, byStateCategory: stateCatRes.rows });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// GET /api/insights/fulfilment-pl
router.get('/fulfilment-pl', async (req, res) => {
  try {
    if (!(await isDbConfigured())) return res.status(503).json({ error: 'DB not configured' });
    const pool = getPool();
    const { where, values } = buildWhere(req.query);

    const FT_CASE = `
      CASE
        WHEN UPPER(o.fulfilment_type) IN ('FBF','FLIPKART_FULFILLED','FLIPKART FULFILLED') THEN 'FBF'
        WHEN UPPER(o.fulfilment_type) = 'FBA' THEN 'FBA'
        WHEN UPPER(o.fulfilment_type) IN ('FLEX','SELLER_FLEX','SELLER FLEX') THEN 'Flex'
        WHEN UPPER(o.fulfilment_type) IN ('EASY_SHIP','EASY SHIP','EASYSHIP') THEN 'Easy Ship'
        WHEN UPPER(o.fulfilment_type) IN ('NON_FBF','SELLER_SHIPPED','SELF_SHIP') THEN 'Self-Ship'
        ELSE COALESCE(NULLIF(o.fulfilment_type,''), 'Unknown')
      END`;

    const [ftRes, catRes] = await Promise.all([
      pool.query(`
        ${SETT_CTE}
        SELECT
          ${FT_CASE} AS ft, o.marketplace,
          COUNT(o.order_item_id)                                                  AS orders,
          COALESCE(SUM(o.final_invoice_amount),0)                                 AS revenue,
          COALESCE(SUM(COALESCE(s.commission,0)),0)                               AS commission,
          COALESCE(SUM(COALESCE(s.fixed_fee,0)),0)                                AS fixed_fee,
          COALESCE(SUM(COALESCE(s.collection_fee,0)),0)                           AS collection_fee,
          COALESCE(SUM(COALESCE(s.pick_pack_fee,0)),0)                            AS pick_pack_fee,
          COALESCE(SUM(COALESCE(s.shipping_fee,0)),0)                             AS shipping_fee,
          COALESCE(SUM(
            COALESCE(s.commission,0) + COALESCE(s.fixed_fee,0) +
            COALESCE(s.collection_fee,0) + COALESCE(s.pick_pack_fee,0) +
            COALESCE(s.shipping_fee,0)
          ),0)                                                                    AS total_fees,
          COALESCE(SUM(COALESCE(s.net_bank,0)),0)                                 AS settlement,
          COUNT(r.order_item_id)                                                  AS returns,
          ROUND(COUNT(r.order_item_id)::numeric / NULLIF(COUNT(o.order_item_id),0)*100,1) AS return_rate
        FROM orders o
        LEFT JOIN order_returns r ON r.order_item_id = o.order_item_id ${meeshoAccountJoinSql('r')}
        LEFT JOIN sett s ON s.order_item_id = o.order_item_id
        WHERE 1=1 ${where}
        GROUP BY ft, o.marketplace
        ORDER BY revenue DESC
      `, values),
      pool.query(`
        SELECT
          ${CATEGORY} AS category, ${FT_CASE} AS ft, o.marketplace,
          COUNT(o.order_item_id)            AS orders,
          COALESCE(SUM(o.final_invoice_amount),0) AS revenue,
          COALESCE(SUM(o.settlement_amount),0)    AS settlement,
          COUNT(r.order_item_id)            AS returns
        FROM orders o
        ${MASTER_CATEGORY_JOINS}
        LEFT JOIN order_returns r ON r.order_item_id = o.order_item_id ${meeshoAccountJoinSql('r')}
        WHERE 1=1 ${where}
        GROUP BY 1, ft, o.marketplace
        ORDER BY revenue DESC
      `, values),
    ]);

    res.json({ byFulfilment: ftRes.rows, byCategoryFt: catRes.rows });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// Meesho money-in lines of a posting, one row per non-zero field: claims (AM, positive), compensation (AL, positive) and recovery
// (AN, negative), plus the legacy claims no native posting has superseded. $1 is the seller account (null = every account).
const MEESHO_SPF_LINES = `(
      SELECT p.seller_account, p.id::text || ':' || x.kind AS id, p.suborder_no AS order_item_id, p.payment_date, p.supplier_sku AS sku,
             x.val, COALESCE(NULLIF(x.reason, ''), x.label) AS reason
      FROM meesho_payment_postings p
      CROSS JOIN LATERAL (VALUES
        ('claim', p.claims, p.claims_reason, 'Meesho claim'),
        ('compensation', p.compensation, p.compensation_reason, 'Meesho compensation'),
        ('recovery', p.recovery, p.recovery_reason, 'Meesho recovery')
      ) AS x(kind, val, reason, label)
      WHERE x.val IS NOT NULL AND x.val <> 0 AND ($1::text IS NULL OR p.seller_account = $1::text)
      UNION ALL
      SELECT 'default', l.id::text, l.order_item_id, l.payment_date, l.sku, l.claims, 'Settlement Claim'
      FROM meesho_settlement_items l
      WHERE l.claims > 0 AND l.order_item_id IS NOT NULL AND l.order_item_id <> ''
        AND ($1::text IS NULL OR $1::text = 'default') AND ${meeshoLegacyUnsupersededSql('l')}
    ) m`;

/** @param {string} rawMp @param {string|null} meeshoAccount seller account for the Meesho lines (null = all); bound as $1 only when Meesho is included */
export function buildSpfQueries(rawMp, meeshoAccount = null) {
  const targetMp = rawMp && rawMp !== 'all' ? String(rawMp).trim().toLowerCase() : null;

  const includeFk = !targetMp || targetMp === 'flipkart';
  const includeAmz = !targetMp || targetMp === 'amazon';
  const includeMynVb = !targetMp || targetMp === 'myntra' || targetMp === 'myntra_vb';
  const includeMynEj = !targetMp || targetMp === 'myntra' || targetMp === 'myntra_ej';
  const includeMeesho = !targetMp || targetMp === 'meesho';

  const cteClaimsParts = [];
  const cteReasonsParts = [];
  const cteOrderSummaryParts = [];
  const cteOrderDetailParts = [];

  if (includeFk) {
    cteClaimsParts.push(`
      SELECT 'flipkart' AS marketplace, claim_id::text AS id, ABS(settlement_value) AS val, payment_date::text AS last_date
      FROM fk_spf_claims
    `);
    cteReasonsParts.push(`
      SELECT 'flipkart' AS marketplace, protection_reason, ABS(settlement_value) AS val
      FROM fk_spf_claims
    `);
    cteOrderSummaryParts.push(`
      SELECT 'flipkart' AS marketplace, order_item_id, protection_fund AS val, payment_date
      FROM unified_settlements
      WHERE protection_fund > 0 AND marketplace = 'flipkart'
    `);
    cteOrderDetailParts.push(`
      SELECT
        s.order_item_id, s.order_id,
        TO_CHAR(s.payment_date,'YYYY-MM-DD') AS payment_date,
        s.protection_fund AS spf_amount,
        'flipkart' AS marketplace,
        o.sku, o.category, o.delivery_state,
        COALESCE(o.final_invoice_amount, 0) AS final_invoice_amount,
        COALESCE(c.protection_reason, 'Order Protection Fund') AS claim_reason
      FROM unified_settlements s
      LEFT JOIN orders o ON o.order_item_id = s.order_item_id
      LEFT JOIN fk_spf_claims c ON c.order_item_id = s.order_item_id
      WHERE s.protection_fund > 0 AND s.marketplace = 'flipkart'
    `);
  }

  if (includeAmz) {
    cteClaimsParts.push(`
      SELECT 'amazon' AS marketplace, id::text AS id, amount AS val, posted_date::text AS last_date
      FROM amazon_settlement_lines
      WHERE (transaction_type IN ('SAFE-T Reimbursement', 'TDS Reimbursement') OR amount_type ILIKE '%reimburse%' OR amount_description ILIKE '%reimburse%') AND amount > 0
    `);
    cteReasonsParts.push(`
      SELECT 'amazon' AS marketplace, amount_description AS protection_reason, amount AS val
      FROM amazon_settlement_lines
      WHERE (transaction_type IN ('SAFE-T Reimbursement', 'TDS Reimbursement') OR amount_type ILIKE '%reimburse%' OR amount_description ILIKE '%reimburse%') AND amount > 0
    `);
    cteOrderSummaryParts.push(`
      SELECT 'amazon' AS marketplace, order_id AS order_item_id, amount AS val, posted_date AS payment_date
      FROM amazon_settlement_lines
      WHERE (transaction_type IN ('SAFE-T Reimbursement', 'TDS Reimbursement') OR amount_type ILIKE '%reimburse%' OR amount_description ILIKE '%reimburse%')
        AND order_id IS NOT NULL AND order_id != '' AND amount > 0
    `);
    cteOrderDetailParts.push(`
      SELECT
        COALESCE(l.order_item_code, l.composite_key, l.order_id) AS order_item_id,
        l.order_id,
        TO_CHAR(l.posted_date,'YYYY-MM-DD') AS payment_date,
        l.amount AS spf_amount,
        'amazon' AS marketplace,
        l.sku, o.category, o.delivery_state,
        COALESCE(o.final_invoice_amount, 0) AS final_invoice_amount,
        l.amount_description AS claim_reason
      FROM amazon_settlement_lines l
      LEFT JOIN orders o ON o.order_id = l.order_id
      WHERE (l.transaction_type IN ('SAFE-T Reimbursement', 'TDS Reimbursement') OR l.amount_type ILIKE '%reimburse%' OR l.amount_description ILIKE '%reimburse%')
        AND l.order_id IS NOT NULL AND l.order_id != '' AND l.amount > 0
    `);
  }

  if (includeMynVb) {
    cteClaimsParts.push(`
      SELECT 'myntra_vb' AS marketplace, id::text AS id, amount_received AS val, payment_date::text AS last_date
      FROM mp_invoices
      WHERE marketplace = 'myntra' AND COALESCE(seller_account, 'myntra_vb') = 'myntra_vb'
        AND (notes ILIKE '%spf%' OR invoice_number ILIKE '%spf%' OR notes ILIKE '%rbnr%') AND amount_received > 0
    `);
    cteReasonsParts.push(`
      SELECT 'myntra_vb' AS marketplace, notes AS protection_reason, amount_received AS val
      FROM mp_invoices
      WHERE marketplace = 'myntra' AND COALESCE(seller_account, 'myntra_vb') = 'myntra_vb'
        AND (notes ILIKE '%spf%' OR invoice_number ILIKE '%spf%' OR notes ILIKE '%rbnr%') AND amount_received > 0
    `);
    cteOrderSummaryParts.push(`
      SELECT 'myntra_vb' AS marketplace, invoice_number AS order_item_id, amount_received AS val, payment_date
      FROM mp_invoices
      WHERE marketplace = 'myntra' AND COALESCE(seller_account, 'myntra_vb') = 'myntra_vb'
        AND notes = 'ForwardAutoSPF' AND amount_received > 0
    `);
    cteOrderDetailParts.push(`
      SELECT
        inv.invoice_number AS order_item_id,
        inv.invoice_number AS order_id,
        TO_CHAR(inv.payment_date,'YYYY-MM-DD') AS payment_date,
        inv.amount_received AS spf_amount,
        'myntra_vb' AS marketplace,
        o.sku, o.category, o.delivery_state,
        COALESCE(inv.invoice_amount, o.final_invoice_amount, 0) AS final_invoice_amount,
        inv.notes AS claim_reason
      FROM mp_invoices inv
      LEFT JOIN orders o ON o.order_id = inv.invoice_number
      WHERE inv.marketplace = 'myntra' AND COALESCE(inv.seller_account, 'myntra_vb') = 'myntra_vb'
        AND (inv.notes ILIKE '%spf%' OR inv.invoice_number ILIKE '%spf%' OR inv.notes ILIKE '%rbnr%') AND inv.amount_received > 0
    `);
  }

  if (includeMynEj) {
    cteClaimsParts.push(`
      SELECT 'myntra_ej' AS marketplace, id::text AS id, amount_received AS val, payment_date::text AS last_date
      FROM mp_invoices
      WHERE marketplace = 'myntra' AND seller_account = 'myntra_ej'
        AND (notes ILIKE '%spf%' OR invoice_number ILIKE '%spf%' OR notes ILIKE '%rbnr%') AND amount_received > 0
    `);
    cteReasonsParts.push(`
      SELECT 'myntra_ej' AS marketplace, notes AS protection_reason, amount_received AS val
      FROM mp_invoices
      WHERE marketplace = 'myntra' AND seller_account = 'myntra_ej'
        AND (notes ILIKE '%spf%' OR invoice_number ILIKE '%spf%' OR notes ILIKE '%rbnr%') AND amount_received > 0
    `);
    cteOrderSummaryParts.push(`
      SELECT 'myntra_ej' AS marketplace, invoice_number AS order_item_id, amount_received AS val, payment_date
      FROM mp_invoices
      WHERE marketplace = 'myntra' AND seller_account = 'myntra_ej'
        AND notes = 'ForwardAutoSPF' AND amount_received > 0
    `);
    cteOrderDetailParts.push(`
      SELECT
        inv.invoice_number AS order_item_id,
        inv.invoice_number AS order_id,
        TO_CHAR(inv.payment_date,'YYYY-MM-DD') AS payment_date,
        inv.amount_received AS spf_amount,
        'myntra_ej' AS marketplace,
        o.sku, o.category, o.delivery_state,
        COALESCE(inv.invoice_amount, o.final_invoice_amount, 0) AS final_invoice_amount,
        inv.notes AS claim_reason
      FROM mp_invoices inv
      LEFT JOIN orders o ON o.order_id = inv.invoice_number
      WHERE inv.marketplace = 'myntra' AND inv.seller_account = 'myntra_ej'
        AND (inv.notes ILIKE '%spf%' OR inv.invoice_number ILIKE '%spf%' OR inv.notes ILIKE '%rbnr%') AND inv.amount_received > 0
    `);
  }

  if (includeMeesho) {
    cteClaimsParts.push(`
      SELECT 'meesho' AS marketplace, m.id, m.val, m.payment_date::text AS last_date
      FROM ${MEESHO_SPF_LINES}
    `);
    cteReasonsParts.push(`
      SELECT 'meesho' AS marketplace, m.reason AS protection_reason, m.val
      FROM ${MEESHO_SPF_LINES}
    `);
    cteOrderSummaryParts.push(`
      SELECT 'meesho' AS marketplace, m.order_item_id, m.val, m.payment_date
      FROM ${MEESHO_SPF_LINES}
      WHERE m.order_item_id IS NOT NULL AND m.order_item_id <> ''
    `);
    cteOrderDetailParts.push(`
      SELECT
        m.order_item_id, m.order_item_id AS order_id,
        TO_CHAR(m.payment_date,'YYYY-MM-DD') AS payment_date,
        m.val AS spf_amount,
        'meesho' AS marketplace,
        m.sku, o.category, o.delivery_state,
        COALESCE(o.final_invoice_amount, 0) AS final_invoice_amount,
        m.reason AS claim_reason
      FROM ${MEESHO_SPF_LINES}
      LEFT JOIN orders o ON o.marketplace = 'meesho' AND o.seller_account = m.seller_account AND o.order_item_id = m.order_item_id
    `);
  }

  const emptyClaim = `SELECT 'none' AS marketplace, '' AS id, 0::numeric AS val, '' AS last_date WHERE 1=0`;
  const emptyReason = `SELECT 'none' AS marketplace, '' AS protection_reason, 0::numeric AS val WHERE 1=0`;
  const emptyOrderSummary = `SELECT 'none' AS marketplace, '' AS order_item_id, 0::numeric AS val, CURRENT_DATE AS payment_date WHERE 1=0`;
  const emptyOrderDetail = `SELECT '' AS order_item_id, '' AS order_id, '' AS payment_date, 0::numeric AS spf_amount, 'none' AS marketplace, '' AS sku, '' AS category, '' AS delivery_state, 0::numeric AS final_invoice_amount, '' AS claim_reason WHERE 1=0`;

  const totalSql = `
    WITH all_claims AS (
      ${cteClaimsParts.length ? cteClaimsParts.join(' UNION ALL ') : emptyClaim}
    )
    SELECT marketplace, COUNT(id) AS total_claims, ROUND(SUM(val), 2) AS total_recovered, MAX(last_date) AS last_claim_date
    FROM all_claims GROUP BY marketplace
  `;

  const reasonsSql = `
    WITH all_reasons AS (
      ${cteReasonsParts.length ? cteReasonsParts.join(' UNION ALL ') : emptyReason}
    )
    SELECT protection_reason, marketplace, COUNT(*) AS count, ROUND(SUM(val), 2) AS value
    FROM all_reasons GROUP BY protection_reason, marketplace ORDER BY value DESC LIMIT 25
  `;

  const orderSummarySql = `
    WITH all_order_spf AS (
      ${cteOrderSummaryParts.length ? cteOrderSummaryParts.join(' UNION ALL ') : emptyOrderSummary}
    )
    SELECT marketplace, COUNT(DISTINCT order_item_id) AS total_orders, ROUND(SUM(val), 2) AS total_recovered, MAX(TO_CHAR(payment_date,'YYYY-MM-DD')) AS last_date
    FROM all_order_spf GROUP BY marketplace
  `;

  const orderDetailSql = `
    WITH all_order_details AS (
      ${cteOrderDetailParts.length ? cteOrderDetailParts.join(' UNION ALL ') : emptyOrderDetail}
    )
    SELECT * FROM all_order_details ORDER BY spf_amount DESC LIMIT 200
  `;

  return { totalSql, reasonsSql, orderSummarySql, orderDetailSql, params: includeMeesho ? [meeshoAccount] : [] };
}

// GET /api/insights/cash-flow
router.get('/cash-flow', async (req, res) => {
  try {
    if (!(await isDbConfigured())) return res.status(503).json({ error: 'DB not configured' });
    const pool = getPool();
    const rawMp = req.query.marketplace;
    const requestedAccount = String(req.query.seller_account || req.query.account || '').trim();
    // marketplace=meesho reads one seller account ('default' unless named, 'all' = every account); the other views read all of them.
    const meeshoAccount = String(rawMp || '').trim().toLowerCase() === 'meesho'
      ? (requestedAccount.toLowerCase() === 'all' ? null : meeshoAccountFrom(requestedAccount))
      : (requestedAccount && requestedAccount.toLowerCase() !== 'all' && /^[a-z0-9_-]{1,32}$/.test(requestedAccount.toLowerCase()) ? requestedAccount.toLowerCase() : null);
    let mpWhere = '';
    let mpWhereS = '';
    let omWhere = '';
    const mpVals = [];
    if (rawMp && rawMp !== 'all') {
      const mp = String(rawMp).trim().toLowerCase();
      // unified_settlements carries seller_account; without it both Myntra
      // accounts' cash flows included every Myntra payment.
      if (mp === 'myntra_vb') {
        mpWhere = "AND marketplace = 'myntra' AND COALESCE(seller_account, 'myntra_vb') = 'myntra_vb'";
        mpWhereS = "AND s.marketplace = 'myntra' AND COALESCE(o.seller_account, 'myntra_vb') = 'myntra_vb'";
        omWhere = "AND o.marketplace = 'myntra' AND COALESCE(o.seller_account, 'myntra_vb') = 'myntra_vb'";
      } else if (mp === 'myntra_ej') {
        mpWhere = "AND marketplace = 'myntra' AND seller_account = 'myntra_ej'";
        mpWhereS = "AND s.marketplace = 'myntra' AND o.seller_account = 'myntra_ej'";
        omWhere = "AND o.marketplace = 'myntra' AND o.seller_account = 'myntra_ej'";
      } else {
        mpVals.push(mp);
        mpWhere = `AND marketplace = $${mpVals.length}`;
        mpWhereS = `AND s.marketplace = $${mpVals.length}`;
        omWhere = `AND o.marketplace = $${mpVals.length}`;
        // A Meesho suborder number is unique only inside its seller account: 'default' unless one (or 'all') is asked for.
        if (mp === 'meesho' && meeshoAccount) {
          mpVals.push(meeshoAccount);
          mpWhere += ` AND seller_account = $${mpVals.length}`;
          mpWhereS += ` AND s.seller_account = $${mpVals.length}`;
          omWhere += ` AND o.seller_account = $${mpVals.length}`;
        }
      }
    }

    const { totalSql, reasonsSql, orderSummarySql, orderDetailSql, params: spfParams } = buildSpfQueries(rawMp, meeshoAccount);
    const includeMeeshoLines = !rawMp || String(rawMp).trim().toLowerCase() === 'all' || String(rawMp).trim().toLowerCase() === 'meesho';

    const [settRes, unsettledRes, spfTotalRes, spfReasonRes, neftRes, orderSpfSummaryRes, orderSpfDetailRes, meeshoLinesRes] = await Promise.all([
      pool.query(`
        SELECT
          TO_CHAR(payment_date,'YYYY-MM-DD') AS date,
          SUM(CASE WHEN bank_settlement > 0 THEN bank_settlement ELSE 0 END) AS inflow,
          SUM(CASE WHEN bank_settlement < 0 THEN ABS(bank_settlement) ELSE 0 END) AS outflow,
          SUM(bank_settlement) AS net,
          COUNT(DISTINCT neft_id) AS neft_count,
          marketplace
        FROM unified_settlements
        WHERE payment_date >= CURRENT_DATE - INTERVAL '120 days' ${mpWhere}
        GROUP BY date, marketplace
        ORDER BY date ASC
      `, mpVals),
      pool.query(`
        SELECT
          o.marketplace,
          COUNT(o.order_item_id)            AS count,
          COALESCE(SUM(o.final_invoice_amount),0) AS value,
          MIN(TO_CHAR(o.order_date, 'YYYY-MM-DD')) AS oldest,
          MAX(TO_CHAR(o.order_date, 'YYYY-MM-DD')) AS newest
        FROM orders o
        LEFT JOIN ${ORDER_SETTLEMENT_TOTALS_TABLE} fk ON fk.order_item_id = o.order_item_id
        LEFT JOIN returns ret ON ret.order_item_id = o.order_item_id ${meeshoAccountJoinSql('ret')}
        -- Meesho is unsettled until its own seller account holds a posting (order_settlement_totals cannot tell accounts apart).
        WHERE (CASE WHEN o.marketplace = 'meesho' THEN NOT ${meeshoPaidSql('o.seller_account', 'o.order_item_id')} ELSE fk.order_item_id IS NULL END)
          AND COALESCE(o.orders_status, '') NOT IN ('Cancelled','CANCELLED','cancelled', 'RTO', 'Customer Return', 'Courier Return', 'Return', 'Refunded', 'Returned')
          AND o.return_type IS NULL
          AND ret.order_item_id IS NULL ${omWhere}
        GROUP BY o.marketplace
      `, mpVals),
      pool.query(totalSql, spfParams),
      pool.query(reasonsSql, spfParams),
      pool.query(`
        SELECT
          neft_id,
          TO_CHAR(payment_date,'YYYY-MM-DD') AS date,
          SUM(CASE WHEN bank_settlement > 0 THEN bank_settlement ELSE 0 END) AS inflow,
          SUM(bank_settlement) AS net,
          COUNT(DISTINCT order_item_id) AS items,
          marketplace
        FROM unified_settlements
        WHERE payment_date >= CURRENT_DATE - INTERVAL '60 days' ${mpWhere}
        GROUP BY neft_id, date, marketplace
        ORDER BY date DESC
        LIMIT 30
      `, mpVals),
      pool.query(orderSummarySql, spfParams),
      pool.query(orderDetailSql, spfParams),
      // Ads, referral payments and platform compensation / recovery are paid outside every order settlement (they are not in
      // unified_settlements), so they are separate lines here: counted once, never added back into an order's settlement.
      includeMeeshoLines
        ? pool.query(`
          SELECT TO_CHAR(n.line_date,'YYYY-MM-DD') AS date,
                 SUM(CASE WHEN n.amount > 0 THEN n.amount ELSE 0 END) AS inflow,
                 SUM(CASE WHEN n.amount < 0 THEN -n.amount ELSE 0 END) AS outflow,
                 SUM(n.amount) AS net,
                 0 AS neft_count,
                 'meesho' AS marketplace,
                 n.kind AS line
          FROM (${meeshoNonOrderLinesSql()}) n
          WHERE n.line_date >= CURRENT_DATE - INTERVAL '120 days' AND ($1::text IS NULL OR n.seller_account = $1::text)
          GROUP BY date, n.kind
          ORDER BY date ASC
        `, [meeshoAccount])
        : Promise.resolve({ rows: [] }),
    ]);

    res.json({
      settlementHistory: [...settRes.rows, ...meeshoLinesRes.rows].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)),
      unsettled: unsettledRes.rows,
      spfTotals: spfTotalRes.rows,
      spfReasons: spfReasonRes.rows,
      recentNefts: neftRes.rows,
      orderSpfSummary: orderSpfSummaryRes.rows,
      orderSpfDetail: orderSpfDetailRes.rows,
    });
  } catch (err) { console.error(err); res.status(err.status || 500).json({ error: err.message }); }
});

export default router;
