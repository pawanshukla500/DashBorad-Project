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
// The mapped key fields (order ID, SKU, state, …) are written first, so a
// wide row of long titles/addresses can never push them past this cap; the
// cap only trims the tail of very wide rows.
const MAX_SEARCH_TEXT_LENGTH = 4_000;
// A date quoted in a data-coverage note ("such as 03/04/2026 …").
const MAX_DATE_SAMPLE_LENGTH = 40;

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

// Report types whose revenue column is the value of goods sold. In a returns
// file the same aliases ("Item Price", "Sale Amount") are the value of goods
// that came back, so the revenue rules (concentration, trend, fee burden,
// realisation, order value) run only on these types.
const REVENUE_REPORT_TYPES = new Set(['sales', 'settlement', 'traffic', 'other']);

/** Lower-case, punctuation-free header text used for alias matching. */
export function normalizeHeader(header) {
  return String(header ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// PostgreSQL rejects U+0000 in TEXT and JSONB, and JSONB also rejects an
// unpaired UTF-16 surrogate (e.g. an emoji cut in half by a length cap). One
// such character used to fail the whole import transaction with a 500 that no
// retry could fix, so everything the engine stores passes through here.
const NUL_CHARS = /\u0000/g;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
// One cheap scan first: almost no cell holds a NUL or any surrogate, and the
// two replaces (the lookbehind especially) doubled the cost of wide files.
const MAY_NEED_CLEANING = /[\u0000\ud800-\udfff]/;

/** Text safe for PostgreSQL TEXT/JSONB: no NUL, no unpaired surrogate. */
export function cleanStoredText(value) {
  const text = String(value ?? '');
  if (!MAY_NEED_CLEANING.test(text)) return text;
  return text.replace(NUL_CHARS, '').replace(LONE_SURROGATE, '');
}

// The same rule for a whole JSONB value (summary, insights, action plan): a
// last guard so no string or key the engine builds, now or later, can carry
// a character PostgreSQL rejects.
function cleanStoredJson(value) {
  if (typeof value === 'string') return cleanStoredText(value);
  if (Array.isArray(value)) return value.map(cleanStoredJson);
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[cleanStoredText(key)] = cleanStoredJson(item);
    return out;
  }
  return value;
}

/** Cut to `max` UTF-16 units without leaving half a surrogate pair. */
function capText(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
}

// Canonical field → accepted header names, most specific first. A header is
// used for at most one field; fields are matched in FIELD_ORDER.
export const FIELD_ALIASES = {
  date: ['order date', 'order created date', 'order created on', 'ordered on', 'purchase date', 'invoice date',
    'transaction date', 'posted date', 'payment date', 'settlement date', 'return date', 'return created date',
    'created on', 'created at', 'date', 'day', 'month'],
  order_id: ['order id', 'amazon order id', 'order number', 'order no', 'store order id', 'order item id',
    'order line id', 'sub order no', 'suborder no'],
  sku: ['vb export sku', 'seller sku code', 'seller sku', 'merchant sku', 'msku', 'sku code', 'sku id', 'sku',
    'style id', 'fsn', 'asin', 'product id', 'item id'],
  product: ['product title', 'product name', 'item name', 'style name', 'title', 'product', 'description'],
  category: ['vb export category', 'product category', 'category', 'sub category', 'article type', 'vertical'],
  quantity: ['units sold', 'ordered units', 'units ordered', 'quantity sold', 'quantity purchased', 'item quantity',
    'quantity', 'qty', 'units'],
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

// The date that places a row in time depends on the report: a returns file is
// about when goods came back and a settlement file about when money moved,
// even when it also carries the original Order Date. These aliases are tried
// before the generic FIELD_ALIASES.date order for that report type.
export const DATE_PREFERENCE = {
  returns: ['return date', 'return created date', 'return creation date', 'return initiated date',
    'return request date', 'return received date'],
  settlement: ['settlement date', 'payment date', 'deposit date', 'posted date', 'transaction date'],
};

// Order ID aliases that number order lines, not orders. A file with one of
// these and no order-level ID has no order count (see analyzeReport).
const ORDER_LINE_ALIASES = new Set(['order item id', 'order line id', 'sub order no', 'suborder no']);

export const FIELD_LABELS = {
  date: 'Date', order_id: 'Order ID', sku: 'SKU', product: 'Product', category: 'Category',
  quantity: 'Units', revenue: 'Revenue', returns_qty: 'Returned units', refund: 'Refund',
  fees: 'Fees', settlement: 'Settlement', ad_spend: 'Ad spend', ad_sales: 'Ad sales',
  impressions: 'Impressions', clicks: 'Clicks', stock: 'Stock', status: 'Status',
  return_reason: 'Return reason', state: 'State',
};

// Specific fields first so e.g. "Sales" is not taken before "Ad Sales"; the
// date comes last and, per report type, prefers DATE_PREFERENCE.
const FIELD_ORDER = ['order_id', 'sku', 'product', 'category', 'ad_sales', 'ad_spend', 'returns_qty', 'refund',
  'fees', 'settlement', 'revenue', 'quantity', 'stock', 'impressions', 'clicks', 'return_reason', 'status',
  'state', 'date'];

function aliasesFor(field, reportType) {
  const preferred = field === 'date' ? DATE_PREFERENCE[reportType]
    // A returns file's return status says whether the goods came back; the
    // original order status does not.
    : field === 'status' && reportType === 'returns' ? ['return status'] : null;
  return preferred ? [...preferred, ...FIELD_ALIASES[field]] : FIELD_ALIASES[field];
}

/**
 * Map canonical fields to the file's own header names. Pass the report type
 * so a returns/settlement file is dated by its return/settlement date. Header
 * names are returned through cleanStoredText (the mapping is stored as JSONB).
 */
export function detectMapping(headers = [], reportType = '') {
  const byNormal = new Map();
  for (const header of headers) {
    const key = normalizeHeader(header);
    if (key && !byNormal.has(key)) byNormal.set(key, header);
  }
  const used = new Set();
  const mapping = {};
  for (const field of FIELD_ORDER) {
    for (const alias of aliasesFor(field, reportType)) {
      const header = byNormal.get(alias);
      if (header !== undefined && !used.has(header)) {
        mapping[field] = cleanStoredText(header);
        used.add(header);
        break;
      }
    }
  }
  return mapping;
}

// A caller may have detected the mapping without the report type (generic
// order: "Order Date" first). The type's own date column still dates the
// report when the file has one that no other field uses.
function typedDateHeader(mapping, reportType, headers) {
  const preferred = DATE_PREFERENCE[reportType];
  if (mapping.date === undefined || !preferred) return mapping.date;
  const taken = new Set(Object.entries(mapping).filter(([field]) => field !== 'date').map(([, header]) => header));
  const byNormal = new Map();
  for (const header of headers) {
    const key = normalizeHeader(header);
    if (key && !byNormal.has(key)) byNormal.set(key, cleanStoredText(header));
  }
  for (const alias of preferred) {
    const header = byNormal.get(alias);
    if (header !== undefined && !taken.has(header)) return header;
  }
  return mapping.date;
}

// Row objects are keyed by the file's raw header text, while mappings and
// stored rows use cleanStoredText(header). Resolve a clean name back to the
// raw key (the two only differ when a header held a NUL). Every row carries
// every header (sheet_to_json with defval), so the first row is enough.
function rawKeyResolver(rows) {
  const first = rows[0];
  const aliases = new Map();
  if (first && typeof first === 'object') {
    for (const key of Object.keys(first)) {
      const clean = cleanStoredText(key);
      if (clean !== key && !aliases.has(clean)) aliases.set(clean, key);
    }
  }
  if (!aliases.size) return header => header;
  return header => (Object.hasOwn(first, header) ? header : aliases.get(header) ?? header);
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
  return capText(cleanStoredText(value).trim(), MAX_CELL_LENGTH);
}

// Mapped fields people search for, in the order they go into search_text.
const SEARCH_KEY_FIELDS = ['order_id', 'sku', 'state', 'category', 'status', 'return_reason', 'product'];

/**
 * The header list to store with a report: each name through cleanStoredText,
 * in file order, without the duplicates that cleaning can create (headers
 * that differ only by a NUL collapse into one). These are exactly the keys of
 * every stored row's `data`. The report's `headers` JSONB must be this list,
 * not the raw header text: one NUL in a header name fails the whole insert.
 */
export function storedHeaders(headers = []) {
  return [...new Set(headers.map(cleanStoredText))];
}

/**
 * Turn parsed spreadsheet rows into stored rows: string cells capped in length
 * and safe for JSONB, plus a lower-case search string for the library search.
 * The search string starts with the mapped key fields (order ID, SKU, state, …)
 * so a long row never truncates them away; the other cells follow in file order.
 */
export function prepareStoredRows(rows, headers, mapping = detectMapping(headers)) {
  const rawKey = rawKeyResolver(rows);
  const columns = [];
  const seen = new Set();
  for (const header of headers) {
    const name = cleanStoredText(header);
    // Headers that differ only by a NUL collapse into one stored column, so
    // the stored names are storedHeaders(headers), in the same order.
    if (seen.has(name)) continue;
    seen.add(name);
    columns.push({ name, key: rawKey(header) });
  }
  const keyNames = SEARCH_KEY_FIELDS.map(field => mapping[field]).filter(name => name !== undefined && seen.has(name));
  const keySet = new Set(keyNames);
  const searchOrder = [
    ...keyNames.map(name => columns.find(c => c.name === name)),
    ...columns.filter(c => !keySet.has(c.name)),
  ];
  return rows.map((row, index) => {
    const data = {};
    for (const { name, key } of columns) data[name] = cellText(row[key]);
    const parts = [];
    for (const { name } of searchOrder) if (data[name]) parts.push(data[name]);
    return {
      rowNo: index + 1,
      data,
      searchText: capText(parts.join(' | ').toLowerCase(), MAX_SEARCH_TEXT_LENGTH),
    };
  });
}

// ---------------------------------------------------------------- dates

// d/m/y or m/d/y text such as "03/04/2026" or "3-4-26", optionally with a time
// (also after a comma: "3/4/2026, 10:00:00 AM" is how en-US writes it).
const NUMERIC_DATE = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})(?:,?[\sT].*)?$/;
// A whole calendar month: "Mar 2026", "March-2026", "2026-03", "03/2026".
const MONTH_NAME_YEAR = /^([A-Za-z]{3,9})\.?[\s\-'/,]+(\d{4})$/;
const YEAR_MONTH = /^(\d{4})-(\d{1,2})$/;
const MONTH_YEAR = /^(\d{1,2})[-/](\d{4})$/;
const MONTH_NAMES = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september',
  'october', 'november', 'december'];
// Myntra fills a missing date with the 1-Jan-1970 epoch: a date up to
// 1970-01-05 means "no date" (the rule in routes/myntraUpload.js).
const PLACEHOLDER_DATE_MAX = '1970-01-05';
const PLACEHOLDER = { date: null, placeholder: true };

function monthIndex(token) {
  const t = token.toLowerCase();
  if (t === 'sept') return 9;
  const index = MONTH_NAMES.findIndex(name => name === t || name.slice(0, 3) === t);
  return index >= 0 ? index + 1 : null;
}

function monthStart(year, month) {
  const m = Number(month);
  const y = Number(year);
  if (!(m >= 1 && m <= 12) || y < 1900 || y > 2100) return null;
  return `${y}-${String(m).padStart(2, '0')}-01`;
}

function monthEnd(isoDate) {
  const [y, m] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

function addDays(isoDate, days) {
  return new Date(Date.parse(`${isoDate}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

function safeDate(value, hint) {
  try {
    return normalizeSqlDate(value, hint);
  } catch {
    return null;
  }
}

/**
 * Settle a date column once, then read every row the same way. Reading each
 * value on its own parsed "03/13/2026" month-first but the ambiguous
 * "03/04/2026" day-first, so one MM/DD column became two orders. A value with
 * a part above 12 settles the column's day/month order; a column with no such
 * value (or with both orders) has its d/m/y values left unread and reported,
 * because either order would be a guess. Month-level cells ("Mar 2026") are
 * the 1st of that month; bare numbers in a "Month"/"Day" column are not dates.
 * A 1970 placeholder reads as PLACEHOLDER (no date, counted by the caller).
 *
 * Cells are read as the text that is stored (cleanStoredText), so a date with
 * a stray NUL reads the same as the row the library shows. Issue samples go
 * into a stored insight, so they are that clean text, cut to a short excerpt
 * (NUMERIC_DATE accepts any time suffix, which can be long).
 */
function dateReader(rows, key, header) {
  if (key === undefined) return { read: () => null, order: null, issue: null };
  const countsOnly = /^(month|day)$/.test(normalizeHeader(header));
  const textOf = value => cleanStoredText(value).trim();
  let dayFirst = null;
  let monthFirst = null;
  let ambiguous = null;
  for (const row of rows) {
    const value = row[key];
    if (typeof value !== 'string') continue;
    const s = textOf(value);
    const m = s.match(NUMERIC_DATE);
    if (!m) continue;
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (a > 12) {
      if (!dayFirst && safeDate(s, { format: 'DMY' })) dayFirst = s;
    } else if (b > 12) {
      if (!monthFirst && safeDate(s, { format: 'MDY' })) monthFirst = s;
    } else if (!ambiguous && a >= 1 && b >= 1) {
      ambiguous = s;
    }
    if (dayFirst && monthFirst) break;
  }
  const order = dayFirst && !monthFirst ? 'DMY' : monthFirst && !dayFirst ? 'MDY' : null;
  const sample = s => (s.length > MAX_DATE_SAMPLE_LENGTH ? `${capText(s, MAX_DATE_SAMPLE_LENGTH)}…` : s);
  let issue = null;
  if (dayFirst && monthFirst) issue = { kind: 'mixed', samples: [sample(dayFirst), sample(monthFirst)] };
  else if (!order && ambiguous) issue = { kind: 'ambiguous', samples: [sample(ambiguous)] };

  const found = (date, isMonth) => (!date ? null : date <= PLACEHOLDER_DATE_MAX ? PLACEHOLDER : { date, month: isMonth });
  const day = date => found(date, false);
  const month = date => found(date, true);
  const read = row => {
    const value = row[key];
    if (value == null || value === '') return null;
    if (value instanceof Date) return day(localDateString(value) || null);
    if (typeof value === 'number') return countsOnly ? null : day(safeDate(value));
    const s = textOf(value);
    if (!s) return null;
    if (countsOnly && /^\d+(?:\.\d+)?$/.test(s)) return null;
    let m = s.match(YEAR_MONTH);
    if (m) return month(monthStart(m[1], m[2]));
    m = s.match(MONTH_YEAR);
    if (m) return month(monthStart(m[2], m[1]));
    m = s.match(MONTH_NAME_YEAR);
    if (m && monthIndex(m[1])) return month(monthStart(m[2], monthIndex(m[1])));
    if (NUMERIC_DATE.test(s)) return order ? day(safeDate(s, { format: order })) : null;
    return day(safeDate(s));
  };
  return { read, order, issue };
}

// ---------------------------------------------------------------- statuses

// A cancelled order never shipped: it is neither a return nor part of the
// return-rate base. "Return Cancelled" / "Return Rejected" ('undone') means
// the customer kept the item: a sale in a sales file, and in a returns file
// (with a cancelled pick-up) a request whose goods never came back.
const RETURN_WORD = /return|(?:^|[^a-z])rto(?:[^a-z]|$)|refund/i;
const RETURN_UNDONE = /(?:return|rto|refund)[a-z]*[\s_-]*(?:request[a-z]*[\s_-]*)?(?:cancel|reject|declin|denied|withdrawn)|(?:cancel|reject|declin|withdrawn)[a-z]*[\s_-]*(?:the[\s_-]*)?(?:return|rto|refund)/i;
const CANCEL_WORD = /cancel/i;

function classifyStatus(status) {
  if (!status) return null;
  if (RETURN_UNDONE.test(status)) return 'undone';
  if (RETURN_WORD.test(status)) return 'return';
  if (CANCEL_WORD.test(status)) return 'cancel';
  return 'sale';
}

// ---------------------------------------------------------------- helpers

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
 * The two most recent complete periods of `metric`, or null.
 * Monthly: the two calendar months before the latest one. The latest month is
 * never compared (it may still be filling) and the first month counts only
 * when the file starts on its 1st, so a partial first month does not read as
 * growth. A compared month with no rows is unknown, not zero (the export may
 * lack it), so it returns { gaps } instead of a comparison. Daily (short
 * files): the 7 days before the latest day against the 7 before those,
 * because single days swing with the weekday.
 */
function comparePeriods({ trend, byDay, granularity, minDate, maxDate, monthLevel, metric }) {
  if (!minDate || !maxDate) return null;
  if (granularity === 'month') {
    const latest = trend[trend.length - 1].period;
    const monthBefore = period => addDays(`${period}-01`, -1).slice(0, 7);
    const last = monthBefore(latest);
    const prev = monthBefore(last);
    const firstMonth = minDate.slice(0, 7);
    if (prev < firstMonth || (prev === firstMonth && !monthLevel && !minDate.endsWith('-01'))) return null;
    const byPeriod = new Map(trend.map(p => [p.period, p]));
    const gaps = [prev, last].filter(period => !byPeriod.has(period));
    if (gaps.length) return { gaps };
    return {
      prev: { period: prev, value: byPeriod.get(prev)[metric] ?? 0 },
      last: { period: last, value: byPeriod.get(last)[metric] ?? 0 },
      latestNote: `The latest period (${latest}) may still be incomplete and is not compared.`,
    };
  }
  const lastEnd = addDays(maxDate, -1);
  const lastStart = addDays(maxDate, -7);
  const prevEnd = addDays(maxDate, -8);
  const prevStart = addDays(maxDate, -14);
  if (prevStart < minDate) return null;
  const sum = (from, to) => {
    let total = 0;
    for (const [day, value] of byDay) if (day >= from && day <= to) total += value[metric] ?? 0;
    return total;
  };
  return {
    prev: { period: `${prevStart} – ${prevEnd}`, value: sum(prevStart, prevEnd) },
    last: { period: `${lastStart} – ${lastEnd}`, value: sum(lastStart, lastEnd) },
    latestNote: `The latest day (${maxDate}) may still be incomplete and is not compared.`,
  };
}

// ---------------------------------------------------------------- analysis

/**
 * Analyse one report. Returns { summary, insights, actionPlan }.
 * `summary` is what the UI charts; `insights` carry a recommendation and
 * concrete actions; `actionPlan` groups those actions by horizon.
 *
 * Measures that need a column are null when it is missing (never a row
 * count dressed up as units). `summary.basis` says what each count measures.
 */
export function analyzeReport({ rows = [], mapping = {}, reportType = 'other', marketplace = '' } = {}) {
  const has = field => mapping[field] !== undefined;
  const isReturnsFile = reportType === 'returns';
  const revenueReport = REVENUE_REPORT_TYPES.has(reportType);
  const unitsKnown = has('quantity');
  const statusKnown = has('status');
  // In a returns file a plain "Cancelled" is a withdrawn return only in a
  // return-status column: as an order status it is an RTO or a cancelled
  // order whose goods did come back.
  const returnStatusColumn = statusKnown && normalizeHeader(mapping.status).includes('return');
  // An order count needs an order-level ID; "Order Item ID" numbers lines.
  const orderLines = has('order_id') && ORDER_LINE_ALIASES.has(normalizeHeader(mapping.order_id));
  const ordersKnown = has('order_id') && !orderLines;

  const rawKey = rawKeyResolver(rows);
  const dateColumn = typedDateHeader(mapping, reportType, rows[0] ? Object.keys(rows[0]) : []);
  const cols = {};
  for (const [field, header] of Object.entries(mapping)) cols[field] = rawKey(header);
  if (dateColumn !== undefined) cols.date = rawKey(dateColumn);
  const num = (row, field) => (cols[field] === undefined ? null : optionalNumber(row[cols[field]]));
  const text = (row, field) => (cols[field] === undefined ? '' : cellText(row[cols[field]]));
  const dates = dateReader(rows, cols.date, dateColumn);

  const sums = {
    revenue: 0, units: 0, measure: 0, returned: 0, shipped: 0, cancelled: 0, refundRaw: 0, feesRaw: 0,
    settlement: 0, adSpend: 0, adSales: 0, impressions: 0, clicks: 0,
  };
  const orderIds = new Set();
  const bySku = new Map();
  const byDay = new Map();
  const byCategory = new Map();
  const byReason = new Map();
  const byState = new Map();
  // Latest stock snapshot per SKU ('' = rows without a SKU): stock is a level,
  // not a flow, so daily snapshot rows must not be added up.
  const stockSnapshots = new Map();
  let minDate = null;
  let maxDate = null;
  let negativeSettlementRows = 0;
  let statusReturnRows = 0;
  let dated = 0;
  let monthDated = 0;
  let placeholderDates = 0;
  let withdrawnReturns = 0;

  for (const row of rows) {
    const statusClass = statusKnown ? classifyStatus(text(row, 'status')) : null;
    // In a returns file a cancelled or rejected return request never came
    // back: it is no return at all, so the row is left out (and counted).
    if (isReturnsFile && (statusClass === 'undone' || (statusClass === 'cancel' && returnStatusColumn))) {
      withdrawnReturns += 1;
      continue;
    }
    const revenue = num(row, 'revenue') ?? 0;
    const quantityRaw = num(row, 'quantity');
    const units = unitsKnown ? (quantityRaw ?? 0) : 0;
    // What a status-derived return or a cancellation counts: units when the
    // file has a quantity column, otherwise the order line itself.
    const measure = unitsKnown ? units : 1;
    const cancelled = !isReturnsFile && statusClass === 'cancel' ? measure : 0;
    let returned = 0;
    if (isReturnsFile) {
      // Its returned-units column, else its quantity column, else one per row.
      returned = num(row, 'returns_qty') ?? quantityRaw ?? (has('returns_qty') || unitsKnown ? 0 : 1);
    } else if (has('returns_qty')) {
      returned = num(row, 'returns_qty') ?? 0;
    } else if (statusClass === 'return') {
      statusReturnRows += 1;
      returned = measure;
    }
    // Units (or lines) that shipped: the base a return rate is measured on.
    const shipped = isReturnsFile ? 0 : measure - cancelled;
    // Fees and refunds stay signed: a reversal row (fee refunded on an RTO,
    // commission refund) carries the opposite sign and must net off, not add.
    const refundRaw = num(row, 'refund') ?? 0;
    const feesRaw = num(row, 'fees') ?? 0;
    const settlement = num(row, 'settlement') ?? 0;
    if (has('settlement') && settlement < 0) negativeSettlementRows += 1;
    const adSpend = Math.abs(num(row, 'ad_spend') ?? 0);
    const adSales = num(row, 'ad_sales') ?? 0;
    const when = dates.read(row);
    const date = when?.date ?? null;
    if (when?.placeholder) placeholderDates += 1;

    sums.revenue += revenue;
    sums.units += isReturnsFile ? 0 : units;
    sums.measure += isReturnsFile ? 0 : measure;
    sums.returned += returned;
    sums.shipped += shipped;
    sums.cancelled += cancelled;
    sums.refundRaw += refundRaw;
    sums.feesRaw += feesRaw;
    sums.settlement += settlement;
    sums.adSpend += adSpend;
    sums.adSales += adSales;
    sums.impressions += num(row, 'impressions') ?? 0;
    sums.clicks += num(row, 'clicks') ?? 0;

    const orderId = ordersKnown ? text(row, 'order_id') : '';
    if (orderId) orderIds.add(orderId);

    const sku = text(row, 'sku');
    if (sku) {
      const entry = bump(bySku, sku, () => ({
        sku, product: '', category: '', revenue: 0, quantity: 0, returns: 0, cancelled: 0, shipped: 0,
        refundRaw: 0, stock: null, adSpend: 0, adSales: 0,
      }));
      entry.product ||= text(row, 'product');
      entry.category ||= text(row, 'category');
      entry.revenue += revenue;
      entry.quantity += isReturnsFile ? 0 : units;
      entry.returns += returned;
      entry.cancelled += cancelled;
      entry.shipped += shipped;
      entry.refundRaw += refundRaw;
      entry.adSpend += adSpend;
      entry.adSales += adSales;
    }

    const stock = num(row, 'stock');
    if (stock != null) {
      const snapDate = date || '';
      const snap = stockSnapshots.get(sku);
      if (!snap || snapDate > snap.date) stockSnapshots.set(sku, { date: snapDate, stock });
      else if (snapDate === snap.date) snap.stock += stock;
    }

    const category = text(row, 'category');
    if (has('category')) {
      const entry = bump(byCategory, category || 'Uncategorized', () => ({ category: category || 'Uncategorized', revenue: 0, quantity: 0, returns: 0 }));
      entry.revenue += revenue;
      entry.quantity += isReturnsFile ? 0 : units;
      entry.returns += returned;
    }

    const reason = text(row, 'return_reason');
    if (reason && (isReturnsFile || returned > 0)) {
      bump(byReason, reason, () => ({ reason, count: 0 })).count += Math.max(1, returned);
    }

    const state = text(row, 'state');
    if (state) {
      const entry = bump(byState, state, () => ({ state, revenue: 0, quantity: 0, returns: 0 }));
      entry.revenue += revenue;
      entry.quantity += isReturnsFile ? 0 : units;
      entry.returns += returned;
    }

    if (date) {
      dated += 1;
      if (when.month) monthDated += 1;
      if (!minDate || date < minDate) minDate = date;
      if (!maxDate || date > maxDate) maxDate = date;
      const entry = bump(byDay, date, () => ({ revenue: 0, quantity: 0, returns: 0, settlement: 0, adSpend: 0 }));
      entry.revenue += revenue;
      entry.quantity += isReturnsFile ? 0 : units;
      entry.returns += returned;
      entry.settlement += settlement;
      entry.adSpend += adSpend;
    }
  }

  // Fee and refund columns are exported either as positive charges or as
  // negative deductions; the sign of the signed total says which, so the
  // total is oriented once (never abs() per row, which adds reversals).
  const feeSign = sums.feesRaw < 0 ? -1 : 1;
  const refundSign = sums.refundRaw < 0 ? -1 : 1;
  const feeTotal = sums.feesRaw * feeSign;
  const refundTotal = sums.refundRaw * refundSign;

  let stockTotal = 0;
  for (const [sku, snap] of stockSnapshots) {
    stockTotal += snap.stock;
    if (sku && bySku.has(sku)) bySku.get(sku).stock = snap.stock;
  }

  // What each count measures. Units are null without a quantity column; a
  // returns file counts its returned-units/quantity column, else rows.
  const unitsOut = unitsKnown && !isReturnsFile;
  const returnsBasis = isReturnsFile
    ? (has('returns_qty') ? 'returns_qty' : unitsKnown ? 'quantity' : 'rows')
    : has('returns_qty') ? 'returns_qty' : statusReturnRows > 0 ? 'status' : null;
  const returnUnit = !returnsBasis ? null
    : returnsBasis === 'rows' || (returnsBasis === 'status' && !unitsKnown) ? 'line' : 'unit';
  // A return rate needs a base in the same measure: units sold for a
  // returned-units column, units or order lines for order statuses.
  const rateBasis = !isReturnsFile && (returnsBasis === 'status' || (returnsBasis === 'returns_qty' && unitsKnown));

  // Month-level cells ("Mar 2026") cover their whole month.
  const monthLevel = dated > 0 && monthDated === dated;
  const periodEnd = maxDate && monthLevel ? monthEnd(maxDate) : maxDate;
  const spanDays = minDate && periodEnd ? daysBetween(minDate, periodEnd) : 0;
  // Daily buckets for short reports, monthly otherwise.
  const granularity = monthLevel || spanDays > 62 ? 'month' : 'day';
  const trendMap = new Map();
  for (const [day, value] of byDay) {
    const key = granularity === 'day' ? day : day.slice(0, 7);
    const entry = bump(trendMap, key, () => ({ period: key, revenue: 0, quantity: 0, returns: 0, settlement: 0, adSpend: 0 }));
    for (const metric of ['revenue', 'quantity', 'returns', 'settlement', 'adSpend']) entry[metric] += value[metric];
  }
  const trend = [...trendMap.values()]
    .sort((a, b) => a.period.localeCompare(b.period))
    .map(p => ({
      ...p,
      revenue: round(p.revenue),
      quantity: unitsOut ? p.quantity : null,
      returns: returnsBasis ? p.returns : null,
      settlement: round(p.settlement),
      adSpend: round(p.adSpend),
    }));
  const periods = { trend, byDay, granularity, minDate, maxDate, monthLevel };
  const comparisons = {
    revenue: revenueReport && has('revenue') ? comparePeriods({ ...periods, metric: 'revenue' }) : null,
    returns: isReturnsFile ? comparePeriods({ ...periods, metric: 'returns' }) : null,
  };

  const skus = [...bySku.values()].map(s => ({ ...s, refund: s.refundRaw * refundSign }));
  const revenueBase = sums.revenue > 0 ? sums.revenue : 0;
  const topSkus = [...skus]
    .sort((a, b) => (b.revenue - a.revenue) || (b.quantity - a.quantity) || (b.returns - a.returns))
    .slice(0, 25)
    .map(({ shipped, refundRaw, ...s }) => ({
      ...s,
      quantity: unitsOut ? s.quantity : null,
      cancelled: statusKnown && !isReturnsFile ? s.cancelled : null,
      revenue: round(s.revenue),
      refund: round(s.refund),
      adSpend: round(s.adSpend),
      adSales: round(s.adSales),
      share: round(ratio(s.revenue, revenueBase), 4),
      returnRate: rateBasis ? round(ratio(s.returns, shipped), 4) : null,
    }));

  const ratios = {
    returnRate: rateBasis ? round(ratio(sums.returned, sums.shipped), 4) : null,
    // Value-based: refunded value over sales value. Not a unit return rate.
    refundRate: revenueReport && has('refund') && has('revenue') ? round(ratio(refundTotal, sums.revenue), 4) : null,
    cancellationRate: statusKnown && !isReturnsFile ? round(ratio(sums.cancelled, sums.measure), 4) : null,
    feeRate: revenueReport && has('fees') && has('revenue') ? round(ratio(feeTotal, sums.revenue), 4) : null,
    realisation: revenueReport && has('settlement') && has('revenue') ? round(ratio(sums.settlement, sums.revenue), 4) : null,
    acos: has('ad_spend') && has('ad_sales') ? round(ratio(sums.adSpend, sums.adSales), 4) : null,
    roas: has('ad_spend') && has('ad_sales') ? round(ratio(sums.adSales, sums.adSpend), 2) : null,
    ctr: has('clicks') && has('impressions') ? round(ratio(sums.clicks, sums.impressions), 5) : null,
    avgOrderValue: revenueReport && has('revenue') && orderIds.size > 0 ? round(sums.revenue / orderIds.size) : null,
  };

  const summary = {
    marketplace,
    reportType,
    rows: rows.length,
    datedRows: dated,
    periodStart: minDate,
    periodEnd,
    granularity,
    mappedFields: Object.keys(mapping),
    dateColumn: dateColumn ?? null,
    dateOrder: dates.order,
    basis: { units: unitsOut ? 'quantity' : null, returns: returnsBasis, returnUnit },
    totals: {
      revenue: round(sums.revenue),
      quantity: unitsOut ? round(sums.units, 0) : null,
      orders: orderIds.size || null,
      returnsQty: returnsBasis ? round(sums.returned, 0) : null,
      // Returns-file rows whose return request was cancelled or rejected (left out).
      withdrawnReturns: isReturnsFile && statusKnown ? withdrawnReturns : null,
      // The units (or order lines) the return rate is measured on: sold minus cancelled.
      returnBase: rateBasis ? round(sums.shipped, 0) : null,
      cancelledQty: statusKnown && !isReturnsFile ? round(sums.cancelled, 0) : null,
      refund: round(refundTotal),
      fees: round(feeTotal),
      settlement: round(sums.settlement),
      adSpend: round(sums.adSpend),
      adSales: round(sums.adSales),
      impressions: round(sums.impressions, 0),
      clicks: round(sums.clicks, 0),
      stock: has('stock') ? round(stockTotal, 0) : null,
      skus: bySku.size,
      negativeSettlementRows,
    },
    ratios,
    trend,
    topSkus,
    categories: [...byCategory.values()]
      .sort((a, b) => b.revenue - a.revenue || b.quantity - a.quantity || b.returns - a.returns)
      .slice(0, 20)
      .map(c => ({ ...c, quantity: unitsOut ? c.quantity : null, revenue: round(c.revenue), share: round(ratio(c.revenue, revenueBase), 4) })),
    returnReasons: [...byReason.values()].sort((a, b) => b.count - a.count).slice(0, 12),
    states: [...byState.values()]
      .sort((a, b) => b.revenue - a.revenue || b.quantity - a.quantity)
      .slice(0, 12)
      .map(s => ({ ...s, quantity: unitsOut ? s.quantity : null, revenue: round(s.revenue) })),
  };

  const insights = buildInsights(summary, {
    has, skus, spanDays, revenueReport, isReturnsFile, statusKnown, rateBasis, returnUnit, comparisons,
    dateIssue: dates.issue, dateColumn, placeholderDates, orderLineColumn: orderLines ? mapping.order_id : null,
  });
  // All three are stored as JSONB. Cells and header names are already clean
  // at their source; this guard also covers a caller-built mapping and any
  // text a rule quotes from the file.
  const stored = cleanStoredJson({ summary, insights });
  return { ...stored, actionPlan: buildActionPlan(stored.insights) };
}

const SEVERITY_RANK = { critical: 0, warning: 1, opportunity: 2, info: 3 };
const HORIZON_ORDER = ['now', 'week', 'month'];

function pct(value, digits = 1) {
  return value == null ? '—' : `${(value * 100).toFixed(digits)}%`;
}

function inr(value) {
  return `₹${Math.round(value || 0).toLocaleString('en-IN')}`;
}

function count(value) {
  return Number(value || 0).toLocaleString('en-IN');
}

function buildInsights(summary, ctx) {
  const { has, skus, spanDays, revenueReport, isReturnsFile, statusKnown, rateBasis, returnUnit, comparisons } = ctx;
  const out = [];
  const { ratios, totals } = summary;
  const t = THRESHOLDS;
  const unitWord = returnUnit === 'line' ? 'order lines' : 'units';
  const returnActions = [
    { step: 'Pull the top returned SKUs below and check their size charts, images and descriptions against the product.', horizon: 'now' },
    { step: 'Send the worst SKUs for a QC re-inspection of current stock before the next dispatch.', horizon: 'week' },
    { step: 'Track the return rate weekly; pause ads on SKUs that stay above the threshold.', horizon: 'month' },
  ];

  // Return rate across the report: returned over shipped units (cancelled
  // orders never shipped and are left out of both sides).
  if (ratios.returnRate != null && ratios.returnRate >= t.returnRateWarning) {
    const critical = ratios.returnRate >= t.returnRateCritical;
    const base = statusKnown ? `shipped ${unitWord}` : `${unitWord} sold`;
    const cancelledNote = totals.cancelledQty ? ` ${count(totals.cancelledQty)} cancelled ${unitWord} are left out.` : '';
    const lineNote = returnUnit === 'line' ? ' The file has no quantity column, so this counts order lines.' : '';
    out.push({
      id: 'return-rate',
      severity: critical ? 'critical' : 'warning',
      title: `Return rate is ${pct(ratios.returnRate)}`,
      detail: `${count(totals.returnsQty)} of ${count(totals.returnBase)} ${base} came back.${cancelledNote}${lineNote} Above ${pct(t.returnRateWarning, 0)} every return wipes out the margin of several sales.`,
      metric: { label: 'Return rate', value: ratios.returnRate, format: 'percent' },
      recommendation: 'Find the SKUs and reasons driving returns and fix the listing, size chart or quality issue behind them.',
      actions: returnActions,
    });
  } else if (ratios.returnRate == null && ratios.refundRate != null && ratios.refundRate >= t.returnRateWarning) {
    // No unit return rate: say what the value ratio is, in its own words, and
    // why the file gives no unit rate.
    const why = summary.basis.returns == null
      ? statusKnown
        ? 'no row of the status column has a return status, so there are no returned units to count'
        : 'the file has no returned-units or order-status column to count returned units'
      : has('quantity')
        ? 'no units shipped, so returned units have no base to measure against'
        : 'the file has returned units but no units-sold column to measure them against';
    out.push({
      id: 'refund-rate',
      severity: ratios.refundRate >= t.returnRateCritical ? 'critical' : 'warning',
      title: `Refunds are ${pct(ratios.refundRate)} of sales value`,
      detail: `${inr(totals.refund)} refunded on ${inr(totals.revenue)} of sales. This is a value ratio: ${why}.`,
      metric: { label: 'Refund rate', value: ratios.refundRate, format: 'percent' },
      recommendation: 'Find the SKUs and reasons behind the refunds and fix the listing, size chart or quality issue behind them.',
      actions: returnActions.slice(0, 2),
    });
  }

  // SKU-level return hotspots.
  const hotspots = rateBasis
    ? skus
      .filter(s => s.shipped >= t.skuReturnMinUnits && s.returns / s.shipped >= t.skuReturnRate)
      .sort((a, b) => b.returns - a.returns)
      .slice(0, 5)
    : [];
  if (hotspots.length) {
    out.push({
      id: 'return-hotspots',
      severity: 'warning',
      title: `${hotspots.length} SKU${hotspots.length > 1 ? 's' : ''} return more than ${pct(t.skuReturnRate, 0)} of ${unitWord}`,
      detail: hotspots.map(s => `${s.sku} (${pct(s.returns / s.shipped, 0)} of ${s.shipped}${returnUnit === 'line' ? ' lines' : ''})`).join(', '),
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

  // Revenue concentration (sales-value reports only).
  if (revenueReport && has('revenue') && totals.revenue > 0 && skus.length > t.concentrationTopN) {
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

  // Trend: the two latest complete periods (see comparePeriods).
  const revenueTrend = comparisons.revenue;
  const revenueChange = revenueTrend?.prev && revenueTrend.prev.value > 0
    ? (revenueTrend.last.value - revenueTrend.prev.value) / revenueTrend.prev.value : null;
  if (revenueChange != null && revenueChange <= t.trendDecline) {
    const { prev, last } = revenueTrend;
    out.push({
      id: 'trend-decline',
      severity: 'warning',
      title: `Revenue fell ${pct(Math.abs(revenueChange), 0)} (${prev.period} → ${last.period})`,
      detail: `${inr(prev.value)} → ${inr(last.value)}. ${revenueTrend.latestNote}`,
      metric: { label: 'Period change', value: revenueChange, format: 'percent' },
      recommendation: 'Check stock-outs, price changes, listing suppressions and competitor pricing on the top SKUs for that period.',
      actions: [
        { step: 'Compare the top 10 SKUs between the two periods to find which ones dropped.', horizon: 'now' },
        { step: 'Fix any stock-out or suppressed listing; review price against competitors.', horizon: 'week' },
      ],
    });
  } else if (revenueChange != null && revenueChange >= t.trendGrowth) {
    const { prev, last } = revenueTrend;
    out.push({
      id: 'trend-growth',
      severity: 'opportunity',
      title: `Revenue grew ${pct(revenueChange, 0)} (${prev.period} → ${last.period})`,
      detail: `${inr(prev.value)} → ${inr(last.value)}.`,
      metric: { label: 'Period change', value: revenueChange, format: 'percent' },
      recommendation: 'Make sure inventory keeps up with demand and double down on what drove the growth.',
      actions: [
        { step: 'Raise replenishment for the growing SKUs before they stock out.', horizon: 'week' },
        { step: 'Shift ads budget toward the SKUs and categories that grew.', horizon: 'month' },
      ],
    });
  }

  // Returns trend (returns files): more goods coming back is a warning.
  const returnsTrend = comparisons.returns;
  const returnsChange = returnsTrend?.prev && returnsTrend.prev.value > 0
    ? (returnsTrend.last.value - returnsTrend.prev.value) / returnsTrend.prev.value : null;
  if (returnsChange != null && returnsChange >= t.trendGrowth) {
    const { prev, last } = returnsTrend;
    out.push({
      id: 'returns-trend',
      severity: 'warning',
      title: `Returns rose ${pct(returnsChange, 0)} (${prev.period} → ${last.period})`,
      detail: `${count(prev.value)} → ${count(last.value)} returned ${unitWord}. ${returnsTrend.latestNote}`,
      metric: { label: 'Period change', value: returnsChange, format: 'percent' },
      recommendation: 'Find which SKUs and reasons grew between the two periods and fix them before the next dispatch.',
      actions: [
        { step: 'Compare returned SKUs and return reasons between the two periods to find what grew.', horizon: 'now' },
        { step: 'Hold dispatch of the SKUs whose returns grew until their listing or QC issue is fixed.', horizon: 'week' },
      ],
    });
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
  if (has('ad_spend') && has('ad_sales') && totals.adSpend > 0 && totals.adSales <= 0) {
    // ACoS is spend ÷ sales, undefined here; this is the worst case, not a skip.
    const burning = skus
      .filter(s => s.adSpend > 0 && s.adSales <= 0)
      .sort((a, b) => b.adSpend - a.adSpend)
      .slice(0, 5);
    out.push({
      id: 'ads-no-sales',
      severity: 'critical',
      title: `${inr(totals.adSpend)} of ad spend brought no attributed sales`,
      detail: burning.length
        ? `Spend with no sales: ${burning.map(s => `${s.sku} (${inr(s.adSpend)})`).join(', ')}.`
        : 'The file has no SKU column to show where the spend went.',
      metric: { label: 'Ad spend', value: totals.adSpend, format: 'currency' },
      recommendation: 'Stop spend that does not convert and re-check targeting before restarting.',
      skus: burning.map(s => s.sku),
      actions: [
        { step: 'Pause or lower bids on campaigns/SKUs with spend but no sales in this period.', horizon: 'now' },
        { step: 'Add negative keywords for irrelevant search terms.', horizon: 'week' },
      ],
    });
  } else if (ratios.acos != null && ratios.acos >= t.acosWarning) {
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
      detail: `${count(totals.clicks)} clicks from ${count(totals.impressions)} impressions.`,
      metric: { label: 'CTR', value: ratios.ctr, format: 'percent' },
      recommendation: 'Shoppers see the listing but do not click: improve the main image, title and price display.',
      actions: [{ step: 'A/B test a new main image and a clearer title on the top 5 impression SKUs.', horizon: 'week' }],
    });
  }

  // Inventory: dead stock and stock-out risk. Stock is each SKU's latest
  // snapshot; sales velocity needs units sold over a known dated span.
  const notes = [];
  if (has('stock') && has('quantity') && !isReturnsFile) {
    const dead = skus.filter(s => (s.stock ?? 0) >= t.deadStockMinUnits && s.quantity === 0);
    if (dead.length) {
      const units = dead.reduce((sum, s) => sum + (s.stock ?? 0), 0);
      out.push({
        id: 'dead-stock',
        severity: 'warning',
        title: `${dead.length} SKUs hold ${count(units)} units with no sales`,
        detail: dead.slice(0, 6).map(s => s.sku).join(', ') + (dead.length > 6 ? '…' : ''),
        metric: { label: 'Dead-stock SKUs', value: dead.length, format: 'count' },
        recommendation: 'Free up working capital and storage fees: discount, bundle or recall the slow movers.',
        actions: [
          { step: 'Run a discount or bundle offer on the dead-stock SKUs.', horizon: 'week' },
          { step: 'Recall or liquidate what still has not sold after 30 days to stop storage fees.', horizon: 'month' },
        ],
      });
    }
    if (spanDays > 0) {
      const days = spanDays + 1;
      const atRisk = skus
        .filter(s => s.stock != null && s.quantity > 0 && s.stock < (s.quantity / days) * t.stockCoverDays)
        .sort((a, b) => b.revenue - a.revenue)
        .slice(0, 8);
      if (atRisk.length) {
        out.push({
          id: 'stock-out-risk',
          severity: 'critical',
          title: `${atRisk.length} selling SKUs have under ${t.stockCoverDays} days of stock`,
          detail: `${atRisk.map(s => s.sku).join(', ')} (sales velocity over ${days} days).`,
          metric: { label: 'SKUs at risk', value: atRisk.length, format: 'count' },
          recommendation: 'Replenish now: a stock-out loses the sales and the search rank built for the listing.',
          actions: [{ step: `Create replenishment for ${atRisk.slice(0, 4).map(s => s.sku).join(', ')} today.`, horizon: 'now' }],
        });
      }
    } else {
      notes.push('Stock-out risk needs units sold over a dated period; this file has no readable date range, so the sales period (and days of cover) is unknown.');
    }
  }

  // What the file could not tell us.
  const missing = [];
  if (!has('date')) missing.push('a date column (trend and period comparison)');
  if (!has('sku')) missing.push('a SKU column (product-level insights)');
  if (summary.reportType === 'sales' && !has('revenue')) missing.push('a revenue/amount column');
  if (summary.reportType === 'sales' && !has('quantity')) missing.push('a units/quantity column (unit totals and unit-based ratios)');
  const issue = ctx.dateIssue;
  if (issue?.kind === 'ambiguous') {
    notes.push(`Dates in "${ctx.dateColumn}" such as ${issue.samples[0]} could be day-first or month-first and no date in the file settles the order, so they were not read (no trend or period). Export dates as YYYY-MM-DD or DD-MMM-YYYY.`);
  } else if (issue?.kind === 'mixed') {
    notes.push(`Dates in "${ctx.dateColumn}" mix day-first and month-first values (${issue.samples.join(' and ')}), so d/m/y dates were not read. Export dates as YYYY-MM-DD or DD-MMM-YYYY.`);
  }
  if (ctx.placeholderDates) {
    notes.push(`${count(ctx.placeholderDates)} rows have the 1-Jan-1970 placeholder in "${ctx.dateColumn}", which means no date, so they are left out of the trend and period.`);
  }
  const gaps = comparisons.revenue?.gaps ?? comparisons.returns?.gaps;
  if (gaps) {
    notes.push(`No rows are dated in ${gaps.join(' or ')}, so the two latest complete months were not compared: a month with no rows may be missing from the export rather than zero.`);
  }
  if (totals.withdrawnReturns) {
    notes.push(`${count(totals.withdrawnReturns)} rows are cancelled or rejected return requests (the goods never came back), so they are left out of returns, reasons and the trend.`);
  }
  if (ctx.orderLineColumn) {
    const aov = revenueReport && has('revenue') ? ' and average order value were' : ' was';
    notes.push(`"${ctx.orderLineColumn}" numbers order lines, not orders, so the order count${aov} not computed.`);
  }
  if (missing.length || notes.length) {
    // Renaming a column only helps a missing one; with every column
    // recognised the notes just say what the rules left out.
    out.push({
      id: 'data-coverage',
      severity: 'info',
      title: missing.length ? 'Some analysis was skipped' : 'How this file was read',
      detail: [missing.length ? `The file has no recognised ${missing.join(', ')}.` : '', ...notes].filter(Boolean).join(' '),
      metric: null,
      recommendation: missing.length
        ? 'Rename the column to one of the accepted names (see "Recognised columns") and re-import for the full analysis.'
        : 'No column needs renaming: the notes say which rows or figures were left out and why.',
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

// ---------------------------------------------------------------- portfolio

// pg returns TIMESTAMPTZ as a JS Date; String(Date) starts with the weekday
// name, so only a numeric comparison orders uploads correctly.
function timeOf(value) {
  if (value == null) return -Infinity;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : -Infinity;
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

// Whether a stored summary had the column. Summaries without a field list
// (older or hand-built ones) are trusted on their totals.
function hadField(summary, field) {
  return Array.isArray(summary.mappedFields) ? summary.mappedFields.includes(field) : null;
}

function revenueOf(summary) {
  return hadField(summary, 'revenue') === false ? null : finite(summary.totals?.revenue);
}

function unitsOf(summary) {
  if (summary.basis) return summary.basis.units ? finite(summary.totals?.quantity) : null;
  // Before `basis`, a file without a quantity column stored its row count.
  return hadField(summary, 'quantity') === false ? null : finite(summary.totals?.quantity);
}

/** A sales report's own returns: { returned, base } or null. */
function salesReturnsOf(summary) {
  const totals = summary.totals || {};
  const returned = finite(totals.returnsQty);
  if (returned == null) return null;
  let source;
  if (summary.basis) source = summary.basis.returns;
  else if (Array.isArray(summary.mappedFields)) {
    source = summary.mappedFields.includes('returns_qty') ? 'returns_qty'
      : summary.mappedFields.includes('status') ? 'status' : null;
  } else source = 'returns_qty';
  if (!source) return null;
  // A status column with no return status carries no return information
  // (e.g. "Shipped" only): let a returns report speak instead.
  if (source === 'status' && returned <= 0) return null;
  const base = 'returnBase' in totals ? finite(totals.returnBase) : finite(totals.quantity);
  return base > 0 ? { returned, base } : null;
}

/** Units a sales report shipped (sold minus cancelled), or null. */
function shippedUnitsOf(summary) {
  const units = unitsOf(summary);
  if (units == null) return null;
  return units - (finite(summary.totals?.cancelledQty) ?? 0);
}

/** Units a returns report counted (not rows), or null. */
function returnedUnitsOf(summary) {
  const returned = finite(summary.totals?.returnsQty);
  if (returned == null) return null;
  if (summary.basis) return summary.basis.returnUnit === 'unit' ? returned : null;
  // Before `basis`, a returns file counted its quantity column, else rows.
  return hadField(summary, 'quantity') === false ? null : returned;
}

/**
 * One seller account's figures from its latest report of each type. Each
 * metric comes from ONE report type, because sales, settlement, returns and
 * ads reports describe the same orders and adding them double-counts:
 *   revenue, units  sales → settlement → traffic (first that has the column)
 *   returns         the sales report's own returns (returned-units column or
 *                   order statuses); else a returns report's units against the
 *                   sales report's shipped units, only when both exist
 *   fees, fee rate  one report: the first of settlement → sales with both fees
 *                   and revenue, else the first with fees (amount, no rate)
 *   ad spend/sales  ads report; ACoS uses only spend whose ad sales are known
 */
function accountFigures(byType) {
  const pick = (types, read) => {
    for (const type of types) {
      const report = byType.get(type);
      if (!report) continue;
      const value = read(report.summary || {});
      if (value != null) return { value, type };
    }
    return null;
  };
  const revenue = pick(['sales', 'settlement', 'traffic'], revenueOf);
  const units = pick(['sales', 'settlement', 'traffic'], unitsOf);

  let returns = null;
  const sales = byType.get('sales')?.summary;
  const own = sales ? salesReturnsOf(sales) : null;
  if (own) returns = { ...own, type: 'sales' };
  else if (sales && byType.has('returns')) {
    const returned = returnedUnitsOf(byType.get('returns').summary || {});
    const base = shippedUnitsOf(sales);
    if (returned != null && base > 0) returns = { returned, base, type: 'returns' };
  }

  // Fees and the fee rate come from ONE report, so the amount shown and the
  // rate always agree: the first (settlement → sales) with both fees and
  // revenue, else the first with fees (amount only, no rate). So a settlement
  // export without a sale-value column does not hide the sales report's
  // rate, and one report's fees are never divided by another's revenue.
  const feeOf = s => {
    const amount = hadField(s, 'fees') === false ? null : finite(s.totals?.fees);
    return amount == null ? null : { amount, base: revenueOf(s) };
  };
  const fees = pick(['settlement', 'sales'], s => { const f = feeOf(s); return f?.base > 0 ? f : null; })
    ?? pick(['settlement', 'sales'], feeOf);

  let ads = null;
  const adsSummary = byType.get('ads')?.summary;
  if (adsSummary && hadField(adsSummary, 'ad_spend') !== false) {
    const spend = finite(adsSummary.totals?.adSpend);
    const salesKnown = hadField(adsSummary, 'ad_sales') !== false;
    if (spend != null) ads = { spend, sales: salesKnown ? finite(adsSummary.totals?.adSales) : null };
  }
  return { revenue, units, returns, fees, ads };
}

/**
 * Portfolio view across stored reports: the latest report of each
 * marketplace × seller account × type, compared with each other.
 * `reports` rows: { id, marketplace, seller_account, report_type, title,
 * summary, insights, uploaded_at }. They may already be the latest per key;
 * the newest by time is picked either way. Accounts of one marketplace are
 * added up account by account (each account's figures follow the per-metric
 * source rules in accountFigures, never a sum over report types).
 */
export function buildPortfolioOverview(reports = [], { totalReports } = {}) {
  const latest = new Map();
  for (const report of reports) {
    const account = report.seller_account || 'default';
    const key = `${report.marketplace}|${account}|${report.report_type}`;
    const current = latest.get(key);
    const newer = !current
      || timeOf(report.uploaded_at) > timeOf(current.uploaded_at)
      || (timeOf(report.uploaded_at) === timeOf(current.uploaded_at) && Number(report.id) > Number(current.id));
    if (newer) latest.set(key, report);
  }

  // marketplace → account → report type → report
  const tree = new Map();
  for (const report of latest.values()) {
    const accounts = bump(tree, report.marketplace, () => new Map());
    bump(accounts, report.seller_account || 'default', () => new Map()).set(report.report_type, report);
  }

  const marketplaces = [];
  // marketplace → ad spend of accounts whose ads converted nothing
  const noSalesSpend = new Map();
  for (const [marketplace, accounts] of tree) {
    const m = {
      marketplace, accounts: [...accounts.keys()].sort(), reports: 0,
      revenue: null, quantity: null, returnsQty: null, returnBase: null, fees: null,
      adSpend: null, adSales: null, returnRate: null, feeRate: null, acos: null, adsWithoutSales: false,
      criticalInsights: 0, latestUpload: null,
      sources: { revenue: [], units: [], returns: [], fees: [], ads: [] },
    };
    const add = (field, value) => { m[field] = (m[field] ?? 0) + value; };
    const source = (metric, type) => { if (!m.sources[metric].includes(type)) m.sources[metric].push(type); };
    let feeAmountWithBase = 0;
    let feeBase = 0;
    // ACoS = spend ÷ ad sales over the accounts whose ads report has an
    // ad-sales column. Spend from an account without one counts in adSpend
    // but not in ACoS: dividing it by other accounts' sales inflates ACoS.
    let spendWithSales = 0;
    let latestTime = -Infinity;
    for (const byType of accounts.values()) {
      for (const report of byType.values()) {
        m.reports += 1;
        m.criticalInsights += (report.insights || []).filter(i => i.severity === 'critical').length;
        const time = timeOf(report.uploaded_at);
        if (time > latestTime) {
          latestTime = time;
          m.latestUpload = report.uploaded_at;
        }
      }
      const f = accountFigures(byType);
      if (f.revenue) { add('revenue', f.revenue.value); source('revenue', f.revenue.type); }
      if (f.units) { add('quantity', f.units.value); source('units', f.units.type); }
      if (f.returns) {
        add('returnsQty', f.returns.returned);
        add('returnBase', f.returns.base);
        source('returns', f.returns.type);
      }
      if (f.fees) {
        add('fees', f.fees.value.amount);
        source('fees', f.fees.type);
        if (f.fees.value.base > 0) {
          feeAmountWithBase += f.fees.value.amount;
          feeBase += f.fees.value.base;
        }
      }
      if (f.ads) {
        add('adSpend', f.ads.spend);
        source('ads', 'ads');
        if (f.ads.sales != null) {
          add('adSales', f.ads.sales);
          spendWithSales += f.ads.spend;
          // Judged per account: another account's ad sales do not make
          // this account's unconverted spend any less lost.
          if (f.ads.spend > 0 && !(f.ads.sales > 0)) {
            noSalesSpend.set(marketplace, (noSalesSpend.get(marketplace) ?? 0) + f.ads.spend);
          }
        }
      }
    }
    m.returnRate = round(ratio(m.returnsQty, m.returnBase), 4);
    // Known fees of zero on a positive base are a real 0%, not "unknown".
    m.feeRate = feeBase > 0 ? round(ratio(feeAmountWithBase, feeBase), 4) : null;
    m.acos = spendWithSales > 0 && m.adSales > 0 ? round(spendWithSales / m.adSales, 4) : null;
    m.adsWithoutSales = noSalesSpend.has(marketplace);
    m.revenue = round(m.revenue);
    m.fees = round(m.fees);
    m.adSpend = round(m.adSpend);
    m.adSales = round(m.adSales);
    marketplaces.push(m);
  }
  marketplaces.sort((a, b) => (b.revenue ?? -Infinity) - (a.revenue ?? -Infinity) || a.marketplace.localeCompare(b.marketplace));

  const withReturns = marketplaces.filter(m => m.returnBase > 0);
  const portfolioReturnRate = ratio(
    withReturns.reduce((s, m) => s + m.returnsQty, 0),
    withReturns.reduce((s, m) => s + m.returnBase, 0),
  );
  const insights = [];
  if (portfolioReturnRate != null) {
    for (const m of withReturns) {
      if (m.returnRate != null && m.returnBase >= 20 && m.returnRate >= Math.max(THRESHOLDS.returnRateWarning, portfolioReturnRate * 1.5)) {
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
  for (const m of marketplaces) {
    if (!m.adsWithoutSales) continue;
    insights.push({
      id: `portfolio-ads-no-sales-${m.marketplace}`,
      severity: 'critical',
      title: `${m.marketplace} spent ${inr(noSalesSpend.get(m.marketplace))} on ads with no attributed sales`,
      detail: 'The latest ads report of an account shows spend but no ad-attributed sales: every rupee of that spend is lost.',
      recommendation: `Pause the ${m.marketplace} campaigns that spend without sales and re-check targeting before restarting.`,
      // The ads report's own insight already puts the pause action in the plan.
      actions: [],
    });
  }
  const feeRated = marketplaces.filter(m => m.feeRate != null);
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
    ...[...latest.values()].flatMap(r => {
      const account = r.seller_account || 'default';
      const label = account === 'default' ? r.marketplace : `${r.marketplace} (${account})`;
      return (r.insights || []).map(i => ({
        ...i,
        actions: (i.actions || []).map(a => ({ ...a, step: `${label}: ${a.step}` })),
      }));
    }),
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
    reportCount: totalReports ?? reports.length,
  };
}
