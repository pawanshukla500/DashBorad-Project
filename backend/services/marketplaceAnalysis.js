// Marketplace Analysis — analysis engine for imported marketplace reports.
//
// Any marketplace export (sales, returns, settlement, ads, inventory, traffic)
// is stored as-is and analysed here. Columns are recognised by deterministic
// header aliases (no fuzzy guessing); a metric whose column is missing is
// simply not computed, and the report says so instead of inventing a value.
//
// Pure functions only (no database access) so every rule is unit-tested.
import { normalizeSqlDate } from '../utils/dateNormalizer.js';
import { optionalNumber } from '../utils/valueParsers.js';

export const REPORT_TYPES = {
  sales: 'Sales / orders',
  returns: 'Returns',
  settlement: 'Settlement / payments',
  ads: 'Advertising',
  inventory: 'Inventory',
  traffic: 'Traffic / conversion',
  other: 'Other',
};

export const MARKETPLACE_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,39}$/;
export const ACCOUNT_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
export const MAX_REPORT_ROWS = 100_000;
export const MAX_REPORT_COLUMNS = 200;
const MAX_CELL_LENGTH = 500;
const MAX_SEARCH_TEXT_LENGTH = 2_000;

// Thresholds behind every insight. Exposed so the UI can show the rule.
export const THRESHOLDS = {
  returnRateWarning: 0.2,
  returnRateCritical: 0.3,
  skuReturnRate: 0.35,
  skuReturnMinUnits: 5,
  concentrationTopN: 5,
  concentrationShare: 0.6,
  trendDecline: -0.15,
  trendGrowth: 0.2,
  feeRateWarning: 0.3,
  feeRateCritical: 0.4,
  realisationWarning: 0.65,
  acosWarning: 0.3,
  acosCritical: 0.5,
  ctrLow: 0.003,
  deadStockMinUnits: 10,
  stockCoverDays: 7,
  reasonShare: 0.3,
};

/** Lower-case, punctuation-free header text used for alias matching. */
export function normalizeHeader(header) {
  return String(header ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// Canonical field → accepted header names, most specific first. A header is
// used for at most one field; fields are matched in FIELD_ORDER.
export const FIELD_ALIASES = {
  date: ['order date', 'order created date', 'order created on', 'ordered on', 'purchase date', 'invoice date',
    'transaction date', 'posted date', 'payment date', 'settlement date', 'return date', 'return created date',
    'created on', 'created at', 'date', 'day', 'month'],
  order_id: ['order item id', 'order line id', 'sub order no', 'suborder no', 'order id', 'amazon order id',
    'order number', 'order no', 'store order id'],
  sku: ['vb export sku', 'seller sku code', 'seller sku', 'merchant sku', 'msku', 'sku code', 'sku id', 'sku',
    'style id', 'fsn', 'asin', 'product id', 'item id'],
  product: ['product title', 'product name', 'item name', 'style name', 'title', 'product', 'description'],
  category: ['vb export category', 'product category', 'category', 'sub category', 'article type', 'vertical'],
  quantity: ['units sold', 'ordered units', 'quantity sold', 'item quantity', 'quantity', 'qty', 'units'],
  revenue: ['final invoice amount', 'ordered product sales', 'gross sales', 'net sales', 'total sales',
    'sale amount', 'sales amount', 'invoice amount', 'order value', 'gmv', 'revenue', 'sales', 'item price',
    'selling price'],
  returns_qty: ['returned units', 'units returned', 'return quantity', 'return qty', 'returns'],
  refund: ['refund amount', 'refunded amount', 'return amount', 'refund'],
  fees: ['total marketplace fee', 'marketplace fee', 'total fees', 'selling fees', 'commission amount',
    'commission', 'fba fees', 'fee amount', 'fees'],
  settlement: ['net settlement', 'bank settlement', 'settlement amount', 'amount received', 'net payout',
    'net amount', 'payout', 'settlement'],
  ad_spend: ['ad spend', 'ads spend', 'total spend', 'spend', 'cost'],
  ad_sales: ['7 day total sales', 'attributed sales', 'ad sales', 'sales from ads', 'direct sales'],
  impressions: ['impressions', 'views', 'page views'],
  clicks: ['clicks'],
  stock: ['fulfillable quantity', 'sellable quantity', 'available quantity', 'stock on hand', 'on hand',
    'inventory', 'available', 'stock'],
  status: ['order status', 'item status', 'return status', 'status'],
  return_reason: ['customer return reason', 'return reason', 'return sub reason', 'reason'],
  state: ['delivery state', 'shipping state', 'ship state', 'customer state', 'state'],
};

export const FIELD_LABELS = {
  date: 'Date', order_id: 'Order ID', sku: 'SKU', product: 'Product', category: 'Category',
  quantity: 'Units', revenue: 'Revenue', returns_qty: 'Returned units', refund: 'Refund',
  fees: 'Fees', settlement: 'Settlement', ad_spend: 'Ad spend', ad_sales: 'Ad sales',
  impressions: 'Impressions', clicks: 'Clicks', stock: 'Stock', status: 'Status',
  return_reason: 'Return reason', state: 'State',
};

// Specific fields first so e.g. "Return Date" is the date column of a returns
// file and "Sales" is not taken before "Ad Sales".
const FIELD_ORDER = ['order_id', 'sku', 'product', 'category', 'ad_sales', 'ad_spend', 'returns_qty', 'refund',
  'fees', 'settlement', 'revenue', 'quantity', 'stock', 'impressions', 'clicks', 'return_reason', 'status',
  'state', 'date'];

/** Map canonical fields to the file's own header names. */
export function detectMapping(headers = []) {
  const byNormal = new Map();
  for (const header of headers) {
    const key = normalizeHeader(header);
    if (key && !byNormal.has(key)) byNormal.set(key, header);
  }
  const used = new Set();
  const mapping = {};
  for (const field of FIELD_ORDER) {
    for (const alias of FIELD_ALIASES[field]) {
      const header = byNormal.get(alias);
      if (header !== undefined && !used.has(header)) {
        mapping[field] = header;
        used.add(header);
        break;
      }
    }
  }
  return mapping;
}

// SheetJS builds spreadsheet date cells at local midnight, so the calendar
// date is in the local parts (UTC parts are the previous day east of UTC).
// Rounded to the minute because Excel serials carry float noise.
function localDateString(value) {
  if (Number.isNaN(value.getTime())) return '';
  const d = new Date(Math.round(value.getTime() / 60_000) * 60_000);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function cellText(value) {
  if (value == null) return '';
  if (value instanceof Date) return localDateString(value);
  return String(value).trim().slice(0, MAX_CELL_LENGTH);
}

/**
 * Turn parsed spreadsheet rows into stored rows: string cells capped in length,
 * plus a lower-case search string for the library search.
 */
export function prepareStoredRows(rows, headers) {
  return rows.map((row, index) => {
    const data = {};
    const parts = [];
    for (const header of headers) {
      const text = cellText(row[header]);
      data[header] = text;
      if (text) parts.push(text);
    }
    return {
      rowNo: index + 1,
      data,
      searchText: parts.join(' | ').toLowerCase().slice(0, MAX_SEARCH_TEXT_LENGTH),
    };
  });
}

function num(row, mapping, field) {
  const header = mapping[field];
  if (header === undefined) return null;
  return optionalNumber(row[header]);
}

function text(row, mapping, field) {
  const header = mapping[field];
  if (header === undefined) return '';
  return cellText(row[header]);
}

function dateOf(row, mapping) {
  const header = mapping.date;
  if (header === undefined) return null;
  const value = row[header];
  if (value == null || value === '') return null;
  if (value instanceof Date) return localDateString(value) || null;
  // "Mar 2026" / "2026-03" month columns.
  const monthOnly = String(value).trim().match(/^(\d{4})-(\d{1,2})$/);
  if (monthOnly) return `${monthOnly[1]}-${monthOnly[2].padStart(2, '0')}-01`;
  try {
    return normalizeSqlDate(value);
  } catch {
    return null;
  }
}

const RETURN_STATUS = /(return|rto|refund|cancel)/i;

function bump(map, key, init) {
  let entry = map.get(key);
  if (!entry) {
    entry = init();
    map.set(key, entry);
  }
  return entry;
}

function ratio(part, whole) {
  return whole > 0 ? part / whole : null;
}

function round(value, digits = 2) {
  if (value == null || !Number.isFinite(value)) return null;
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function daysBetween(a, b) {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

/**
 * Analyse one report. Returns { summary, insights, actionPlan }.
 * `summary` is what the UI charts; `insights` carry a recommendation and
 * concrete actions; `actionPlan` groups those actions by horizon.
 */
export function analyzeReport({ rows = [], mapping = {}, reportType = 'other', marketplace = '' } = {}) {
  const has = field => mapping[field] !== undefined;
  const isReturnsFile = reportType === 'returns';
  const totals = {
    revenue: 0, quantity: 0, returnsQty: 0, refund: 0, fees: 0, settlement: 0,
    adSpend: 0, adSales: 0, impressions: 0, clicks: 0, stock: 0,
  };
  const orderIds = new Set();
  const bySku = new Map();
  const byPeriodDay = new Map();
  const byCategory = new Map();
  const byReason = new Map();
  const byState = new Map();
  let minDate = null;
  let maxDate = null;
  let negativeSettlementRows = 0;
  let statusReturnRows = 0;
  let dated = 0;

  for (const row of rows) {
    const revenue = num(row, mapping, 'revenue') ?? 0;
    const quantityRaw = num(row, mapping, 'quantity');
    const quantity = quantityRaw ?? (has('quantity') ? 0 : 1);
    let returnsQty = num(row, mapping, 'returns_qty') ?? 0;
    const status = text(row, mapping, 'status');
    if (!has('returns_qty') && status && RETURN_STATUS.test(status)) {
      statusReturnRows += 1;
      returnsQty = quantity;
    }
    if (isReturnsFile) returnsQty = quantity;
    const refund = Math.abs(num(row, mapping, 'refund') ?? 0);
    const fees = Math.abs(num(row, mapping, 'fees') ?? 0);
    const settlement = num(row, mapping, 'settlement') ?? 0;
    if (has('settlement') && settlement < 0) negativeSettlementRows += 1;

    totals.revenue += revenue;
    totals.quantity += isReturnsFile ? 0 : quantity;
    totals.returnsQty += returnsQty;
    totals.refund += refund;
    totals.fees += fees;
    totals.settlement += settlement;
    totals.adSpend += Math.abs(num(row, mapping, 'ad_spend') ?? 0);
    totals.adSales += num(row, mapping, 'ad_sales') ?? 0;
    totals.impressions += num(row, mapping, 'impressions') ?? 0;
    totals.clicks += num(row, mapping, 'clicks') ?? 0;
    const stock = num(row, mapping, 'stock');
    if (stock != null) totals.stock += stock;

    const orderId = text(row, mapping, 'order_id');
    if (orderId) orderIds.add(orderId);

    const sku = text(row, mapping, 'sku');
    if (sku) {
      const entry = bump(bySku, sku, () => ({
        sku, product: '', category: '', revenue: 0, quantity: 0, returns: 0, refund: 0, stock: null, adSpend: 0, adSales: 0,
      }));
      entry.product ||= text(row, mapping, 'product');
      entry.category ||= text(row, mapping, 'category');
      entry.revenue += revenue;
      entry.quantity += isReturnsFile ? 0 : quantity;
      entry.returns += returnsQty;
      entry.refund += refund;
      entry.adSpend += Math.abs(num(row, mapping, 'ad_spend') ?? 0);
      entry.adSales += num(row, mapping, 'ad_sales') ?? 0;
      if (stock != null) entry.stock = (entry.stock ?? 0) + stock;
    }

    const category = text(row, mapping, 'category');
    if (has('category')) {
      const entry = bump(byCategory, category || 'Uncategorized', () => ({ category: category || 'Uncategorized', revenue: 0, quantity: 0, returns: 0 }));
      entry.revenue += revenue;
      entry.quantity += isReturnsFile ? 0 : quantity;
      entry.returns += returnsQty;
    }

    const reason = text(row, mapping, 'return_reason');
    if (reason && (isReturnsFile || returnsQty > 0)) {
      bump(byReason, reason, () => ({ reason, count: 0 })).count += Math.max(1, returnsQty);
    }

    const state = text(row, mapping, 'state');
    if (state) {
      const entry = bump(byState, state, () => ({ state, revenue: 0, quantity: 0, returns: 0 }));
      entry.revenue += revenue;
      entry.quantity += isReturnsFile ? 0 : quantity;
      entry.returns += returnsQty;
    }

    const date = dateOf(row, mapping);
    if (date) {
      dated += 1;
      if (!minDate || date < minDate) minDate = date;
      if (!maxDate || date > maxDate) maxDate = date;
      const entry = bump(byPeriodDay, date, () => ({ revenue: 0, quantity: 0, returns: 0, settlement: 0, adSpend: 0 }));
      entry.revenue += revenue;
      entry.quantity += isReturnsFile ? 0 : quantity;
      entry.returns += returnsQty;
      entry.settlement += settlement;
      entry.adSpend += Math.abs(num(row, mapping, 'ad_spend') ?? 0);
    }
  }

  // Daily buckets for short reports, monthly otherwise.
  const spanDays = minDate && maxDate ? daysBetween(minDate, maxDate) : 0;
  const granularity = spanDays <= 62 ? 'day' : 'month';
  const trendMap = new Map();
  for (const [day, value] of byPeriodDay) {
    const key = granularity === 'day' ? day : day.slice(0, 7);
    const entry = bump(trendMap, key, () => ({ period: key, revenue: 0, quantity: 0, returns: 0, settlement: 0, adSpend: 0 }));
    for (const metric of ['revenue', 'quantity', 'returns', 'settlement', 'adSpend']) entry[metric] += value[metric];
  }
  const trend = [...trendMap.values()]
    .sort((a, b) => a.period.localeCompare(b.period))
    .map(p => ({ ...p, revenue: round(p.revenue), settlement: round(p.settlement), adSpend: round(p.adSpend) }));

  const skus = [...bySku.values()];
  const revenueBase = totals.revenue > 0 ? totals.revenue : 0;
  const topSkus = skus
    .sort((a, b) => (b.revenue - a.revenue) || (b.quantity - a.quantity) || (b.returns - a.returns))
    .slice(0, 25)
    .map(s => ({
      ...s,
      revenue: round(s.revenue),
      refund: round(s.refund),
      adSpend: round(s.adSpend),
      adSales: round(s.adSales),
      share: round(ratio(s.revenue, revenueBase), 4),
      returnRate: isReturnsFile ? null : round(ratio(s.returns, s.quantity), 4),
    }));

  const ratios = {
    returnRate: isReturnsFile ? null
      : has('returns_qty') || statusReturnRows > 0 ? round(ratio(totals.returnsQty, totals.quantity), 4)
        : has('refund') && has('revenue') ? round(ratio(totals.refund, totals.revenue), 4) : null,
    feeRate: has('fees') && has('revenue') ? round(ratio(totals.fees, totals.revenue), 4) : null,
    realisation: has('settlement') && has('revenue') ? round(ratio(totals.settlement, totals.revenue), 4) : null,
    acos: has('ad_spend') && has('ad_sales') ? round(ratio(totals.adSpend, totals.adSales), 4) : null,
    roas: has('ad_spend') && has('ad_sales') ? round(ratio(totals.adSales, totals.adSpend), 2) : null,
    ctr: has('clicks') && has('impressions') ? round(ratio(totals.clicks, totals.impressions), 5) : null,
    avgOrderValue: has('revenue') && orderIds.size > 0 ? round(totals.revenue / orderIds.size) : null,
  };

  const summary = {
    marketplace,
    reportType,
    rows: rows.length,
    datedRows: dated,
    periodStart: minDate,
    periodEnd: maxDate,
    granularity,
    mappedFields: Object.keys(mapping),
    totals: {
      revenue: round(totals.revenue),
      quantity: round(totals.quantity, 0),
      orders: orderIds.size || null,
      returnsQty: round(totals.returnsQty, 0),
      refund: round(totals.refund),
      fees: round(totals.fees),
      settlement: round(totals.settlement),
      adSpend: round(totals.adSpend),
      adSales: round(totals.adSales),
      impressions: round(totals.impressions, 0),
      clicks: round(totals.clicks, 0),
      stock: has('stock') ? round(totals.stock, 0) : null,
      skus: bySku.size,
      negativeSettlementRows,
    },
    ratios,
    trend,
    topSkus,
    categories: [...byCategory.values()]
      .sort((a, b) => b.revenue - a.revenue || b.quantity - a.quantity || b.returns - a.returns)
      .slice(0, 20)
      .map(c => ({ ...c, revenue: round(c.revenue), share: round(ratio(c.revenue, revenueBase), 4) })),
    returnReasons: [...byReason.values()].sort((a, b) => b.count - a.count).slice(0, 12),
    states: [...byState.values()]
      .sort((a, b) => b.revenue - a.revenue || b.quantity - a.quantity)
      .slice(0, 12)
      .map(s => ({ ...s, revenue: round(s.revenue) })),
  };

  const insights = buildInsights(summary, { has, skus, spanDays });
  return { summary, insights, actionPlan: buildActionPlan(insights) };
}

const SEVERITY_RANK = { critical: 0, warning: 1, opportunity: 2, info: 3 };
const HORIZON_ORDER = ['now', 'week', 'month'];

function pct(value, digits = 1) {
  return value == null ? '—' : `${(value * 100).toFixed(digits)}%`;
}

function inr(value) {
  return `₹${Math.round(value || 0).toLocaleString('en-IN')}`;
}

function buildInsights(summary, { has, skus, spanDays }) {
  const out = [];
  const { ratios, totals, trend } = summary;
  const t = THRESHOLDS;

  // Return rate across the report.
  if (ratios.returnRate != null && ratios.returnRate >= t.returnRateWarning) {
    const critical = ratios.returnRate >= t.returnRateCritical;
    out.push({
      id: 'return-rate',
      severity: critical ? 'critical' : 'warning',
      title: `Return rate is ${pct(ratios.returnRate)}`,
      detail: `${totals.returnsQty.toLocaleString('en-IN')} of ${totals.quantity.toLocaleString('en-IN')} units came back. Above ${pct(t.returnRateWarning, 0)} every return wipes out the margin of several sales.`,
      metric: { label: 'Return rate', value: ratios.returnRate, format: 'percent' },
      recommendation: 'Find the SKUs and reasons driving returns and fix the listing, size chart or quality issue behind them.',
      actions: [
        { step: 'Pull the top returned SKUs below and check their size charts, images and descriptions against the product.', horizon: 'now' },
        { step: 'Send the worst SKUs for a QC re-inspection of current stock before the next dispatch.', horizon: 'week' },
        { step: 'Track the return rate weekly; pause ads on SKUs that stay above the threshold.', horizon: 'month' },
      ],
    });
  }

  // SKU-level return hotspots.
  const hotspots = skus
    .filter(s => s.quantity >= t.skuReturnMinUnits && s.returns / s.quantity >= t.skuReturnRate)
    .sort((a, b) => b.returns - a.returns)
    .slice(0, 5);
  if (hotspots.length) {
    out.push({
      id: 'return-hotspots',
      severity: 'warning',
      title: `${hotspots.length} SKU${hotspots.length > 1 ? 's' : ''} return more than ${pct(t.skuReturnRate, 0)} of units`,
      detail: hotspots.map(s => `${s.sku} (${pct(s.returns / s.quantity, 0)} of ${s.quantity})`).join(', '),
      metric: { label: 'SKUs flagged', value: hotspots.length, format: 'count' },
      recommendation: 'Treat these SKUs individually: correct the listing or delist until the cause is fixed.',
      skus: hotspots.map(s => s.sku),
      actions: [
        { step: `Review listings for ${hotspots.slice(0, 3).map(s => s.sku).join(', ')} (size chart, colour accuracy, fabric description).`, horizon: 'now' },
        { step: 'Inspect returned units of these SKUs and record the defect type.', horizon: 'week' },
      ],
    });
  }

  // Dominant return reason.
  const reasonTotal = summary.returnReasons.reduce((sum, r) => sum + r.count, 0);
  const topReason = summary.returnReasons[0];
  if (topReason && reasonTotal >= 10 && topReason.count / reasonTotal >= t.reasonShare) {
    const r = topReason.reason.toLowerCase();
    const fix = /size|fit|small|large|tight|loose/.test(r) ? 'Update the size chart with garment measurements and add a fit note on the listing.'
      : /quality|damag|defect|torn|stain/.test(r) ? 'Tighten pre-dispatch QC and improve packaging for this product line.'
        : /colou?r|image|different|not as|wrong/.test(r) ? 'Re-shoot product images in natural light and correct the colour/description.'
          : 'Address this reason at the source with the listing or operations team.';
    out.push({
      id: 'return-reason',
      severity: 'warning',
      title: `"${topReason.reason}" drives ${pct(topReason.count / reasonTotal, 0)} of returns`,
      detail: `${topReason.count} of ${reasonTotal} returns cite this reason.`,
      metric: { label: 'Share of returns', value: topReason.count / reasonTotal, format: 'percent' },
      recommendation: fix,
      actions: [{ step: fix, horizon: 'week' }],
    });
  }

  // Revenue concentration.
  if (has('revenue') && totals.revenue > 0 && skus.length > t.concentrationTopN) {
    const top = [...skus].sort((a, b) => b.revenue - a.revenue).slice(0, t.concentrationTopN);
    const share = top.reduce((sum, s) => sum + s.revenue, 0) / totals.revenue;
    if (share >= t.concentrationShare) {
      out.push({
        id: 'concentration',
        severity: 'warning',
        title: `Top ${t.concentrationTopN} SKUs make ${pct(share, 0)} of revenue`,
        detail: `A stock-out, listing block or price war on ${top[0].sku} alone would hit ${pct(top[0].revenue / totals.revenue, 0)} of sales.`,
        metric: { label: 'Top-5 share', value: share, format: 'percent' },
        recommendation: 'Protect the hero SKUs and grow the next tier so revenue does not depend on a handful of listings.',
        actions: [
          { step: `Check stock cover for ${top.slice(0, 3).map(s => s.sku).join(', ')} and keep at least 2 weeks of inventory.`, horizon: 'now' },
          { step: 'Pick 5–10 mid-tier SKUs and give them ads budget and better images.', horizon: 'month' },
        ],
      });
    }
  }

  // Trend: last complete period vs the one before.
  if (trend.length >= 3 && has('revenue')) {
    const last = trend[trend.length - 2];
    const prev = trend[trend.length - 3];
    const change = prev.revenue > 0 ? (last.revenue - prev.revenue) / prev.revenue : null;
    if (change != null && change <= t.trendDecline) {
      out.push({
        id: 'trend-decline',
        severity: 'warning',
        title: `Revenue fell ${pct(Math.abs(change), 0)} (${prev.period} → ${last.period})`,
        detail: `${inr(prev.revenue)} → ${inr(last.revenue)}. The latest period (${trend[trend.length - 1].period}) may still be incomplete and is not compared.`,
        metric: { label: 'Period change', value: change, format: 'percent' },
        recommendation: 'Check stock-outs, price changes, listing suppressions and competitor pricing on the top SKUs for that period.',
        actions: [
          { step: 'Compare the top 10 SKUs between the two periods to find which ones dropped.', horizon: 'now' },
          { step: 'Fix any stock-out or suppressed listing; review price against competitors.', horizon: 'week' },
        ],
      });
    } else if (change != null && change >= t.trendGrowth) {
      out.push({
        id: 'trend-growth',
        severity: 'opportunity',
        title: `Revenue grew ${pct(change, 0)} (${prev.period} → ${last.period})`,
        detail: `${inr(prev.revenue)} → ${inr(last.revenue)}.`,
        metric: { label: 'Period change', value: change, format: 'percent' },
        recommendation: 'Make sure inventory keeps up with demand and double down on what drove the growth.',
        actions: [
          { step: 'Raise replenishment for the growing SKUs before they stock out.', horizon: 'week' },
          { step: 'Shift ads budget toward the SKUs and categories that grew.', horizon: 'month' },
        ],
      });
    }
  }

  // Fee burden.
  if (ratios.feeRate != null && ratios.feeRate >= t.feeRateWarning) {
    out.push({
      id: 'fee-burden',
      severity: ratios.feeRate >= t.feeRateCritical ? 'critical' : 'warning',
      title: `Marketplace fees take ${pct(ratios.feeRate)} of revenue`,
      detail: `${inr(totals.fees)} in fees on ${inr(totals.revenue)} of sales.`,
      metric: { label: 'Fee rate', value: ratios.feeRate, format: 'percent' },
      recommendation: 'Audit fees against the rate card and re-price SKUs whose margin no longer covers the fee load.',
      actions: [
        { step: 'Run Payment Check → Rate Audit for this marketplace to find over-charged orders and raise disputes.', horizon: 'week' },
        { step: 'Move low-price SKUs to a price band with a lower fixed/closing fee, or bundle them.', horizon: 'month' },
      ],
    });
  }

  // Settlement realisation.
  if (ratios.realisation != null && ratios.realisation < t.realisationWarning && totals.revenue > 0) {
    out.push({
      id: 'realisation',
      severity: 'warning',
      title: `Only ${pct(ratios.realisation)} of sales value reached the bank`,
      detail: `${inr(totals.settlement)} settled against ${inr(totals.revenue)} of sales${totals.negativeSettlementRows ? `; ${totals.negativeSettlementRows} rows were clawbacks` : ''}.`,
      metric: { label: 'Realisation', value: ratios.realisation, format: 'percent' },
      recommendation: 'Reconcile the gap: unsettled orders, return deductions and fees should explain every rupee.',
      actions: [
        { step: 'Open Outstanding Payments for this marketplace and chase orders past their payment cycle.', horizon: 'now' },
        { step: 'Dispute clawbacks that do not match an actual return.', horizon: 'week' },
      ],
    });
  } else if (totals.negativeSettlementRows > 0) {
    out.push({
      id: 'clawbacks',
      severity: 'info',
      title: `${totals.negativeSettlementRows} negative settlement rows`,
      detail: 'Each is money taken back by the marketplace (returns, penalties or reversals).',
      metric: { label: 'Clawback rows', value: totals.negativeSettlementRows, format: 'count' },
      recommendation: 'Check each clawback has a matching return or a valid reason; dispute the rest.',
      actions: [{ step: 'Review the negative rows in the data table below and raise disputes where unjustified.', horizon: 'week' }],
    });
  }

  // Advertising efficiency.
  if (ratios.acos != null && ratios.acos >= t.acosWarning) {
    const wasteful = skus
      .filter(s => s.adSpend > 0 && (s.adSales <= 0 || s.adSpend / s.adSales >= t.acosCritical))
      .sort((a, b) => b.adSpend - a.adSpend)
      .slice(0, 5);
    out.push({
      id: 'acos',
      severity: ratios.acos >= t.acosCritical ? 'critical' : 'warning',
      title: `Ad cost is ${pct(ratios.acos)} of ad sales (ROAS ${ratios.roas ?? '—'})`,
      detail: `${inr(totals.adSpend)} spent for ${inr(totals.adSales)} of attributed sales.${wasteful.length ? ` Highest-cost SKUs: ${wasteful.map(s => s.sku).join(', ')}.` : ''}`,
      metric: { label: 'ACoS', value: ratios.acos, format: 'percent' },
      recommendation: 'Cut spend that does not convert and move budget to SKUs with proven ROAS.',
      actions: [
        { step: 'Pause or lower bids on campaigns/SKUs with spend but no sales in this period.', horizon: 'now' },
        { step: 'Add negative keywords for irrelevant search terms.', horizon: 'week' },
        { step: 'Set a target ACoS per category and review it weekly.', horizon: 'month' },
      ],
    });
  }
  if (ratios.ctr != null && totals.impressions >= 1_000 && ratios.ctr < t.ctrLow) {
    out.push({
      id: 'ctr',
      severity: 'warning',
      title: `Click-through rate is ${pct(ratios.ctr, 2)}`,
      detail: `${totals.clicks.toLocaleString('en-IN')} clicks from ${totals.impressions.toLocaleString('en-IN')} impressions.`,
      metric: { label: 'CTR', value: ratios.ctr, format: 'percent' },
      recommendation: 'Shoppers see the listing but do not click: improve the main image, title and price display.',
      actions: [{ step: 'A/B test a new main image and a clearer title on the top 5 impression SKUs.', horizon: 'week' }],
    });
  }

  // Inventory: dead stock and stock-out risk.
  if (has('stock')) {
    const dead = skus.filter(s => (s.stock ?? 0) >= t.deadStockMinUnits && s.quantity === 0 && has('quantity'));
    if (dead.length) {
      const units = dead.reduce((sum, s) => sum + (s.stock ?? 0), 0);
      out.push({
        id: 'dead-stock',
        severity: 'warning',
        title: `${dead.length} SKUs hold ${units.toLocaleString('en-IN')} units with no sales`,
        detail: dead.slice(0, 6).map(s => s.sku).join(', ') + (dead.length > 6 ? '…' : ''),
        metric: { label: 'Dead-stock SKUs', value: dead.length, format: 'count' },
        recommendation: 'Free up working capital and storage fees: discount, bundle or recall the slow movers.',
        actions: [
          { step: 'Run a discount or bundle offer on the dead-stock SKUs.', horizon: 'week' },
          { step: 'Recall or liquidate what still has not sold after 30 days to stop storage fees.', horizon: 'month' },
        ],
      });
    }
    const days = Math.max(1, spanDays + 1);
    const atRisk = skus
      .filter(s => s.stock != null && s.quantity > 0 && s.stock < (s.quantity / days) * t.stockCoverDays)
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 8);
    if (atRisk.length && has('quantity')) {
      out.push({
        id: 'stock-out-risk',
        severity: 'critical',
        title: `${atRisk.length} selling SKUs have under ${t.stockCoverDays} days of stock`,
        detail: atRisk.map(s => s.sku).join(', '),
        metric: { label: 'SKUs at risk', value: atRisk.length, format: 'count' },
        recommendation: 'Replenish now: a stock-out loses the sales and the search rank built for the listing.',
        actions: [{ step: `Create replenishment for ${atRisk.slice(0, 4).map(s => s.sku).join(', ')} today.`, horizon: 'now' }],
      });
    }
  }

  // What the file could not tell us.
  const missing = [];
  if (!has('date')) missing.push('a date column (trend and period comparison)');
  if (!has('sku')) missing.push('a SKU column (product-level insights)');
  if (summary.reportType === 'sales' && !has('revenue')) missing.push('a revenue/amount column');
  if (missing.length) {
    out.push({
      id: 'data-coverage',
      severity: 'info',
      title: 'Some analysis was skipped',
      detail: `The file has no recognised ${missing.join(', ')}.`,
      metric: null,
      recommendation: 'Rename the column to one of the accepted names (see "Recognised columns") and re-import for the full analysis.',
      actions: [],
    });
  }

  return out.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
}

/** Group every insight's actions by horizon, most severe first, de-duplicated. */
export function buildActionPlan(insights) {
  const plan = { now: [], week: [], month: [] };
  const seen = new Set();
  const ordered = [...insights].sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
  for (const insight of ordered) {
    for (const action of insight.actions || []) {
      const horizon = HORIZON_ORDER.includes(action.horizon) ? action.horizon : 'month';
      const key = action.step.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      plan[horizon].push({ step: action.step, severity: insight.severity, source: insight.id, title: insight.title });
    }
  }
  return plan;
}

/**
 * Portfolio view across stored reports: the latest report of each
 * marketplace × type, compared with each other.
 * `reports` rows: { id, marketplace, report_type, title, summary, insights, uploaded_at }.
 */
export function buildPortfolioOverview(reports = []) {
  const latest = new Map();
  for (const report of reports) {
    const key = `${report.marketplace}|${report.report_type}`;
    const current = latest.get(key);
    if (!current || String(report.uploaded_at) > String(current.uploaded_at)) latest.set(key, report);
  }
  const byMarketplace = new Map();
  for (const report of latest.values()) {
    const s = report.summary || {};
    const entry = bump(byMarketplace, report.marketplace, () => ({
      marketplace: report.marketplace, reports: 0, revenue: 0, quantity: 0, returnsQty: 0,
      fees: 0, adSpend: 0, adSales: 0, returnRate: null, feeRate: null, acos: null,
      criticalInsights: 0, latestUpload: null,
    }));
    entry.reports += 1;
    entry.revenue += s.totals?.revenue || 0;
    entry.quantity += s.totals?.quantity || 0;
    entry.returnsQty += s.totals?.returnsQty || 0;
    entry.fees += s.totals?.fees || 0;
    entry.adSpend += s.totals?.adSpend || 0;
    entry.adSales += s.totals?.adSales || 0;
    entry.criticalInsights += (report.insights || []).filter(i => i.severity === 'critical').length;
    if (!entry.latestUpload || String(report.uploaded_at) > String(entry.latestUpload)) entry.latestUpload = report.uploaded_at;
  }
  const marketplaces = [...byMarketplace.values()].map(m => ({
    ...m,
    revenue: round(m.revenue),
    fees: round(m.fees),
    adSpend: round(m.adSpend),
    adSales: round(m.adSales),
    returnRate: round(ratio(m.returnsQty, m.quantity), 4),
    feeRate: m.fees > 0 ? round(ratio(m.fees, m.revenue), 4) : null,
    acos: m.adSpend > 0 ? round(ratio(m.adSpend, m.adSales), 4) : null,
  })).sort((a, b) => b.revenue - a.revenue);

  const totalQty = marketplaces.reduce((s, m) => s + m.quantity, 0);
  const totalReturns = marketplaces.reduce((s, m) => s + m.returnsQty, 0);
  const portfolioReturnRate = ratio(totalReturns, totalQty);
  const insights = [];
  if (portfolioReturnRate != null) {
    for (const m of marketplaces) {
      if (m.returnRate != null && m.quantity >= 20 && m.returnRate >= Math.max(THRESHOLDS.returnRateWarning, portfolioReturnRate * 1.5)) {
        insights.push({
          id: `portfolio-returns-${m.marketplace}`,
          severity: 'warning',
          title: `${m.marketplace} returns ${pct(m.returnRate)} vs ${pct(portfolioReturnRate)} across marketplaces`,
          detail: 'The same catalogue returns far more on this marketplace: check its size chart mapping, listing content and courier partner.',
          recommendation: `Compare the ${m.marketplace} listing of your top returned SKUs with the same SKU on your best marketplace.`,
          actions: [{ step: `Audit ${m.marketplace} listings of the top returned SKUs against your best-performing marketplace.`, horizon: 'week' }],
        });
      }
    }
  }
  const feeRated = marketplaces.filter(m => m.feeRate != null && m.revenue > 0);
  if (feeRated.length >= 2) {
    const sorted = [...feeRated].sort((a, b) => a.feeRate - b.feeRate);
    const cheapest = sorted[0];
    const dearest = sorted[sorted.length - 1];
    if (dearest.feeRate - cheapest.feeRate >= 0.1) {
      insights.push({
        id: 'portfolio-fees',
        severity: 'opportunity',
        title: `Fees: ${dearest.marketplace} ${pct(dearest.feeRate)} vs ${cheapest.marketplace} ${pct(cheapest.feeRate)}`,
        detail: 'The fee gap between your channels is large enough to change where each SKU is most profitable.',
        recommendation: `Price ${dearest.marketplace} listings for its higher fee load, and push low-margin SKUs on ${cheapest.marketplace}.`,
        actions: [{ step: `Re-check ${dearest.marketplace} prices of low-margin SKUs against its fee load.`, horizon: 'month' }],
      });
    }
  }
  // Highest-severity actions across every latest report.
  const merged = buildActionPlan([
    ...insights,
    ...[...latest.values()].flatMap(r => (r.insights || []).map(i => ({
      ...i,
      actions: (i.actions || []).map(a => ({ ...a, step: `${r.marketplace}: ${a.step}` })),
    }))),
  ]);
  return {
    marketplaces,
    portfolioReturnRate: round(portfolioReturnRate, 4),
    insights: insights.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]),
    actionPlan: {
      now: merged.now.slice(0, 12),
      week: merged.week.slice(0, 12),
      month: merged.month.slice(0, 12),
    },
    reportCount: reports.length,
  };
}
