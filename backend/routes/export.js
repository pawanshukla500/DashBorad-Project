import express from 'express';
import { getPool, isDbConfigured } from '../db/index.js';
import { requireRole } from '../utils/authMiddleware.js';
import { reportCacheMiddleware } from '../services/reportCache.js';
import {
  BENCHMARK_MARKETPLACES,
  getSkuSettlementBenchmark,
  getSkuSettlementMonths,
} from '../services/skuSettlementBenchmark.js';
import { sendSkuSettlementBenchmarkNotification } from '../services/skuSettlementNotifications.js';
import { ACCOUNT_SQL } from '../services/feeAudit.js';
import { orderMarketplaceFilterSql } from '../services/orderRateChannel.js';
import { sameOrderSql } from '../services/orderScopeSql.js';
import { MASTER_CATEGORY_SQL, MASTER_CATEGORY_JOINS } from '../services/categorySql.js';

const router = express.Router();
router.use(reportCacheMiddleware(req => req.path === '/sku-settlement/benchmark'));

function inputError(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

export function parseMonthlyDetailedQuery(query = {}) {
  const month = typeof query.month === 'string' ? query.month.trim() : '';
  if (!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month)) {
    throw inputError('Month must be YYYY-MM');
  }
  const rawMarketplace = query.marketplace == null ? '' : String(query.marketplace).trim().toLowerCase();
  if (rawMarketplace && rawMarketplace !== 'all' && !/^[a-z0-9][a-z0-9_-]{0,49}$/.test(rawMarketplace)) {
    throw inputError('Marketplace filter is invalid');
  }
  const [year, numericMonth] = month.split('-').map(Number);
  // Date.UTC maps years 0-99 onto 1900-1999; setUTCFullYear keeps the
  // parsed year (and rolls month 12 into next January) so '0099-05'
  // queries the year it names.
  const monthBoundary = (monthIndex) => {
    const date = new Date(Date.UTC(2000, monthIndex % 12, 1));
    date.setUTCFullYear(year + Math.floor(monthIndex / 12));
    return date;
  };
  const monthStart = monthBoundary(numericMonth - 1);
  const monthEnd = monthBoundary(numericMonth);
  // Optional audit bounds (inclusive endDate, as in the fee-audit scope)
  // intersect the month window so the workbook matches the filtered report.
  const bound = (value, label) => {
    if (value == null || String(value).trim() === '') return null;
    const text = String(value).trim();
    const parsed = /^\d{4}-\d{2}-\d{2}$/.test(text) ? new Date(`${text}T00:00:00Z`) : null;
    if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) {
      throw inputError(`${label} must be a YYYY-MM-DD date`);
    }
    return parsed;
  };
  const qStart = bound(query.startDate, 'Start date');
  const qEnd = bound(query.endDate, 'End date');
  const startDate = qStart && qStart > monthStart ? qStart : monthStart;
  const endDate = new Date(monthEnd);
  if (qEnd) {
    const inclusiveEnd = new Date(qEnd);
    inclusiveEnd.setUTCDate(inclusiveEnd.getUTCDate() + 1);
    if (inclusiveEnd < endDate) endDate.setTime(inclusiveEnd.getTime());
  }
  let marketplace = rawMarketplace && rawMarketplace !== 'all' ? rawMarketplace : null;
  let sellerAccount = query.seller_account == null ? '' : String(query.seller_account).trim();
  // Myntra VB and EJ are separate accounts of one marketplace; never mix them.
  if (marketplace === 'myntra_vb' || marketplace === 'myntra_ej') {
    sellerAccount = marketplace;
    marketplace = 'myntra';
  }
  if (sellerAccount.toLowerCase() === 'all') sellerAccount = '';
  if (sellerAccount.length > 100) throw inputError('Seller account filter is invalid');
  return {
    month,
    marketplace,
    sellerAccount: sellerAccount || null,
    startDate: startDate.toISOString().slice(0, 10),
    endDate: endDate.toISOString().slice(0, 10),
  };
}

export function buildMonthlyDetailedSql({ marketplace, sellerAccount, startDate, endDate }) {
  const values = [];
  const filters = [];
  if (marketplace) filters.push(`(${orderMarketplaceFilterSql(`$${values.push(marketplace)}`)})`);
  if (sellerAccount) filters.push(`${ACCOUNT_SQL} = $${values.push(sellerAccount)}`);
  filters.push(`o.order_date >= $${values.push(startDate)}::date`);
  filters.push(`o.order_date < $${values.push(endDate)}::date`);
  return {
    values,
    text: `
      WITH scoped_orders AS (
        SELECT o.*
        FROM orders o
        WHERE ${filters.join(' AND ')}
      ),
      sett AS (
        SELECT o.id,
          SUM(s.bank_settlement) as bank_settlement,
          SUM(s.commission) as commission,
          SUM(s.fixed_fee) as fixed_fee,
          SUM(s.collection_fee) as collection_fee,
          SUM(s.pick_pack_fee) as pick_pack_fee,
          SUM(s.shipping_fee) as shipping_fee,
          SUM(s.reverse_shipping) as reverse_shipping
        FROM unified_settlements s
        JOIN scoped_orders o ON ${sameOrderSql('s')}
        GROUP BY o.id
      )
      SELECT
        o.order_item_id,
        TO_CHAR(o.order_date, 'YYYY-MM-DD') as order_date,
        ${MASTER_CATEGORY_SQL} as category,
        o.brand_name,
        o.final_invoice_amount,
        o.fulfilment_type,
        s.bank_settlement,
        s.commission,
        s.fixed_fee,
        s.collection_fee,
        s.pick_pack_fee,
        s.shipping_fee,
        s.reverse_shipping,
        fd_comm.dispute_status as comm_dispute,
        fd_fixed.dispute_status as fixed_dispute
      FROM scoped_orders o
      ${MASTER_CATEGORY_JOINS}
      LEFT JOIN sett s ON s.id = o.id
      LEFT JOIN fee_disputes fd_comm ON fd_comm.order_item_id = o.order_item_id AND fd_comm.fee_type = 'commission'
      LEFT JOIN fee_disputes fd_fixed ON fd_fixed.order_item_id = o.order_item_id AND fd_fixed.fee_type = 'fixed_fee'
      ORDER BY o.order_date DESC, o.order_item_id
    `,
  };
}

// Compact, marketplace-wise SKU settlement benchmark.  The query only reads
// the selected settlement month and its immediate predecessor, so it avoids a
// full historical scan on PostgreSQL every time the payment page is opened.
router.get('/sku-settlement/months', async (req, res) => {
  if (!(await isDbConfigured())) return res.status(503).json({ error: 'DB not configured' });
  const marketplace = String(req.query.marketplace || 'flipkart').toLowerCase();
  if (!BENCHMARK_MARKETPLACES.includes(marketplace)) return res.status(400).json({ error: 'Unsupported marketplace' });
  try {
    res.json({ marketplace, months: await getSkuSettlementMonths(getPool(), marketplace) });
  } catch (error) {
    console.error('[sku settlement months]', error);
    res.status(500).json({ error: error.message });
  }
});

router.get('/sku-settlement/benchmark', async (req, res) => {
  if (!(await isDbConfigured())) return res.status(503).json({ error: 'DB not configured' });
  const marketplace = String(req.query.marketplace || 'flipkart').toLowerCase();
  const month = req.query.month ? String(req.query.month) : null;
  if (!BENCHMARK_MARKETPLACES.includes(marketplace)) return res.status(400).json({ error: 'Unsupported marketplace' });
  if (month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: 'Month must be YYYY-MM' });
  try {
    res.json(await getSkuSettlementBenchmark(getPool(), { marketplace, month }));
  } catch (error) {
    console.error('[sku settlement benchmark]', error);
    res.status(500).json({ error: error.message });
  }
});

// This does not email on every screen refresh.  An operator can send the
// reviewed, thresholded alert list to the finance mailbox; duplicate sends for
// the same marketplace/month are recorded and blocked by the service.
router.post('/sku-settlement/notify', requireRole('operator', 'admin'), async (req, res) => {
  if (!(await isDbConfigured())) return res.status(503).json({ error: 'DB not configured' });
  const marketplace = String(req.body?.marketplace || 'flipkart').toLowerCase();
  const month = req.body?.month ? String(req.body.month) : null;
  if (!BENCHMARK_MARKETPLACES.includes(marketplace)) return res.status(400).json({ error: 'Unsupported marketplace' });
  if (month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: 'Month must be YYYY-MM' });
  try {
    const pool = getPool();
    const report = await getSkuSettlementBenchmark(pool, { marketplace, month });
    const notification = await sendSkuSettlementBenchmarkNotification(pool, report, req.user);
    res.json({ ...notification, reportMonth: report.month, alerts: report.summary.alerts });
  } catch (error) {
    console.error('[sku settlement notification]', error);
    res.status(500).json({ error: error.message });
  }
});

// GET /api/export/monthly-detailed?month=2026-05&marketplace=flipkart&seller_account=default
router.get('/monthly-detailed', async (req, res) => {
  if (!(await isDbConfigured())) return res.status(503).json({ error: 'DB not configured' });

  try {
    const query = parseMonthlyDetailedQuery(req.query);
    const pool = getPool();
    const { text, values } = buildMonthlyDetailedSql(query);
    const { rows } = await pool.query(text, values);
    res.json({ data: rows });
  } catch (err) {
    console.error('[export]', err);
    res.status(err.status || 500).json({ error: err.message });
  }
});

export default router;
