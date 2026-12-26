import express from 'express';
import { getPool, isDbConfigured } from '../db/index.js';
import { requireRole } from '../utils/authMiddleware.js';
import { COVERAGE_SOURCES } from './upload.js';
import { ACCOUNT_SQL, hasCommissionRuleInRange, loadRateCards } from '../services/feeAudit.js';
import { agedUnpaidOrders } from '../services/outstandingPaymentsService.js';
import { returnClassSql } from '../services/returnClassSql.js';
import { IST_TODAY_SQL } from '../services/orderStatusSql.js';

const router = express.Router();

// The list shows this many issues of a type; the summary counts all of them.
const SHOWN_PER_TYPE = 25;

function exception({
  key,
  type,
  severity = 'warning',
  title,
  detail,
  count = 1,
  marketplace = null,
  sellerAccount = null,
  route = '/',
  createdAt = null,
  since = null, // the India day the newest case joined this issue
}) {
  return { key, type, severity, title, detail, count: +count || 0, marketplace, sellerAccount, route, createdAt, since };
}

const inr = value => `₹${Math.round(Number(value) || 0).toLocaleString('en-IN')}`;
const orders = count => `${Number(count).toLocaleString('en-IN')} order${+count === 1 ? '' : 's'}`;
// The page names Myntra accounts itself, from sellerAccount.
const accountLabel = account => (account && !/^(default|myntra_(vb|ej))$/.test(account) ? ` (${account})` : '');
const indiaDay = value => new Date(new Date(value).getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10);

/** The saved state of an issue. A resolved issue that has gained a case since then is open again.
 * shortcut: cases count by their business date, so one dated before the resolution but uploaded after it does not reopen the issue;
 * the next newer case does. Store the case count with the resolution if that gap ever matters. */
export function resolutionOf(item, saved) {
  if (!saved) return { status: 'open', note: null, resolved_at: null };
  const reopened = saved.status === 'resolved' && saved.resolved_at && item.since && item.since > indiaDay(saved.resolved_at);
  return reopened ? { ...saved, status: 'open', reopened: true } : saved;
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

// Payment Check's order issues, No rule filter, list the orders a missing rule leaves unchecked.
export function missingRateCardRoute(marketplace, account) {
  const params = new URLSearchParams({ mp: String(marketplace || '').toLowerCase() });
  if (account && account !== 'default') params.set('account', account);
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
      )),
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
    const [uploads, unmapped, unpaid, returns, rateGaps, resolutions] = await Promise.all([
      pool.query(`
        SELECT e.id, e.data_type, e.filename, e.marketplace, e.error_msg, e.uploaded_at,
          (SELECT MAX(ok.uploaded_at) FROM upload_log ok WHERE ok.status = 'ok' AND ok.data_type = e.data_type
             AND ok.marketplace IS NOT DISTINCT FROM e.marketplace AND ok.uploaded_at > e.uploaded_at) AS later_success
        FROM upload_log e
        WHERE e.status = 'error'
        ORDER BY e.uploaded_at DESC
      `),
      pool.query(`
        SELECT o.marketplace, o.sku, COUNT(*) AS count, TO_CHAR(MAX(o.order_date), 'YYYY-MM-DD') AS last_seen
        FROM orders o
        LEFT JOIN sku_master sm
          ON LOWER(sm.listing_sku) = LOWER(o.sku)
         AND sm.marketplace IN (o.marketplace, 'all')
        WHERE o.sku IS NOT NULL AND o.sku <> '' AND sm.id IS NULL
        GROUP BY o.marketplace, o.sku
        ORDER BY count DESC
      `),
      agedUnpaidOrders(pool),
      // A return stays open until its file or the warehouse says otherwise. A Meesho return is finished when it is delivered back.
      pool.query(`
        SELECT r.marketplace, COALESCE(r.seller_account, 'default') AS seller_account, COUNT(*) AS count,
          COUNT(*) FILTER (WHERE COALESCE(TRIM(r.return_status), '') = '') AS no_status,
          TO_CHAR(MIN(r.return_requested_date), 'YYYY-MM-DD') AS oldest,
          TO_CHAR(MAX(r.return_requested_date)::date + 15, 'YYYY-MM-DD') AS since
        FROM returns r
        WHERE r.return_requested_date::date < ${IST_TODAY_SQL} - 14
          AND r.is_received IS NOT TRUE AND r.return_completion_date IS NULL
          AND COALESCE(r.return_status, '') NOT ILIKE ALL (ARRAY['%complete%','%cancel%','%closed%'])
          AND NOT (r.marketplace = 'meesho' AND LOWER(COALESCE(r.return_status, '')) = 'delivered')
          AND ${returnClassSql('r')} <> 'pre_dispatch'
        GROUP BY 1, 2
        ORDER BY count DESC
      `),
      // Grouped by the stored account (raw_account) so the exception key, and so
      // every saved resolution, stays as it was; cards use the normalised account.
      pool.query(`
        SELECT o.marketplace, o.seller_account AS raw_account, ${ACCOUNT_SQL} AS seller_account,
          o.category, COUNT(*) AS count, MIN(o.order_date) AS first_order, MAX(o.order_date) AS last_order
        FROM orders o
        WHERE o.category IS NOT NULL AND o.category <> ''
          -- Marketplaces whose order fees are checked against these rate cards. Amazon has its own rules and its own coverage
          -- count in Payment Check; invoice marketplaces have no order fees.
          AND COALESCE(o.marketplace, 'flipkart') IN ('flipkart', 'shopsy', 'myntra', 'meesho')
          AND o.order_date >= CURRENT_DATE - INTERVAL '90 days'
        GROUP BY o.marketplace, o.seller_account, o.category
        ORDER BY count DESC
      `).then(missingRateCards),
      pool.query(`SELECT exception_key, status, note, resolved_at FROM exception_resolutions`),
    ]);

    const all = [
      ...uploads.rows.map(row => exception({
        key: `upload:${row.id}`,
        type: 'failed_upload',
        severity: row.later_success ? 'warning' : 'critical',
        title: `Upload failed: ${row.filename || row.data_type}`,
        detail: [
          row.error_msg || 'The file could not be processed.',
          row.later_success && `A later file of this type was imported on ${indiaDay(row.later_success)}; check that it covers the same dates.`,
        ].filter(Boolean).join(' '),
        marketplace: row.marketplace,
        sellerAccount: /^(myntra_(?:ej|vb))_/.exec(row.data_type || '')?.[1] || null,
        route: failedUploadRoute(row),
        createdAt: row.uploaded_at,
      })),
      ...unmapped.rows.map(row => exception({
        key: `sku:${row.marketplace}:${row.sku}`,
        type: 'unmapped_sku',
        title: `Unmapped SKU: ${row.sku}`,
        detail: `${orders(row.count)} cannot use master COGS data.`,
        count: row.count,
        marketplace: row.marketplace,
        route: '/profit-analysis',
        createdAt: row.last_seen,
        since: row.last_seen,
      })),
      ...unpaid.map(row => exception({
        key: `unsettled:${row.marketplace}:${row.seller_account}`,
        type: 'unsettled_orders',
        severity: row.over_60_count ? 'critical' : 'warning',
        title: row.over_60_count
          ? `${orders(row.over_60_count)} over 60 days old without a payment${accountLabel(row.seller_account)}`
          : `${orders(row.count)} 31 to 60 days old without a payment${accountLabel(row.seller_account)}`,
        detail: [
          row.over_60_count ? `Invoice value ${inr(row.over_60_amount)}.` : `Invoice value ${inr(row.amount)}.`,
          row.over_60_count && row.count > row.over_60_count
            && `${orders(row.count - row.over_60_count)} more (${inr(row.amount - row.over_60_amount)}) 31 to 60 days old.`,
          row.oldest && `The oldest is from ${row.oldest}.`,
        ].filter(Boolean).join(' '),
        count: row.count,
        marketplace: row.marketplace,
        sellerAccount: row.seller_account,
        route: `/outstanding-payments?${new URLSearchParams({ channel: row.marketplace, account: row.seller_account })}`,
        createdAt: row.oldest,
        since: row.since,
      })),
      ...returns.rows.map(row => exception({
        key: `returns:${row.marketplace}:${row.seller_account}`,
        type: 'unresolved_returns',
        title: `${Number(row.count).toLocaleString('en-IN')} returns need follow-up${accountLabel(row.seller_account)}`,
        detail: [
          'Requested more than 14 days ago, not completed and not booked in at the warehouse.',
          +row.no_status && `${Number(row.no_status).toLocaleString('en-IN')} of them have no status in the marketplace file.`,
        ].filter(Boolean).join(' '),
        count: row.count,
        marketplace: row.marketplace,
        sellerAccount: row.seller_account,
        route: '/return-tracking',
        createdAt: row.oldest,
        since: row.since,
      })),
      ...rateGaps.rows.map(row => exception({
        // A NULL account renders as 'null', as it always has.
        key: `rate:${row.marketplace}:${row.raw_account}:${row.category}`,
        type: 'missing_rate_card',
        severity: 'critical',
        title: `Missing rate card: ${row.category}${accountLabel(row.seller_account)}`,
        detail: `${orders(row.count)} of the last 90 days have no commission rate, so their fees cannot be checked.`,
        count: row.count,
        marketplace: row.marketplace,
        sellerAccount: row.seller_account,
        route: missingRateCardRoute(row.marketplace, row.seller_account),
        since: isoDay(row.last_order),
      })),
    ];

    // The header filter: Myntra accounts are marketplaces of their own there, and Shopsy is part of Flipkart.
    const wanted = String(req.query.marketplace || 'all').toLowerCase();
    const [marketplace, account] = /^myntra_/.test(wanted) ? ['myntra', wanted] : [wanted, null];
    const inScope = item => marketplace === 'all'
      || ((item.marketplace === 'shopsy' ? 'flipkart' : item.marketplace || 'flipkart') === marketplace
        && (!account || !item.sellerAccount || item.sellerAccount === account));

    const resolutionMap = new Map(resolutions.rows.map(row => [row.exception_key, row]));
    const visible = all.filter(inScope)
      .map(item => ({ ...item, resolution: resolutionOf(item, resolutionMap.get(item.key)) }))
      .filter(item => req.query.includeResolved === 'true' || item.resolution.status !== 'resolved')
      .sort((a, b) => (a.resolution.status === 'resolved') - (b.resolution.status === 'resolved')
        || (b.severity === 'critical') - (a.severity === 'critical'));

    // The summary counts every open issue. The list is cut per type with open issues first, so resolving the ones shown
    // brings up the next ones; `hidden` says how many of each type are left out.
    const summary = { total: 0 };
    const hidden = {};
    const shown = {};
    const items = [];
    for (const item of visible) {
      if (item.resolution.status !== 'resolved') {
        for (const key of ['total', item.severity, item.type]) summary[key] = (summary[key] || 0) + 1;
      }
      shown[item.type] = (shown[item.type] || 0) + 1;
      if (shown[item.type] <= SHOWN_PER_TYPE) items.push(item);
      else hidden[item.type] = (hidden[item.type] || 0) + 1;
    }

    res.json({ summary, items, hidden });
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
