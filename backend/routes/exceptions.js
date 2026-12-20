import express from 'express';
import { getPool, isDbConfigured } from '../db/index.js';
import { requireRole } from '../utils/authMiddleware.js';
import { COVERAGE_SOURCES } from './upload.js';
import { ACCOUNT_SQL, hasCommissionRuleInRange, loadRateCards } from '../services/feeAudit.js';

const router = express.Router();

function exception({
  key,
  type,
  severity = 'warning',
  title,
  detail,
  count = 1,
  marketplace = null,
  route = '/',
  createdAt = null,
}) {
  return { key, type, severity, title, detail, count: +count || 0, marketplace, route, createdAt };
}

// Log types whose importer lives on another page, not on Uploads.
const OTHER_UPLOAD_PAGES = Object.freeze({
  statement_pdf: '/statement',
  return_tracking: '/return-tracking',
  returns_received: '/return-tracking',
  sku_master: '/profit-analysis',
  catalog_cogs: '/profit-analysis',
});

// Opens the page that re-uploads the failed file. SOR rows are mirrored in with
// marketplace = the portal id, which is its /sor/<portal> route. Otherwise it
// opens Uploads on the file's source: upload_log stores a missing marketplace as
// Flipkart (services/uploadLog.js), and Uploads only opens a Myntra source with
// its account, which Myntra log types carry (myntra_ej_orders). The importer
// (dataset) comes from COVERAGE_SOURCES; a log type it does not list gets none.
export function failedUploadRoute({ marketplace, data_type: dataType }) {
  if (dataType === 'sor_invoice') return `/sor/${encodeURIComponent(String(marketplace || '').toLowerCase())}`;
  if (Object.hasOwn(OTHER_UPLOAD_PAGES, dataType)) return OTHER_UPLOAD_PAGES[dataType];
  const mp = String(marketplace || 'flipkart').toLowerCase();
  const params = new URLSearchParams({ marketplace: mp });
  const account = /^(myntra_(?:ej|vb))_/.exec(dataType || '')?.[1];
  if (account) params.set('account', account);
  const source = Object.values(COVERAGE_SOURCES).find(s => s.marketplace === mp && s.logTypes.includes(dataType));
  if (source) params.set('dataset', source.dataset);
  return `/upload?${params}`;
}

// Payment Check's order issues, No rule filter, list the orders a missing rule
// leaves unchecked. Amazon fees are audited by its own amazon_rate_card_rules
// engine, so an rc_* gap there only affects the Calculator, which Rate Cards
// (admin only) edits; other roles open Amazon's Payment Check.
export function missingRateCardRoute(marketplace, account, role) {
  const mp = String(marketplace || '').toLowerCase();
  const withAccount = account && account !== 'default';
  if (mp === 'amazon') {
    if (role !== 'admin') return '/payments?mp=amazon';
    const params = new URLSearchParams({ marketplace: 'amazon' });
    if (withAccount) params.set('account', account);
    return `/rate-card-config?${params}`;
  }
  const params = new URLSearchParams({ mp });
  if (withAccount) params.set('account', account);
  params.set('view', 'issues');
  params.set('status', 'no_rule');
  return `/payments?${params}`;
}

// Keeps the (marketplace, account, category) groups the fee audit cannot price:
// the same DB-only card (account rows, then 'default') and normalizeCategory key.
const isoDay = (value) => {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value).slice(0, 10) : parsed.toISOString().slice(0, 10);
};

export async function missingRateCards({ rows }) {
  // A null marketplace prices as flipkart everywhere else (toAuditOrder), so
  // normalize here too or those orders falsely report no Flipkart rate card.
  const normalized = rows.map(row => ({ ...row, marketplace: row.marketplace || 'flipkart' }));
  const pairs = new Map(normalized.map(row => [`${row.marketplace}\u0001${row.seller_account}`, [row.marketplace, row.seller_account]]));
  const cards = await loadRateCards(pairs.values());
  return {
    rows: normalized
      // A rule on any order date in the group's range prices those orders;
      // judging by today alone hides gaps for orders before the rule began.
      .filter(row => !hasCommissionRuleInRange(
        cards.get(`${row.marketplace}\u0001${row.seller_account}`), row.category,
        isoDay(row.first_order) || row.today, isoDay(row.last_order) || row.today,
      ))
      .slice(0, 25),
  };
}

function inputError(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

export function parseExceptionResolutionInput(keyValue, input = {}) {
  const key = String(keyValue ?? '').trim();
  if (!key || key.length > 500) throw inputError('exception key must contain 1 to 500 characters');
  const status = String(input.status ?? '').trim().toLowerCase();
  if (!['open', 'resolved'].includes(status)) throw inputError('status must be open or resolved');
  const note = input.note == null ? null : String(input.note).trim();
  if (note && note.length > 1000) throw inputError('note must be 1000 characters or fewer');
  return { key, status, note: note || null };
}

router.get('/', async (req, res) => {
  try {
    if (!(await isDbConfigured())) return res.json({ summary: {}, items: [] });
    const pool = getPool();
    const [uploads, unmapped, unsettled, returns, rateGaps, resolutions] = await Promise.all([
      pool.query(`
        SELECT id, data_type, filename, marketplace, error_msg, uploaded_at
        FROM upload_log
        WHERE status = 'error'
        ORDER BY uploaded_at DESC LIMIT 20
      `),
      pool.query(`
        SELECT o.marketplace, o.sku, COUNT(*) AS count, MAX(o.order_date) AS last_seen
        FROM orders o
        LEFT JOIN sku_master sm
          ON LOWER(sm.listing_sku) = LOWER(o.sku)
         AND sm.marketplace IN (o.marketplace, 'all')
        WHERE o.sku IS NOT NULL AND o.sku <> '' AND sm.id IS NULL
        GROUP BY o.marketplace, o.sku
        ORDER BY count DESC LIMIT 25
      `),
      // Meesho does not write orders.settlement_amount: its delivered-but-unpaid orders come from the suborder rollup (no native
      // posting yet, and no legacy settlement row on the default account), across every seller account.
      pool.query(`
        SELECT marketplace, COUNT(*) AS count, MIN(order_date) AS oldest
        FROM orders
        WHERE COALESCE(settlement_amount, 0) = 0
          AND marketplace IS DISTINCT FROM 'meesho'
          AND order_date < CURRENT_DATE - INTERVAL '14 days'
          AND COALESCE(orders_status, '') ILIKE '%deliver%'
        GROUP BY marketplace
        UNION ALL
        SELECT 'meesho', COUNT(*), MIN(r.first_order_date)
        FROM meesho_suborder_rollup r
        WHERE r.has_order AND r.lifecycle_status = 'Delivered' AND r.posting_count = 0
          AND r.first_order_date < CURRENT_DATE - INTERVAL '14 days'
          AND NOT (r.seller_account = 'default' AND EXISTS (SELECT 1 FROM meesho_settlement_items l WHERE l.order_item_id = r.suborder_no))
        HAVING COUNT(*) > 0
        ORDER BY count DESC
      `),
      pool.query(`
        SELECT marketplace, COUNT(*) AS count, MIN(return_requested_date) AS oldest
        FROM returns
        WHERE return_requested_date < CURRENT_DATE - INTERVAL '14 days'
          AND COALESCE(return_status, '') NOT ILIKE ALL (ARRAY['%complete%','%cancel%','%closed%'])
        GROUP BY marketplace
        ORDER BY count DESC
      `),
      // Grouped by the stored account (raw_account) so the exception key, and so
      // every saved resolution, stays as it was; cards use the normalised account.
      pool.query(`
        SELECT o.marketplace, o.seller_account AS raw_account, ${ACCOUNT_SQL} AS seller_account,
          o.category, COUNT(*) AS count, MIN(o.order_date) AS first_order, MAX(o.order_date) AS last_order
        FROM orders o
        WHERE o.category IS NOT NULL AND o.category <> ''
          AND o.order_date >= CURRENT_DATE - INTERVAL '90 days'
        GROUP BY o.marketplace, o.seller_account, o.category
        ORDER BY count DESC
      `).then(missingRateCards),
      pool.query(`SELECT exception_key, status, note, resolved_at FROM exception_resolutions`),
    ]);

    const items = [
      ...uploads.rows.map(row => exception({
        key: `upload:${row.id}`,
        type: 'failed_upload',
        severity: 'critical',
        title: `Upload failed: ${row.filename || row.data_type}`,
        detail: row.error_msg || 'The file could not be processed.',
        marketplace: row.marketplace,
        route: failedUploadRoute(row),
        createdAt: row.uploaded_at,
      })),
      ...unmapped.rows.map(row => exception({
        key: `sku:${row.marketplace}:${row.sku}`,
        type: 'unmapped_sku',
        title: `Unmapped SKU: ${row.sku}`,
        detail: `${row.count} order${+row.count === 1 ? '' : 's'} cannot use master COGS data.`,
        count: row.count,
        marketplace: row.marketplace,
        route: '/profit-analysis',
        createdAt: row.last_seen,
      })),
      ...unsettled.rows.map(row => exception({
        key: `unsettled:${row.marketplace}`,
        type: 'unsettled_orders',
        severity: 'critical',
        title: `${row.count} delivered orders remain unsettled`,
        detail: `The oldest unsettled order is from ${row.oldest || 'an unknown date'}.`,
        count: row.count,
        marketplace: row.marketplace,
        route: '/settlement',
        createdAt: row.oldest,
      })),
      ...returns.rows.map(row => exception({
        key: `returns:${row.marketplace}`,
        type: 'unresolved_returns',
        title: `${row.count} returns need follow-up`,
        detail: `These returns have been open for more than 14 days.`,
        count: row.count,
        marketplace: row.marketplace,
        route: '/return-tracking',
        createdAt: row.oldest,
      })),
      ...rateGaps.rows.map(row => exception({
        // A NULL account renders as 'null', as it always has.
        key: `rate:${row.marketplace}:${row.raw_account}:${row.category}`,
        type: 'missing_rate_card',
        severity: 'critical',
        title: `Missing rate card: ${row.category}`,
        detail: `${row.count} recent orders have no active commission rate.`,
        count: row.count,
        marketplace: row.marketplace,
        route: missingRateCardRoute(row.marketplace, row.seller_account, req.user?.role),
      })),
    ];

    const resolutionMap = new Map(resolutions.rows.map(row => [row.exception_key, row]));
    const enriched = items.map(item => ({
      ...item,
      resolution: resolutionMap.get(item.key) || { status: 'open', note: null, resolved_at: null },
    }));
    const visible = req.query.includeResolved === 'true'
      ? enriched
      : enriched.filter(item => item.resolution.status !== 'resolved');

    const summary = visible.reduce((acc, item) => {
      acc.total = (acc.total || 0) + 1;
      acc[item.severity] = (acc[item.severity] || 0) + 1;
      acc[item.type] = (acc[item.type] || 0) + 1;
      return acc;
    }, {});

    res.json({ summary, items: visible });
  } catch (error) {
    console.error('[exceptions]', error);
    res.status(500).json({ error: error.message });
  }
});

router.post('/:key/status', requireRole('operator', 'admin'), async (req, res) => {
  try {
    const { key, status, note } = parseExceptionResolutionInput(req.params.key, req.body);
    const result = await getPool().query(
      `INSERT INTO exception_resolutions
       (exception_key, status, note, resolved_by, resolved_at, updated_at)
       VALUES ($1,$2,$3,$4,CASE WHEN $2 = 'resolved' THEN NOW() ELSE NULL END,NOW())
       ON CONFLICT (exception_key) DO UPDATE SET
         status = EXCLUDED.status,
         note = EXCLUDED.note,
         resolved_by = EXCLUDED.resolved_by,
         resolved_at = EXCLUDED.resolved_at,
         updated_at = NOW()
       RETURNING *`,
      [key, status, note, req.user?.directory_user_id || null]
    );
    res.json({ resolution: result.rows[0] });
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message });
  }
});

export default router;
