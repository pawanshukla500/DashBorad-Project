// Meesho reconciliation reports (read side of /api/meesho). Contract: docs/MEESHO_RECONCILIATION.md sections 2 and 4.
//
// Every builder takes the repo pool and an already validated scope. Money leaves here as exact decimal STRINGS, counts as numbers,
// DATE / TIMESTAMP columns are cast ::text in SQL (node-pg would otherwise rebuild them in the server's time zone).
// Order, return and payment facts are aggregated to suborder grain before they meet; the suborder rollup already did that, so
// the suborder-grain reports read it and only the event-level and posting-level reports touch the source tables.
import XLSX from 'xlsx';
import { MEESHO_PAYMENT_AMOUNT_COLUMNS } from '../../db/meeshoSchema.js';
import { fromUnits, toUnits } from './decimal.js';
import { MEESHO_ROLLUP_COLUMNS } from './rollup.js';
import { meeshoAccountFrom } from '../meeshoConsumerSql.js';

export class ReportInputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'ReportInputError';
    this.status = status;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------------------------------------------------

export const BASES = Object.freeze(['order', 'return', 'payment']);
export const LIFECYCLES = Object.freeze(['Delivered', 'Cancelled', 'RTO', 'Exchange', 'Lost', 'Disposed', 'CONFLICT', 'Unknown']);
const SETTLEMENT_CLASSES = ['none', 'positive', 'negative', 'zero'];
const LINKAGES = ['complete', 'order_only', 'return_only', 'payment_only', 'order_return', 'order_payment', 'return_payment'];
const RETURN_TYPES = ['customer_return', 'courier_return', 'both', 'none'];
const ID_RE = /^[A-Za-z0-9_.-]{1,80}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

const one = value => (Array.isArray(value) ? value[value.length - 1] : value);
const textOf = value => (one(value) == null ? '' : String(one(value)).trim());

function day(value, label) {
  const text = textOf(value);
  if (text === '') return null;
  const parsed = DAY_RE.test(text) ? new Date(`${text}T00:00:00Z`) : null;
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) {
    throw new ReportInputError(`${label} must be a YYYY-MM-DD date`);
  }
  return text;
}

function choice(value, allowed, label) {
  const text = textOf(value);
  if (text === '') return null;
  if (!allowed.includes(text)) throw new ReportInputError(`${label} must be one of: ${allowed.join(', ')}`);
  return text;
}

function choices(value, allowed, label) {
  const parts = textOf(value).split(',').map(part => part.trim()).filter(Boolean);
  if (!parts.length) return null;
  for (const part of parts) if (!allowed.includes(part)) throw new ReportInputError(`${label} must be one of: ${allowed.join(', ')}`);
  return [...new Set(parts)];
}

/** seller_account (default 'default'), date basis (default order) and an inclusive from / to day range. */
export function parseScope(query = {}) {
  let account;
  try {
    account = meeshoAccountFrom(textOf(query.seller_account ?? query.account));
  } catch (error) {
    throw new ReportInputError(error.message);
  }
  const basis = choice(query.basis, BASES, 'basis') ?? 'order';
  const from = day(query.from, 'from');
  const to = day(query.to, 'to');
  if (from && to && from > to) throw new ReportInputError('from must not be after to');
  return { account, basis, from, to };
}

export function parsePaging(query = {}, { defaultPageSize = 50, maxPageSize = 200 } = {}) {
  const whole = (value, fallback, max) => {
    const text = textOf(value);
    if (text === '') return fallback;
    if (!/^\d{1,9}$/.test(text) || Number(text) < 1) throw new ReportInputError('page and pageSize must be positive whole numbers');
    return Math.min(Number(text), max);
  };
  const page = whole(query.page, 1, 1_000_000);
  const pageSize = whole(query.pageSize, defaultPageSize, maxPageSize);
  return { page, pageSize, offset: (page - 1) * pageSize };
}

const direction = value => (choice(value, ['asc', 'desc'], 'dir') ?? 'desc');

export function parseSuborderFilters(query = {}) {
  const q = textOf(query.q);
  if (q.length > 64) throw new ReportInputError('q must have 64 characters or fewer');
  const sku = textOf(query.sku);
  if (sku.length > 120) throw new ReportInputError('sku must have 120 characters or fewer');
  const transactionId = textOf(query.transactionId);
  if (transactionId && !ID_RE.test(transactionId)) throw new ReportInputError('transactionId is invalid');
  return {
    q: q || null,
    lifecycle: choices(query.lifecycle, [...LIFECYCLES, 'none'], 'lifecycle'),
    settlementClass: choices(query.settlementClass, SETTLEMENT_CLASSES, 'settlementClass'),
    linkage: choices(query.linkage, LINKAGES, 'linkage'),
    returnType: choice(query.returnType, RETURN_TYPES, 'returnType'),
    sku: sku || null,
    transactionId: transactionId || null,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------------------------------------------------

/** '6207726.57000000' -> '6207726.57'; '12.5' -> '12.50'; null stays null (absent is not zero). */
export function moneyText(value) {
  if (value === null || value === undefined) return null;
  const text = String(value);
  if (!/^-?\d+(\.\d+)?$/.test(text)) return text;
  const [int, frac = ''] = text.split('.');
  return `${int}.${frac.replace(/0+$/, '').padEnd(2, '0')}`;
}

function shape(row, moneyColumns) {
  const out = { ...row };
  for (const column of moneyColumns) if (column in out) out[column] = moneyText(out[column]);
  return out;
}

const AMOUNTS = MEESHO_PAYMENT_AMOUNT_COLUMNS;
const ROLLUP_DATES = new Set(['first_order_date', 'latest_event_date', 'first_return_date', 'latest_return_date', 'first_payment_date', 'last_payment_date']);
const ROLLUP_MONEY = [
  'original_listed_price', 'original_discounted_price', 'supplier_order_value', 'gross_credited_sale', 'signed_return_sale', 'net_credited_sale',
  'final_settlement', 'calculated_settlement', 'settlement_residual', ...AMOUNTS,
];
const rollupSelect = alias => MEESHO_ROLLUP_COLUMNS
  .map(column => (ROLLUP_DATES.has(column) ? `${alias}.${column}::text AS ${column}` : `${alias}.${column}`)).join(', ');

const POSTING_COLUMNS = [
  'id', 'seller_account', 'transaction_id', 'suborder_no', 'payment_date', 'order_datetime', 'dispatch_date', 'product_name', 'supplier_sku', 'catalog_id',
  'order_source', 'live_order_status', 'product_gst_pct', 'listing_price_incl_tax', 'quantity', 'final_settlement_amount', 'price_type', 'sale_amount',
  'sale_return_amount', 'commission_pct', 'tds_rate_pct', ...AMOUNTS, 'compensation_reason', 'claims_reason', 'recovery_reason', 'calculated_settlement',
  'settlement_residual', 'formula_version', 'revision',
];
const POSTING_TEXT_CAST = new Set(['payment_date', 'order_datetime', 'dispatch_date']);
const POSTING_MONEY = ['listing_price_incl_tax', 'final_settlement_amount', 'sale_amount', 'sale_return_amount', 'calculated_settlement', 'settlement_residual', ...AMOUNTS];
const castList = (alias, columns, casts) => columns.map(column => (casts.has(column) ? `${alias}.${column}::text AS ${column}` : `${alias}.${column}`)).join(', ');
const postingSelect = alias => castList(alias, POSTING_COLUMNS, POSTING_TEXT_CAST);

const ORDER_EVENT_COLUMNS = [
  'id', 'seller_account', 'suborder_no', 'event_key', 'credit_status_raw', 'credit_status', 'event_date', 'catalog_id', 'order_source_raw', 'is_ad_order',
  'state_raw', 'product_name', 'sku', 'size', 'quantity', 'listed_price', 'discounted_price', 'packet_id', 'revision',
];
const RETURN_EVENT_COLUMNS = [
  'id', 'seller_account', 'suborder_no', 'return_event_id', 'source_serial', 'product_title', 'sku', 'variation', 'meesho_pid', 'category_raw', 'returned_qty',
  'order_number_raw', 'order_number_cell_type', 'dispatch_date', 'return_created_date', 'return_type_raw', 'return_type', 'subtype_raw', 'subtype',
  'expected_delivery_date', 'courier', 'awb_raw', 'awb_cell_type', 'awb_display', 'tracking_url', 'awb_link_candidate', 'awb_confidence', 'status_raw',
  'status', 'attempt_raw', 'attempt', 'return_price_type', 'return_reason', 'return_sub_reason', 'revision',
];
const ADS_COLUMNS = [
  'id', 'seller_account', 'deduction_duration', 'deduction_date', 'campaign_id', 'duration_start', 'duration_end', 'ad_cost', 'credits_waivers_discounts',
  'net_ad_cost', 'gst', 'total_ads_cost',
];
const REFERRAL_COLUMNS = ['id', 'seller_account', 'reward_id', 'payment_date', 'store_name', 'reason', 'net_referral_amount', 'taxes_raw', 'taxes'];
const PLATFORM_COLUMNS = ['id', 'seller_account', 'entry_date', 'program_name', 'reason', 'amount_incl_gst'];
const DATE_CAST = new Set(['event_date', 'dispatch_date', 'return_created_date', 'expected_delivery_date', 'deduction_date', 'duration_start', 'duration_end', 'payment_date', 'entry_date']);
const ORDER_EVENT_MONEY = ['listed_price', 'discounted_price'];
const ADS_MONEY = ['ad_cost', 'credits_waivers_discounts', 'net_ad_cost', 'gst', 'total_ads_cost'];
const REFERRAL_MONEY = ['net_referral_amount', 'taxes'];
const PLATFORM_MONEY = ['amount_incl_gst'];

// ---------------------------------------------------------------------------------------------------------------------
// Scope -> SQL. One builder per statement: placeholders are created on first use, so a statement never receives a parameter it
// does not reference (PostgreSQL rejects that).
// ---------------------------------------------------------------------------------------------------------------------

function scopeBuilder({ account, basis = 'order', from = null, to = null }) {
  const params = [account];
  const holders = {};
  const holder = (key, value) => {
    if (!holders[key]) { params.push(value); holders[key] = `$${params.length}::date`; }
    return holders[key];
  };
  const hasRange = Boolean(from || to);
  /** Inclusive day-range predicate on `column`, or null when the request has no range. */
  const range = column => {
    const parts = [from && `${column} >= ${holder('from', from)}`, to && `${column} <= ${holder('to', to)}`].filter(Boolean);
    return parts.length ? parts.join(' AND ') : null;
  };
  const add = value => { params.push(value); return `$${params.length}`; };
  // The cohort of suborders the date filter selects, on the basis it names (the other facts of those suborders follow them).
  const cohort = alias => {
    if (!hasRange) return null;
    if (basis === 'order') return range(`${alias}.first_order_date`);
    if (basis === 'return') {
      return `EXISTS (SELECT 1 FROM meesho_return_events e WHERE e.seller_account = ${alias}.seller_account AND e.suborder_no = ${alias}.suborder_no AND ${range('e.return_created_date')})`;
    }
    return `EXISTS (SELECT 1 FROM meesho_payment_postings p WHERE p.seller_account = ${alias}.seller_account AND p.suborder_no = ${alias}.suborder_no AND ${range('p.payment_date')})`;
  };
  return { params, add, range, hasRange, basis, cohort };
}

function suborderWhere(builder, filters = {}, alias = 'r') {
  const where = [`${alias}.seller_account = $1`];
  const cohort = builder.cohort(alias);
  if (cohort) where.push(cohort);
  const { q, lifecycle, settlementClass, linkage, returnType, sku, transactionId } = filters;
  if (q) {
    const p = builder.add(q);
    where.push(`(${alias}.suborder_no = ${p} OR ${alias}.parent_order_id = ${p} OR EXISTS (SELECT 1 FROM meesho_return_events w WHERE w.seller_account = ${alias}.seller_account AND w.suborder_no = ${alias}.suborder_no AND (w.awb_raw = ${p} OR w.awb_display = ${p})))`);
  }
  if (lifecycle) {
    const named = lifecycle.filter(value => value !== 'none');
    const parts = [];
    if (named.length) parts.push(`${alias}.lifecycle_status = ANY(${builder.add(named)}::text[])`);
    if (lifecycle.includes('none')) parts.push(`${alias}.lifecycle_status IS NULL`);
    where.push(`(${parts.join(' OR ')})`);
  }
  if (settlementClass) where.push(`${alias}.settlement_class = ANY(${builder.add(settlementClass)}::text[])`);
  if (linkage) where.push(`${alias}.linkage_status = ANY(${builder.add(linkage)}::text[])`);
  if (returnType === 'customer_return') where.push(`${alias}.customer_return_events > 0`);
  else if (returnType === 'courier_return') where.push(`${alias}.rto_events > 0`);
  else if (returnType === 'both') where.push(`${alias}.customer_return_events > 0 AND ${alias}.rto_events > 0`);
  else if (returnType === 'none') where.push(`${alias}.return_event_count = 0`);
  if (sku) where.push(`${alias}.sku = ${builder.add(sku)}`);
  if (transactionId) {
    where.push(`EXISTS (SELECT 1 FROM meesho_payment_postings x WHERE x.seller_account = ${alias}.seller_account AND x.suborder_no = ${alias}.suborder_no AND x.transaction_id = ${builder.add(transactionId)})`);
  }
  return where.join(' AND ');
}

const run = (pool, sql, params) => pool.query(sql, params);

// ---------------------------------------------------------------------------------------------------------------------
// /summary
// ---------------------------------------------------------------------------------------------------------------------

// Net charge per category = minus the signed export values (the unified_settlements convention): positive = charged, negative = credit.
const CHARGE_GROUPS = {
  commission: ['commission_fee', 'gold_platform_fee', 'mall_platform_fee'],
  fixedFee: ['revenue_fixed_fee', 'deduction_fixed_fee'],
  warehousing: ['revenue_warehousing_fee', 'deduction_warehousing_fee'],
  shipping: ['shipping_charge'],
  reverseShipping: ['return_shipping_charge'],
  tcs: ['tcs'],
  tds: ['tds'],
  gstOnSupportService: ['gst_on_net_support_service_charge'],
  other: ['return_premium', 'return_premium_reversal', 'gst_compensation_prp_shipping', 'net_other_support_service_charge', 'other_support_service_charge', 'waiver'],
};
const sumOf = (alias, column) => `COALESCE(SUM(${alias}.${column}), 0)`;

function buildOrderStats(pool, scope) {
  const b = scopeBuilder(scope);
  const where = suborderWhere(b);
  return Promise.all([
    run(pool, `
      SELECT COUNT(*)::int AS cohort_suborders,
             COUNT(*) FILTER (WHERE r.has_order)::int AS suborders,
             COUNT(DISTINCT r.parent_order_id) FILTER (WHERE r.has_order)::int AS parent_orders,
             COALESCE(SUM(r.original_qty) FILTER (WHERE r.has_order), 0)::int AS ordered_units,
             COALESCE(SUM(r.order_event_count), 0)::int AS order_events,
             COUNT(*) FILTER (WHERE r.order_ambiguous)::int AS ambiguous_quantity,
             COUNT(*) FILTER (WHERE r.price_fallback)::int AS price_fallback,
             COALESCE(SUM(r.supplier_order_value), 0) AS supplier_order_value
      FROM meesho_suborder_rollup r WHERE ${where}`, b.params),
    (() => {
      const lb = scopeBuilder(scope);
      return run(pool, `
        SELECT r.lifecycle_status, COUNT(*)::int AS n FROM meesho_suborder_rollup r
        WHERE ${suborderWhere(lb)} AND r.has_order GROUP BY r.lifecycle_status`, lb.params);
    })(),
  ]);
}

async function rawOrderRows(pool, account) {
  // Physical data rows of the last successful run of every distinct order file (a re-upload of the same file counts once).
  const { rows } = await run(pool, `
    SELECT COUNT(*)::int AS files, COALESCE(SUM((s.value ->> 'dataRows')::bigint), 0)::text AS data_rows
    FROM (
      SELECT DISTINCT ON (file_sha256) result FROM meesho_import_jobs
      WHERE seller_account = $1 AND dataset = 'orders' AND status IN ('done', 'partial')
      ORDER BY file_sha256, finished_at DESC NULLS LAST
    ) j
    LEFT JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(j.result -> 'sheets') = 'object' THEN j.result -> 'sheets' ELSE '{}'::jsonb END) s ON true`, [account]);
  return rows[0].files > 0 ? Number(rows[0].data_rows) : null;
}

function buildReturnStats(pool, scope) {
  const b = scopeBuilder(scope);
  const where = suborderWhere(b);
  const window = scope.basis === 'return' ? b.range('e.return_created_date') : null;
  return run(pool, `
    WITH c AS (
      SELECT r.suborder_no, r.has_order, r.lifecycle_status, r.original_qty FROM meesho_suborder_rollup r WHERE ${where}
    ),
    re AS (
      SELECT e.suborder_no, COUNT(*) AS events,
             COUNT(*) FILTER (WHERE e.return_type = 'customer_return') AS customer_events,
             COUNT(*) FILTER (WHERE e.return_type = 'courier_return') AS courier_events,
             COALESCE(SUM(e.returned_qty), 0) AS qty,
             bool_or(e.return_type = 'customer_return') AS customer,
             bool_or(e.return_type = 'courier_return') AS courier
      FROM meesho_return_events e JOIN c ON c.suborder_no = e.suborder_no
      WHERE e.seller_account = $1 ${window ? `AND ${window}` : ''}
      GROUP BY e.suborder_no
    )
    SELECT COALESCE(SUM(re.events), 0)::int AS events,
           COALESCE(SUM(re.customer_events), 0)::int AS customer_events,
           COALESCE(SUM(re.courier_events), 0)::int AS courier_events,
           COUNT(re.suborder_no)::int AS returned_suborders,
           COUNT(*) FILTER (WHERE re.customer)::int AS customer_suborders,
           COUNT(*) FILTER (WHERE re.courier)::int AS courier_suborders,
           COUNT(*) FILTER (WHERE re.customer AND re.courier)::int AS both_suborders,
           COALESCE(SUM(re.qty), 0)::int AS return_event_qty,
           COALESCE(SUM(CASE WHEN re.suborder_no IS NULL THEN 0 WHEN c.original_qty IS NULL THEN re.qty ELSE LEAST(c.original_qty, re.qty) END), 0)::int AS returned_units,
           COUNT(*) FILTER (WHERE c.has_order AND c.lifecycle_status IS DISTINCT FROM 'Cancelled')::int AS eligible,
           COUNT(re.suborder_no) FILTER (WHERE c.has_order AND c.lifecycle_status IS DISTINCT FROM 'Cancelled')::int AS returned_eligible,
           COUNT(re.suborder_no) FILTER (WHERE NOT c.has_order)::int AS returned_without_order
    FROM c LEFT JOIN re ON re.suborder_no = c.suborder_no`, b.params);
}

function buildPaymentStats(pool, scope) {
  const b = scopeBuilder(scope);
  const where = suborderWhere(b);
  const window = scope.basis === 'payment' ? b.range('p.payment_date') : null;
  const charges = Object.entries(CHARGE_GROUPS)
    .map(([name, columns]) => `-(${columns.map(column => sumOf('p', column)).join(' + ')}) AS "charge_${name}"`).join(',\n           ');
  return run(pool, `
    WITH c AS (SELECT r.suborder_no FROM meesho_suborder_rollup r WHERE ${where}),
    p AS (
      SELECT p.* FROM meesho_payment_postings p JOIN c ON c.suborder_no = p.suborder_no
      WHERE p.seller_account = $1 ${window ? `AND ${window}` : ''}
    ),
    per AS (SELECT suborder_no, SUM(final_settlement_amount) AS n FROM p GROUP BY suborder_no)
    SELECT (SELECT COUNT(*) FROM p)::int AS posting_count,
           (SELECT COUNT(DISTINCT transaction_id) FROM p)::int AS transaction_count,
           (SELECT COUNT(*) FROM per)::int AS suborders,
           (SELECT COUNT(*) FROM per WHERE n > 0)::int AS paid_positive,
           (SELECT COUNT(*) FROM per WHERE n < 0)::int AS paid_negative,
           (SELECT COUNT(*) FROM per WHERE n = 0)::int AS paid_zero,
           ${sumOf('p', 'sale_amount')} AS gross_sale,
           ${sumOf('p', 'sale_return_amount')} AS refund_signed,
           ${sumOf('p', 'final_settlement_amount')} AS reported_settlement,
           ${sumOf('p', 'calculated_settlement')} AS calculated_settlement,
           ${sumOf('p', 'settlement_residual')} AS settlement_residual,
           (COUNT(*) FILTER (WHERE ABS(COALESCE(p.settlement_residual, 0)) > 0.01))::int AS residual_postings,
           ${AMOUNTS.map(column => `${sumOf('p', column)} AS ${column}`).join(',\n           ')},
           ${charges}
    FROM p`, b.params);
}

/** Ads, referral and platform totals on their own cash dates (the range, when given, applies to those dates). */
async function nonOrderTotals(pool, scope) {
  const totals = async (table, dateColumn, selectList) => {
    const b = scopeBuilder(scope);
    const window = b.range(`t.${dateColumn}`);
    const { rows } = await run(pool, `SELECT COUNT(*)::int AS n, ${selectList} FROM ${table} t WHERE t.seller_account = $1 ${window ? `AND ${window}` : ''}`, b.params);
    return rows[0];
  };
  const [ads, referral, platform] = await Promise.all([
    totals('meesho_ads_cost', 'deduction_date',
      "COALESCE(SUM(t.ad_cost), 0) AS ad_cost, COALESCE(SUM(t.credits_waivers_discounts), 0) AS credits, COALESCE(SUM(t.net_ad_cost), 0) AS net_ad_cost, COALESCE(SUM(t.gst), 0) AS gst, COALESCE(SUM(t.total_ads_cost), 0) AS total"),
    totals('meesho_referral_payments', 'payment_date',
      'COALESCE(SUM(t.net_referral_amount), 0) AS net, COALESCE(SUM(t.taxes), 0) AS taxes'),
    totals('meesho_compensation_recovery', 'entry_date',
      'COALESCE(SUM(t.amount_incl_gst), 0) AS net, COALESCE(SUM(t.amount_incl_gst) FILTER (WHERE t.amount_incl_gst > 0), 0) AS compensation, COALESCE(SUM(t.amount_incl_gst) FILTER (WHERE t.amount_incl_gst < 0), 0) AS recovery'),
  ]);
  return {
    ads: { rows: ads.n, adCost: moneyText(ads.ad_cost), creditsWaiversDiscounts: moneyText(ads.credits), netAdCost: moneyText(ads.net_ad_cost), gst: moneyText(ads.gst), totalAdsCost: moneyText(ads.total) },
    referral: { rows: referral.n, netReferralAmount: moneyText(referral.net), taxes: moneyText(referral.taxes) },
    platform: { rows: platform.n, net: moneyText(platform.net), compensation: moneyText(platform.compensation), recovery: moneyText(platform.recovery) },
  };
}

// Provisional account-level bridge: order settlement (N) + ads (H, already negative) + referral net + platform compensation / recovery.
function bridgeOf(settlement, nonOrder) {
  const total = toUnits(String(settlement)) + toUnits(String(nonOrder.ads.totalAdsCost)) + toUnits(String(nonOrder.referral.netReferralAmount)) + toUnits(String(nonOrder.platform.net));
  return {
    provisional: true,
    orderSettlement: moneyText(settlement),
    ads: nonOrder.ads.totalAdsCost,
    referralNet: nonOrder.referral.netReferralAmount,
    platformNet: nonOrder.platform.net,
    total: moneyText(fromUnits(total)),
    bankConfirmation: 'not_verified',
    note: 'Order settlement + ads cost + referral + platform compensation/recovery as reported by Meesho. Not matched to a bank statement.',
  };
}

export async function summaryReport(pool, scope) {
  const unfiltered = !scope.from && !scope.to;
  const [[orderStats, lifecycleRows], returnRow, payRow, rawRows, nonOrder] = await Promise.all([
    buildOrderStats(pool, scope),
    buildReturnStats(pool, scope),
    buildPaymentStats(pool, scope),
    unfiltered ? rawOrderRows(pool, scope.account) : Promise.resolve(null),
    scope.basis === 'payment' || unfiltered ? nonOrderTotals(pool, scope) : Promise.resolve(null),
  ]);
  const o = orderStats.rows[0];
  const r = returnRow.rows[0];
  const p = payRow.rows[0];

  const lifecycle = Object.fromEntries(LIFECYCLES.map(name => [name, 0]));
  for (const row of lifecycleRows.rows) lifecycle[row.lifecycle_status] = row.n;
  const refundMagnitude = fromUnits(-toUnits(String(p.refund_signed)));
  const netCredited = fromUnits(toUnits(String(p.gross_sale)) + toUnits(String(p.refund_signed)));

  return {
    account: scope.account,
    basis: scope.basis,
    from: scope.from,
    to: scope.to,
    cohort: {
      suborders: o.cohort_suborders,
      definition: scope.from || scope.to
        ? { order: 'suborders whose first order date is in the range', return: 'suborders with a return event dated in the range', payment: 'suborders with a posting paid in the range' }[scope.basis]
        : 'every suborder of the account',
    },
    orders: {
      rawOrderRows: rawRows,
      orderEvents: o.order_events,
      suborders: o.suborders,
      parentOrders: o.parent_orders,
      orderedUnits: o.ordered_units,
      lifecycle,
      ambiguousQuantitySuborders: o.ambiguous_quantity,
      priceFallbackSuborders: o.price_fallback,
      supplierOrderValue: moneyText(o.supplier_order_value),
    },
    returns: {
      events: r.events,
      customerReturnEvents: r.customer_events,
      courierReturnEvents: r.courier_events,
      returnedSuborders: r.returned_suborders,
      customerReturnSuborders: r.customer_suborders,
      courierReturnSuborders: r.courier_suborders,
      bothTypesSuborders: r.both_suborders,
      returnEventQty: r.return_event_qty,
      returnedUnits: r.returned_units,
      returnedWithoutOrder: r.returned_without_order,
      eligibleSaleSuborders: r.eligible,
      returnedEligibleSuborders: r.returned_eligible,
      returnRatePct: r.eligible > 0 ? Math.round((r.returned_eligible / r.eligible) * 1e6) / 1e4 : null,
      eligibleDefinition: 'suborders with an order event whose lifecycle is not Cancelled; a suborder with both return types counts once',
    },
    payments: {
      postingCount: p.posting_count,
      transactionCount: p.transaction_count,
      suborders: p.suborders,
      paidPositive: p.paid_positive,
      paidNegative: p.paid_negative,
      paidZero: p.paid_zero,
      grossSale: moneyText(p.gross_sale),
      refundSigned: moneyText(p.refund_signed),
      refundMagnitude: moneyText(refundMagnitude),
      netCredited: moneyText(netCredited),
      reportedSettlement: moneyText(p.reported_settlement),
      calculatedSettlement: moneyText(p.calculated_settlement),
      settlementResidual: moneyText(p.settlement_residual),
      residualPostings: p.residual_postings,
      components: Object.fromEntries(AMOUNTS.map(column => [column, moneyText(p[column])])),
      charges: Object.fromEntries(Object.keys(CHARGE_GROUPS).map(name => [name, moneyText(p[`charge_${name}`])])),
      adjustments: { claims: moneyText(p.claims), compensation: moneyText(p.compensation), recovery: moneyText(p.recovery) },
      signConvention: 'components are signed as exported (a charge is negative); charges are net charges (positive = charged, negative = credit)',
    },
    nonOrder,
    bridge: nonOrder ? bridgeOf(p.reported_settlement, nonOrder) : null,
    bankConfirmation: 'not_verified',
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// /suborders
// ---------------------------------------------------------------------------------------------------------------------

const SUBORDER_SORTS = {
  suborder_no: 'r.suborder_no', first_order_date: 'r.first_order_date', latest_event_date: 'r.latest_event_date', latest_return_date: 'r.latest_return_date',
  last_payment_date: 'r.last_payment_date', final_settlement: 'r.final_settlement', gross_credited_sale: 'r.gross_credited_sale',
  net_credited_sale: 'r.net_credited_sale', supplier_order_value: 'r.supplier_order_value', posting_count: 'r.posting_count',
  return_event_count: 'r.return_event_count', lifecycle_status: 'r.lifecycle_status', settlement_class: 'r.settlement_class',
  linkage_status: 'r.linkage_status', sku: 'r.sku',
};

function sortClause(query, sorts, fallbackKey, tieBreaker) {
  const key = textOf(query.sort) || fallbackKey;
  if (!Object.hasOwn(sorts, key)) throw new ReportInputError(`sort must be one of: ${Object.keys(sorts).join(', ')}`);
  return { key, order: `${sorts[key]} ${direction(query.dir)} NULLS LAST, ${tieBreaker}` };
}

const SUBORDER_TOTALS = `COUNT(*)::int AS suborders, COALESCE(SUM(r.original_qty), 0)::int AS ordered_units, COALESCE(SUM(r.returned_units), 0)::int AS returned_units,
  COALESCE(SUM(r.posting_count), 0)::int AS postings, COALESCE(SUM(r.supplier_order_value), 0) AS supplier_order_value,
  COALESCE(SUM(r.gross_credited_sale), 0) AS gross_credited_sale, COALESCE(SUM(r.signed_return_sale), 0) AS signed_return_sale,
  COALESCE(SUM(r.net_credited_sale), 0) AS net_credited_sale, COALESCE(SUM(r.final_settlement), 0) AS final_settlement`;
const shapeSuborderTotals = row => shape(row, ['supplier_order_value', 'gross_credited_sale', 'signed_return_sale', 'net_credited_sale', 'final_settlement']);

export async function listSuborders(pool, scope, filters, paging, query) {
  const sort = sortClause(query, SUBORDER_SORTS, 'first_order_date', 'r.suborder_no COLLATE "C" ASC');
  const b = scopeBuilder(scope);
  const where = suborderWhere(b, filters);
  const totalsParams = [...b.params];
  const limit = b.add(paging.pageSize);
  const offset = b.add(paging.offset);
  const [rows, totals] = await Promise.all([
    run(pool, `SELECT ${rollupSelect('r')} FROM meesho_suborder_rollup r WHERE ${where} ORDER BY ${sort.order} LIMIT ${limit} OFFSET ${offset}`, b.params),
    run(pool, `SELECT ${SUBORDER_TOTALS} FROM meesho_suborder_rollup r WHERE ${where}`, totalsParams),
  ]);
  const t = shapeSuborderTotals(totals.rows[0]);
  return {
    account: scope.account, basis: scope.basis, from: scope.from, to: scope.to,
    page: paging.page, pageSize: paging.pageSize, total: t.suborders, sort: sort.key,
    data: rows.rows.map(row => shape(row, ROLLUP_MONEY)),
    totals: t,
  };
}

export async function suborderDetail(pool, account, suborderNo) {
  if (!ID_RE.test(suborderNo)) throw new ReportInputError('suborder number is invalid');
  const p = [account, suborderNo];
  const [rollup, orderEvents, returnEvents, postings, revisions] = await Promise.all([
    run(pool, `SELECT ${rollupSelect('r')} FROM meesho_suborder_rollup r WHERE r.seller_account = $1 AND r.suborder_no = $2`, p),
    run(pool, `SELECT ${castList('e', ORDER_EVENT_COLUMNS, DATE_CAST)} FROM meesho_order_events e WHERE e.seller_account = $1 AND e.suborder_no = $2 ORDER BY e.event_date, e.event_key COLLATE "C"`, p),
    run(pool, `SELECT ${castList('e', RETURN_EVENT_COLUMNS, DATE_CAST)} FROM meesho_return_events e WHERE e.seller_account = $1 AND e.suborder_no = $2 ORDER BY e.return_created_date, e.return_event_id COLLATE "C"`, p),
    run(pool, `SELECT ${postingSelect('p')} FROM meesho_payment_postings p WHERE p.seller_account = $1 AND p.suborder_no = $2 ORDER BY p.payment_date, p.transaction_id COLLATE "C"`, p),
    run(pool, `
      SELECT COUNT(*) FILTER (WHERE entity IN ('order_event', 'return_event') AND split_part(entity_key, '|', 1) = $2)::int AS events,
             COUNT(*) FILTER (WHERE entity = 'payment_posting' AND split_part(entity_key, '|', 2) = $2)::int AS postings
      FROM meesho_source_revisions WHERE seller_account = $1`, p),
  ]);
  if (!rollup.rows.length) throw new ReportInputError('Suborder not found for this seller account', 404);
  return {
    account,
    suborderNo,
    rollup: shape(rollup.rows[0], ROLLUP_MONEY),
    orderEvents: orderEvents.rows.map(row => shape(row, ORDER_EVENT_MONEY)),
    returnEvents: returnEvents.rows,
    postings: postings.rows.map(row => shape(row, POSTING_MONEY)),
    revisions: { total: revisions.rows[0].events + revisions.rows[0].postings, ...revisions.rows[0] },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// /transactions
// ---------------------------------------------------------------------------------------------------------------------

const TRANSACTION_SORTS = {
  payment_date: 't.payment_date', transaction_id: 't.transaction_id', settlement: 'SUM(p.final_settlement_amount)', posting_count: 'COUNT(p.id)',
  gross_sale: 'SUM(p.sale_amount)',
};

export async function listTransactions(pool, scope, query, paging) {
  const sort = sortClause(query, TRANSACTION_SORTS, 'payment_date', 't.transaction_id COLLATE "C" ASC');
  const b = scopeBuilder({ ...scope, basis: 'payment' });
  const q = textOf(query.q);
  if (q && !ID_RE.test(q)) throw new ReportInputError('q is invalid');
  const window = b.range('t.payment_date');
  const where = `t.seller_account = $1 ${window ? `AND ${window}` : ''} ${q ? `AND t.transaction_id = ${b.add(q)}` : ''}`;
  const totalsParams = [...b.params];
  const limit = b.add(paging.pageSize);
  const offset = b.add(paging.offset);
  const money = ['settlement', 'gross_sale', 'refund', 'calculated_settlement', 'settlement_residual'];
  const [rows, totals] = await Promise.all([
    run(pool, `
      SELECT t.transaction_id, t.payment_date::text AS payment_date, COUNT(p.id)::int AS posting_count, COUNT(DISTINCT p.suborder_no)::int AS suborders,
             COALESCE(SUM(p.final_settlement_amount), 0) AS settlement, COALESCE(SUM(p.sale_amount), 0) AS gross_sale,
             COALESCE(SUM(p.sale_return_amount), 0) AS refund, COALESCE(SUM(p.calculated_settlement), 0) AS calculated_settlement,
             COALESCE(SUM(p.settlement_residual), 0) AS settlement_residual,
             (COUNT(*) FILTER (WHERE ABS(COALESCE(p.settlement_residual, 0)) > 0.01))::int AS residual_postings
      FROM meesho_transactions t
      LEFT JOIN meesho_payment_postings p ON p.seller_account = t.seller_account AND p.transaction_id = t.transaction_id
      WHERE ${where}
      GROUP BY t.transaction_id, t.payment_date
      ORDER BY ${sort.order} LIMIT ${limit} OFFSET ${offset}`, b.params),
    run(pool, `
      SELECT COUNT(DISTINCT t.transaction_id)::int AS transactions, COUNT(p.id)::int AS postings,
             COALESCE(SUM(p.final_settlement_amount), 0) AS settlement, COALESCE(SUM(p.sale_amount), 0) AS gross_sale,
             COALESCE(SUM(p.sale_return_amount), 0) AS refund
      FROM meesho_transactions t
      LEFT JOIN meesho_payment_postings p ON p.seller_account = t.seller_account AND p.transaction_id = t.transaction_id
      WHERE ${where}`, totalsParams),
  ]);
  const t = shape(totals.rows[0], ['settlement', 'gross_sale', 'refund']);
  return {
    account: scope.account, from: scope.from, to: scope.to, page: paging.page, pageSize: paging.pageSize, total: t.transactions, sort: sort.key,
    data: rows.rows.map(row => shape(row, money)),
    totals: t,
  };
}

export async function transactionDetail(pool, account, transactionId, paging) {
  if (!ID_RE.test(transactionId)) throw new ReportInputError('transaction id is invalid');
  const p = [account, transactionId];
  const [head, postings] = await Promise.all([
    run(pool, `
      SELECT t.transaction_id, t.payment_date::text AS payment_date, COUNT(x.id)::int AS posting_count, COUNT(DISTINCT x.suborder_no)::int AS suborders,
             COALESCE(SUM(x.final_settlement_amount), 0) AS settlement, COALESCE(SUM(x.sale_amount), 0) AS gross_sale,
             COALESCE(SUM(x.sale_return_amount), 0) AS refund, COALESCE(SUM(x.settlement_residual), 0) AS settlement_residual,
             ${AMOUNTS.map(column => `${sumOf('x', column)} AS ${column}`).join(', ')}
      FROM meesho_transactions t
      LEFT JOIN meesho_payment_postings x ON x.seller_account = t.seller_account AND x.transaction_id = t.transaction_id
      WHERE t.seller_account = $1 AND t.transaction_id = $2
      GROUP BY t.transaction_id, t.payment_date`, p),
    run(pool, `SELECT ${postingSelect('p')} FROM meesho_payment_postings p WHERE p.seller_account = $1 AND p.transaction_id = $2
               ORDER BY p.suborder_no COLLATE "C" LIMIT $3 OFFSET $4`, [...p, paging.pageSize, paging.offset]),
  ]);
  if (!head.rows.length) throw new ReportInputError('Transaction not found for this seller account', 404);
  const transaction = shape(head.rows[0], ['settlement', 'gross_sale', 'refund', 'settlement_residual', ...AMOUNTS]);
  return {
    account, transactionId, page: paging.page, pageSize: paging.pageSize, total: transaction.posting_count,
    transaction,
    postings: postings.rows.map(row => shape(row, POSTING_MONEY)),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// /non-order
// ---------------------------------------------------------------------------------------------------------------------

const NON_ORDER_ROW_CAP = 5000; // shortcut: the three lists are tiny today (hundreds of rows); the totals stay exact beyond the cap.

export async function nonOrderReport(pool, scope) {
  const list = async (table, columns, dateColumn, orderBy, money) => {
    const b = scopeBuilder(scope);
    const window = b.range(`t.${dateColumn}`);
    const { rows } = await run(pool, `SELECT ${castList('t', columns, DATE_CAST)} FROM ${table} t WHERE t.seller_account = $1 ${window ? `AND ${window}` : ''} ORDER BY ${orderBy} LIMIT ${NON_ORDER_ROW_CAP}`, b.params);
    return rows.map(row => shape(row, money));
  };
  const settlement = (() => {
    const b = scopeBuilder(scope);
    const window = b.range('p.payment_date');
    return run(pool, `SELECT COALESCE(SUM(p.final_settlement_amount), 0) AS n, COUNT(*)::int AS postings FROM meesho_payment_postings p WHERE p.seller_account = $1 ${window ? `AND ${window}` : ''}`, b.params);
  })();
  const [ads, referral, platform, totals, sett] = await Promise.all([
    list('meesho_ads_cost', ADS_COLUMNS, 'deduction_date', 't.deduction_date, t.campaign_id COLLATE "C"', ADS_MONEY),
    list('meesho_referral_payments', REFERRAL_COLUMNS, 'payment_date', 't.payment_date, t.reward_id COLLATE "C"', REFERRAL_MONEY),
    list('meesho_compensation_recovery', PLATFORM_COLUMNS, 'entry_date', 't.entry_date, t.program_name COLLATE "C"', PLATFORM_MONEY),
    nonOrderTotals(pool, scope),
    settlement,
  ]);
  return {
    account: scope.account, from: scope.from, to: scope.to,
    dateBasis: 'ads: deduction date, referral: payment date, platform: entry date',
    ads, referral, platform, totals,
    rowCap: NON_ORDER_ROW_CAP,
    bridge: bridgeOf(sett.rows[0].n, totals),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// /linkage
// ---------------------------------------------------------------------------------------------------------------------

export async function linkageReport(pool, account) {
  const p = [account];
  const [sets, periods, rejects, conflicts, legacy, residual, collisions] = await Promise.all([
    run(pool, `
      SELECT COUNT(*)::int AS union_count,
             COUNT(*) FILTER (WHERE s.has_order)::int AS orders,
             COUNT(*) FILTER (WHERE s.has_return)::int AS returns,
             COUNT(*) FILTER (WHERE s.has_payment)::int AS payment,
             COUNT(*) FILTER (WHERE s.has_order AND s.has_return)::int AS order_and_return,
             COUNT(*) FILTER (WHERE s.has_order AND s.has_payment)::int AS order_and_payment,
             COUNT(*) FILTER (WHERE s.has_return AND s.has_payment)::int AS return_and_payment,
             COUNT(*) FILTER (WHERE s.has_order AND s.has_return AND s.has_payment)::int AS all_three,
             COUNT(*) FILTER (WHERE s.has_order AND NOT s.has_return AND NOT s.has_payment)::int AS order_only,
             COUNT(*) FILTER (WHERE NOT s.has_order AND s.has_return AND NOT s.has_payment)::int AS return_only,
             COUNT(*) FILTER (WHERE NOT s.has_order AND NOT s.has_return AND s.has_payment)::int AS payment_only,
             COUNT(*) FILTER (WHERE s.has_order AND s.has_return AND NOT s.has_payment)::int AS order_return_only,
             COUNT(*) FILTER (WHERE s.has_order AND NOT s.has_return AND s.has_payment)::int AS order_payment_only,
             COUNT(*) FILTER (WHERE NOT s.has_order AND s.has_return AND s.has_payment)::int AS return_payment_only,
             COUNT(*) FILTER (WHERE s.has_order AND NOT s.has_payment AND r.lifecycle_status IS DISTINCT FROM 'Cancelled')::int AS orders_awaiting_payment,
             COUNT(*) FILTER (WHERE s.has_return AND NOT s.has_payment)::int AS returns_without_payment
      FROM meesho_suborders s LEFT JOIN meesho_suborder_rollup r ON r.seller_account = s.seller_account AND r.suborder_no = s.suborder_no
      WHERE s.seller_account = $1`, p),
    run(pool, `
      SELECT (SELECT MIN(event_date)::text FROM meesho_order_events WHERE seller_account = $1) AS orders_from,
             (SELECT MAX(event_date)::text FROM meesho_order_events WHERE seller_account = $1) AS orders_to,
             (SELECT MIN(return_created_date)::text FROM meesho_return_events WHERE seller_account = $1) AS returns_from,
             (SELECT MAX(return_created_date)::text FROM meesho_return_events WHERE seller_account = $1) AS returns_to,
             (SELECT MIN(payment_date)::text FROM meesho_payment_postings WHERE seller_account = $1) AS payment_from,
             (SELECT MAX(payment_date)::text FROM meesho_payment_postings WHERE seller_account = $1) AS payment_to`, p),
    run(pool, `
      SELECT j.dataset, r.kind, COUNT(*)::int AS n
      FROM meesho_import_rejects r JOIN meesho_import_jobs j ON j.job_id = r.job_id
      WHERE j.seller_account = $1 GROUP BY j.dataset, r.kind`, p),
    run(pool, `
      SELECT COUNT(*) FILTER (WHERE status_conflict)::int AS status_conflicts, COUNT(*) FILTER (WHERE order_ambiguous)::int AS ambiguous_orders
      FROM meesho_suborder_rollup WHERE seller_account = $1`, p),
    // The legacy table has no account: its rows can only belong to the default one.
    account === 'default'
      ? run(pool, `
        SELECT COUNT(*)::int AS rows FROM meesho_settlement_items m
        WHERE m.order_item_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM meesho_payment_postings np WHERE np.seller_account = 'default' AND np.transaction_id = m.settlement_id AND np.suborder_no = m.order_item_id)`, [])
      : Promise.resolve({ rows: [{ rows: 0 }] }),
    run(pool, `
      SELECT COUNT(*) FILTER (WHERE ABS(COALESCE(settlement_residual, 0)) > 0.01)::int AS residual_postings, COUNT(*)::int AS postings,
             COALESCE(SUM(settlement_residual), 0) AS residual_total
      FROM meesho_payment_postings WHERE seller_account = $1`, p),
    run(pool, `
      SELECT COUNT(*)::int AS n FROM (
        SELECT suborder_no FROM meesho_suborders GROUP BY suborder_no HAVING COUNT(*) > 1 AND bool_or(seller_account = $1)
      ) x`, p),
  ]);
  const s = sets.rows[0];
  const d = periods.rows[0];
  const latestStart = [d.orders_from, d.returns_from, d.payment_from].filter(Boolean).sort().at(-1) ?? null;
  const earliestEnd = [d.orders_to, d.returns_to, d.payment_to].filter(Boolean).sort()[0] ?? null;
  const bySet = {};
  for (const row of rejects.rows) (bySet[row.dataset] ??= { rejected: 0, conflict: 0, quarantine: 0 })[row.kind] = row.n;
  const rejectTotals = { rejected: 0, conflict: 0, quarantine: 0 };
  for (const counts of Object.values(bySet)) for (const kind of Object.keys(rejectTotals)) rejectTotals[kind] += counts[kind];
  return {
    account,
    sets: { orders: s.orders, returns: s.returns, payment: s.payment, union: s.union_count },
    intersections: {
      orderAndReturn: s.order_and_return, orderAndPayment: s.order_and_payment, returnAndPayment: s.return_and_payment, allThree: s.all_three,
      orderOnly: s.order_only, returnOnly: s.return_only, paymentOnly: s.payment_only,
      orderReturnOnly: s.order_return_only, orderPaymentOnly: s.order_payment_only, returnPaymentOnly: s.return_payment_only,
    },
    pending: {
      ordersAwaitingPayment: s.orders_awaiting_payment,
      paymentsAwaitingOrder: s.payment_only + s.return_payment_only,
      returnsAwaitingOrder: s.return_only + s.return_payment_only,
      returnsWithoutPayment: s.returns_without_payment,
    },
    periods: {
      orders: { from: d.orders_from, to: d.orders_to },
      returns: { from: d.returns_from, to: d.returns_to },
      payment: { from: d.payment_from, to: d.payment_to },
      commonWindow: latestStart && earliestEnd && latestStart <= earliestEnd ? { from: latestStart, to: earliestEnd } : null,
    },
    rejects: { byDataset: bySet, total: rejectTotals, note: 'Rejected, conflicting and quarantined source rows still held for download (they expire after 14 days).' },
    conflicts: { statusConflicts: conflicts.rows[0].status_conflicts, ambiguousQuantity: conflicts.rows[0].ambiguous_orders, conflictingSourceRows: rejectTotals.conflict },
    legacy: { unsupersededRows: legacy.rows[0].rows },
    paymentFormula: { postings: residual.rows[0].postings, residualPostings: residual.rows[0].residual_postings, residualTotal: moneyText(residual.rows[0].residual_total) },
    crossAccountSuborders: collisions.rows[0].n,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// /export
// ---------------------------------------------------------------------------------------------------------------------

export const EXPORT_BATCH = 5000;
// shortcut: the workbook is built in memory (exceljs-style streaming is not installed); a real account is ~0.5M cells, so a file
// over this many rows is refused with a request to narrow the filters. Raise it only with a streaming writer.
export const EXPORT_ROW_LIMIT = 250_000;

const EXPORT_SHEETS = {
  suborders: { table: 'meesho_suborder_rollup', columns: MEESHO_ROLLUP_COLUMNS, money: ROLLUP_MONEY, dates: ROLLUP_DATES, key: 'suborder_no', dateColumn: null },
  order_events: { table: 'meesho_order_events', columns: ORDER_EVENT_COLUMNS, money: ORDER_EVENT_MONEY, dates: DATE_CAST, key: 'id', dateColumn: 'event_date' },
  returns: { table: 'meesho_return_events', columns: RETURN_EVENT_COLUMNS, money: [], dates: DATE_CAST, key: 'id', dateColumn: 'return_created_date' },
  postings: { table: 'meesho_payment_postings', columns: POSTING_COLUMNS, money: POSTING_MONEY, percentages: ['product_gst_pct', 'commission_pct', 'tds_rate_pct'], dates: POSTING_TEXT_CAST, key: 'id', dateColumn: 'payment_date' },
  ads: { table: 'meesho_ads_cost', columns: ADS_COLUMNS, money: ADS_MONEY, dates: DATE_CAST, key: 'id', dateColumn: 'deduction_date' },
  referral: { table: 'meesho_referral_payments', columns: REFERRAL_COLUMNS, money: REFERRAL_MONEY, dates: DATE_CAST, key: 'id', dateColumn: 'payment_date' },
  platform: { table: 'meesho_compensation_recovery', columns: PLATFORM_COLUMNS, money: PLATFORM_MONEY, dates: DATE_CAST, key: 'id', dateColumn: 'entry_date' },
};
export const EXPORT_SHEET_NAMES = Object.freeze(Object.keys(EXPORT_SHEETS));

// Columns that are identifiers or free text always stay text cells; only these export as numbers.
const asCell = (value, isMoney) => {
  if (value === null || value === undefined) return null;
  return isMoney ? Number(value) : value;
};

/** Everything a /export request is validated against, before any query runs. */
export function parseExport(query = {}) {
  const sheet = choice(query.sheet, EXPORT_SHEET_NAMES, 'sheet');
  if (!sheet) throw new ReportInputError(`sheet must be one of: ${EXPORT_SHEET_NAMES.join(', ')}`);
  const filters = parseSuborderFilters(query);
  if (sheet !== 'suborders' && Object.values(filters).some(value => value != null)) {
    throw new ReportInputError('Only the suborders sheet takes the q, lifecycle, settlementClass, linkage, returnType, sku and transactionId filters; the other sheets filter by from / to on their own date.');
  }
  return { sheet, scope: parseScope(query), filters };
}

function exportWhere(spec, sheet, scope, filters) {
  const b = scopeBuilder(scope);
  if (sheet === 'suborders') return { b, where: suborderWhere(b, filters, 't') };
  const window = b.range(`t.${spec.dateColumn}`);
  return { b, where: `t.seller_account = $1 ${window ? `AND ${window}` : ''}` };
}

const TOTAL_COLUMNS = {
  suborders: ['supplier_order_value', 'gross_credited_sale', 'signed_return_sale', 'net_credited_sale', 'final_settlement'],
  order_events: ['listed_price', 'discounted_price'],
  returns: [],
  postings: ['sale_amount', 'sale_return_amount', 'final_settlement_amount', 'calculated_settlement', 'settlement_residual', ...AMOUNTS],
  ads: ADS_MONEY,
  referral: REFERRAL_MONEY,
  platform: PLATFORM_MONEY,
};

/** Build the workbook (data sheet + "Control totals") for one sheet of /export. Returns { buffer, rows, fileName }. */
export async function exportWorkbook(pool, { sheet, scope, filters }) {
  const spec = EXPORT_SHEETS[sheet];
  const { b, where } = exportWhere(spec, sheet, scope, filters);
  const totalColumns = TOTAL_COLUMNS[sheet];
  const aggregate = await run(pool, `
    SELECT COUNT(*)::int AS n${totalColumns.map(column => `, COALESCE(SUM(t.${column}), 0) AS ${column}`).join('')}
    FROM ${spec.table} t WHERE ${where}`, b.params);
  const control = aggregate.rows[0];
  if (control.n > EXPORT_ROW_LIMIT) {
    throw new ReportInputError(`This export has ${control.n} rows, more than the ${EXPORT_ROW_LIMIT} a workbook can hold. Narrow the date range or filters.`, 413);
  }

  const select = spec.columns.map(column => (spec.dates.has(column) ? `t.${column}::text AS ${column}` : `t.${column}`)).join(', ');
  const numeric = new Set([...spec.money, ...(spec.percentages ?? [])]);
  const aoa = [spec.columns];
  // Keyset batches (never OFFSET): each batch resumes after the last key it returned, in a stable order.
  const keyCollate = spec.key === 'suborder_no' ? ' COLLATE "C"' : '';
  let last = null;
  for (;;) {
    const batch = exportWhere(spec, sheet, scope, filters);
    const keyed = last === null ? batch.where : `${batch.where} AND t.${spec.key}${keyCollate} > ${batch.b.add(last)}`;
    const { rows } = await run(pool, `SELECT ${select} FROM ${spec.table} t WHERE ${keyed} ORDER BY t.${spec.key}${keyCollate} LIMIT ${EXPORT_BATCH}`, batch.b.params);
    for (const row of rows) aoa.push(spec.columns.map(column => asCell(row[column], numeric.has(column))));
    if (rows.length < EXPORT_BATCH) break;
    last = rows[rows.length - 1][spec.key];
  }

  const dataSheet = XLSX.utils.aoa_to_sheet(aoa);
  const controlRows = [
    ['Meesho export control totals'],
    ['Sheet', sheet],
    ['Seller account', scope.account],
    ['Date basis', sheet === 'suborders' ? scope.basis : spec.dateColumn],
    ['From', scope.from ?? 'all'],
    ['To', scope.to ?? 'all'],
    ['Rows', control.n],
    ...Object.entries(filters).filter(([, value]) => value != null).map(([name, value]) => [`Filter ${name}`, Array.isArray(value) ? value.join(',') : value]),
    [],
    ['Amount', 'Total (exact)'],
    ...totalColumns.map(column => [column, moneyText(control[column])]),
  ];
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, dataSheet, sheet);
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(controlRows), 'Control totals');
  return {
    buffer: XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }),
    rows: control.n,
    fileName: `meesho_${sheet}_${scope.account}_${new Date().toISOString().slice(0, 10)}.xlsx`,
  };
}

