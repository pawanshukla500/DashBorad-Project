import { useState, useEffect, useCallback, useMemo, useRef, useId } from 'react';
import { Percent, Tag, CreditCard, Package, RotateCcw, Building2, Lightbulb, Pencil, Copy, Search, Zap, ShoppingCart, Sparkles, Save, Truck, X, Download, TriangleAlert } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { RATE_CARD_MARKETPLACES, rateCardSelectionFromParams, withRateCardSelection } from '../utils/rateCardLinks';
import { useAuth } from '../context/AuthContext';
import PageHeader from '../components/PageHeader';
import FeeMonitoringApprovalPanel from '../components/FeeMonitoringApprovalPanel';
import MyntraLogisticsSeedPanel from '../components/MyntraLogisticsSeedPanel';
import Modal, { ConfirmDialog } from '../components/Modal';
import AmazonRateCardEditor from '../components/AmazonRateCardEditor';
import {
  fetchRateCardConfig, fetchRateCardCategoryList, saveRateCardPeriod, closeRateCardPeriod,
  autoCloseSupersededPeriods,
  deleteRateCardRow, seedRateCard, parseRateCardImage,
  fetchMarketplaceAccounts, downloadRateCardTemplate,
  fetchFilters, backfillBrands, fetchRateCardVersions, createRateCardVersion,
  publishRateCardVersion, rollbackRateCardVersion,
  fetchRateCardNotificationStatus, sendRateCardNotificationTest,
  fetchFlipkartSyncStatus, fetchUnconfiguredCategories, checkCategoryRateCard, syncFlipkartRateCards,
  fetchWorkers, fetchWorkerJobs, fetchWorkerJob, publishWorkerJob, cancelWorkerJob,
  fetchFeeMonitoringRuns,
} from '../api/client';

/* ─── Date helpers ────────────────────────────────────────────────
   PostgreSQL DATE columns can come back as ISO strings with a UTC
   time component, e.g. "2026-03-25T18:30:00.000Z". In IST (+5:30)
   that renders as 26 Mar locally — but .slice(0,10) gives "2026-03-25"
   (1 day behind). toDateStr() always returns the LOCAL calendar date.
──────────────────────────────────────────────────────────────────── */
function toDateStr(d) {
  if (!d) return null;
  const s = String(d).trim();
  if (!s) return null;
  // Already a plain YYYY-MM-DD — use as-is, no timezone math needed
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const dt = new Date(s);
  // Any input the JS Date parser cannot interpret (e.g. the literal
  // 'no-date' fallback key, malformed strings, or non-date placeholders)
  // must surface as null so callers can decide on a label instead of
  // getting a partial / unparseable string back.
  if (isNaN(dt)) return null;
  // Format in LOCAL timezone (getFullYear/Month/Date, not UTC equivalents)
  const y  = dt.getFullYear();
  const m  = String(dt.getMonth() + 1).padStart(2, '0');
  const dy = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${dy}`;
}

// `toDateStr` formats in the user's local timezone, which is what every form
// date input and `rowStatus` check expects. `new Date().toISOString().slice(0,10)`
// is UTC-truncated and can be off by a day for IST users at midnight. Today is
// computed per call (see rowStatus), not frozen at module load, so a page
// left open overnight does not keep yesterday's notion of "active".

function getTomorrow() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return toDateStr(d);
}
function dateMinus1(s) {
  const [y, m, dy] = s.split('-').map(Number);
  const d = new Date(y, m - 1, dy);
  d.setDate(d.getDate() - 1);
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}
// `unknownText` — shown when a value is provided but unparseable, e.g. a
// legacy row that was created before start_date became mandatory. This is
// distinct from `null` (which historically means "ongoing / no end").
function fmtDate(d, { unknownText = '—' } = {}) {
  if (d == null || d === '') return 'Ongoing';
  const s = toDateStr(d);
  if (!s) return unknownText;
  const [y, mo, dy] = s.split('-').map(Number);
  // Guard against partial / non-numeric slices leaking through `toDateStr`
  // (defence-in-depth — the regex above should already catch them).
  if (!Number.isFinite(y) || !Number.isFinite(mo) || !Number.isFinite(dy)) return unknownText;
  const dt = new Date(y, mo - 1, dy);
  if (isNaN(dt)) return unknownText;
  return dt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
}

/* ─── Value display helpers ───────────────────────────────────── */
function fmtPriceRange(min, max) {
  const lo = Number.isFinite(+min) ? +min : 0;
  const hi = Number.isFinite(+max) ? +max : 999999;
  if (lo === 0 && hi >= 999990) return 'All prices';
  if (hi >= 999990) return `≥ ₹${lo.toLocaleString('en-IN')}`;
  if (lo === 0) return `₹0 – ₹${hi.toLocaleString('en-IN')}`;
  return `₹${lo.toLocaleString('en-IN')} – ₹${hi.toLocaleString('en-IN')}`;
}
// Percent text without float-noise tails: 0.14 * 100 is 14.000000000000002,
// whose toFixed(2) "14.00" must become "14", not "14.".
function pctText(pct) {
  return pct.toFixed(2).replace(/\.?0+$/, '');
}
function fmtVal(v) {
  const n = +v;
  if (!Number.isFinite(n)) return '—';
  if (n === 0) return '₹0';
  if (n > 0 && n < 1) {
    return `${pctText(n * 100)}%`;
  }
  return `₹${n % 1 === 0 ? n.toFixed(0) : n.toFixed(2)}`;
}
// For percentage-based rates (commission, collection_fee) where 0 means "0%", not "₹0"
// A rate can never be negative, so values below the noise floor (including
// negative OCR/float noise such as -0.0007) display as 0%.
function fmtPct(v) {
  const n = +v;
  if (!Number.isFinite(n)) return '—';
  if (n < 0.0005) return '0%';
  if (Math.abs(n) < 1) {
    return `${pctText(n * 100)}%`;
  }
  // Already stored as a percentage (e.g. 14 means 14%)
  return `${n % 1 === 0 ? n.toFixed(0) : n.toFixed(2)}%`;
}
// Collection fee: FK mixes flat ₹0 and 0% in the same table — must distinguish
function fmtCollVal(v, type) {
  const n = +v;
  if (!Number.isFinite(n)) return '—';
  if (type === 'flat') return n === 0 ? '₹0' : `₹${n % 1 === 0 ? n.toFixed(0) : n.toFixed(2)}`;
  if (n < 0.0005) return '0%';
  if (n >= 1) return `${n % 1 === 0 ? n.toFixed(0) : pctText(n)}%`;
  return `${pctText(n * 100)}%`;
}

// Excel starter sheet for one fee type (backend builds per-type columns).
async function downloadFeeTemplate(type, marketplace, sellerAccount) {
  const blob = await downloadRateCardTemplate(marketplace, sellerAccount, type);
  const url = window.URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.setAttribute('download', `RateCard_${type}_Template.xlsx`);
  document.body.appendChild(link);
  link.click();
  link.parentNode.removeChild(link);
  window.URL.revokeObjectURL(url);
}

/* ─── Row status (uses toDateStr to avoid timezone offset) ───── */
function rowStatus(row, date = toDateStr(new Date())) {
  const from = toDateStr(row.start_date);
  const to   = toDateStr(row.end_date);
  if (from && from > date) return 'future';
  if (to   && to   < date) return 'expired';
  return 'active';
}

/* ─── Marketplace definitions ─────────────────────────────────── */
// Shopsy is a selling framework of Flipkart: its rate rows are stored under
// 'shopsy', and the page reaches them from the Flipkart card, not a channel card.
// Defined with the link helpers so Payment Check can tell which marketplaces
// actually have a Rate Cards page (one list, never two that drift).
const MARKETPLACES = RATE_CARD_MARKETPLACES;

/* ─── Fee type configuration ──────────────────────────────────── */
const FEE_CONFIGS = {
  commission: {
    title: 'Commission',
    icon: Percent,
    color: 'indigo',
    description: 'Charged as % of seller price by order item value slab. Add brand-specific rows to override the generic rate.',
    tableHeaders: ['Brand', 'Order item value', 'Rate'],
    renderRow: r => [r.brand_name || 'All brands', fmtPriceRange(r.price_min, r.price_max), fmtPct(r.rate)],
    formFields: [
      { key: 'brand_name', label: 'Brand',  type: 'multi_brand', placeholder: 'All brands (generic rate)', flex: '1 1 160px',
        help: 'Leave empty = applies to all brands. Select multiple → saves one row per brand.' },
      { key: 'price_min',  label: 'From ₹', type: 'number', placeholder: '0',    flex: '1 1 70px', help: 'Slab starts at ₹' },
      { key: 'price_max',  label: 'To ₹',   type: 'number', placeholder: '∞',    flex: '1 1 70px', help: 'Leave blank = no upper limit' },
      { key: 'rate',       label: 'Rate',    type: 'number', placeholder: '0.14', flex: '1 1 80px', step: '0.0001',
        hint: 'Decimal: 0.14 = 14%, 0 = 0%', help: 'Enter as decimal: 14% → 0.14' },
    ],
    defaultSlab: () => ({ brand_name: [], price_min: '', price_max: '', rate: '' }),
    formHint: 'Commission rate as decimal — 0.14 = 14%, 0.05 = 5%, 0 = free. Add brand rows for brand-specific rates.',
  },
  fixed_fee: {
    title: 'Fixed fee',
    icon: Tag,
    color: 'violet',
    description: 'Flat ₹ per successful sale. Depends on seller tier (Bronze / Silver / Gold / Diamond).',
    tableHeaders: ['Seller tier', 'Order item value', 'Fee (₹)'],
    renderRow: r => [r.fulfilment_type || 'All', fmtPriceRange(r.price_min, r.price_max), fmtVal(r.rate)],
    formFields: [
      { key: 'fulfilment_type', label: 'Seller tier', type: 'select',
        options: ['Bronze', 'Silver', 'Gold', 'Diamond', 'All'], help: 'Your current seller tier' },
      { key: 'price_min', label: 'From ₹',  type: 'number', placeholder: '0'  },
      { key: 'price_max', label: 'To ₹',    type: 'number', placeholder: '∞'  },
      { key: 'rate',      label: 'Fee (₹)', type: 'number', placeholder: '6', step: '0.01',
        help: 'Flat rupee amount charged per order' },
    ],
    defaultSlab: () => ({ fulfilment_type: 'Silver', price_min: '', price_max: '', rate: '' }),
    formHint: 'Add one row per tier — e.g. Silver ₹6, Gold ₹4',
  },
  collection_fee: {
    title: 'Collection fee',
    icon: CreditCard,
    color: 'blue',
    description: 'Payment collection charges. FK mixes flat ₹ and % in the same table — use the ₹/% toggle per slab. Fulfilment rows are stored separately; the exact fulfilment slab wins, then the ALL slab.',
    tableHeaders: ['Fulfilment', 'Order item value', 'Prepaid', 'Postpaid (COD)'],
    renderRow: r => [
      r.fulfilment_type || 'ALL',
      fmtPriceRange(r.price_min, r.price_max),
      fmtCollVal(r.prepaid,  r.prepaid_type  || 'pct'),
      fmtCollVal(r.postpaid, r.postpaid_type || 'pct'),
    ],
    formFields: [
      { key: 'fulfilment_type', label: 'Fulfilment', type: 'select',
        options: ['ALL', 'FBF', 'NON_FBF', 'SELF_SHIP'], flex: '1 1 90px', help: 'FBF/Non-FBF if rates differ' },
      { key: 'price_min',  label: 'From ₹',        type: 'number', placeholder: '0',   flex: '1 1 70px' },
      { key: 'price_max',  label: 'To ₹',          type: 'number', placeholder: '∞',   flex: '1 1 70px' },
      { key: 'prepaid',    label: 'Prepaid',        type: 'number', placeholder: '0', step: '0.0001', flex: '1 1 80px',
        help: '% as decimal (0.003 = 0.3%) or flat ₹' },
      { key: 'prepaid_type',  label: 'Type', type: 'rate_type', flex: '0 0 60px' },
      { key: 'postpaid',   label: 'Postpaid (COD)', type: 'number', placeholder: '0', step: '0.0001', flex: '1 1 80px' },
      { key: 'postpaid_type', label: 'Type', type: 'rate_type', flex: '0 0 60px' },
    ],
    defaultSlab: () => ({ fulfilment_type: 'ALL', price_min: '', price_max: '',
      prepaid: '', postpaid: '', prepaid_type: 'pct', postpaid_type: 'pct' }),
    formHint: 'Toggle ₹/% per slab — FK uses ₹0 flat for some slabs and 0% for others (they differ!). % as decimal: 0.003 = 0.3%.',
  },
  pick_pack: {
    title: 'Pick & pack',
    icon: Package,
    color: 'cyan',
    description: 'Fulfillment fee per order. Use fulfilment type to differentiate FBA vs Flex vs FBF rates.',
    tableHeaders: ['Fulfilment type', 'Order item value', 'Fee (₹)'],
    renderRow: r => [r.fulfilment_type || 'ALL', fmtPriceRange(r.price_min, r.price_max), fmtVal(r.rate)],
    formFields: [
      { key: 'fulfilment_type', label: 'Fulfilment type', type: 'select',
        options: ['ALL','FBF','NON_FBF','FBA','FLEX','EASY_SHIP','SELF_SHIP'],
        help: 'ALL = applies to all types · FBA/FLEX for Amazon · FBF/NON_FBF for Flipkart' },
      { key: 'price_min', label: 'From ₹',  type: 'number', placeholder: '0' },
      { key: 'price_max', label: 'To ₹',    type: 'number', placeholder: '∞' },
      { key: 'rate',      label: 'Fee (₹)', type: 'number', placeholder: '0', step: '0.01',
        help: 'Flat ₹ charged per order for this fulfilment type' },
    ],
    defaultSlab: () => ({ fulfilment_type: 'ALL', price_min: '', price_max: '', rate: '' }),
    formHint: 'For Amazon: add FBA row (₹37–87) and FLEX row (₹30–78) separately per category. For Flipkart: use FBF / NON_FBF.',
  },
  reverse_shipping: {
    title: 'Reverse shipping',
    icon: RotateCcw,
    color: 'rose',
    description: 'Return pick-up charges. The matched rate uses order-item value, weight slab, and delivery zone.',
    tableHeaders: ['Order item value', 'Weight slab', 'Local (₹)', 'Zonal (₹)', 'National (₹)'],
    renderRow: r => [fmtPriceRange(r.price_min, r.price_max), r.weight_slab || '—', fmtVal(r.local_fee), fmtVal(r.zonal_fee), fmtVal(r.national_fee)],
    formFields: [
      { key: 'price_min', label: 'From ₹', type: 'number', placeholder: '0', flex: '1 1 70px',
        help: 'Order item value starts at this amount' },
      { key: 'price_max', label: 'To ₹', type: 'number', placeholder: 'No limit', flex: '1 1 70px',
        help: 'Leave blank when the band has no upper limit' },
      { key: 'weight_slab',  label: 'Weight slab',  type: 'text',   placeholder: 'e.g. 0–0.5 kg',
        help: 'e.g. 0-0.5kg / 0.5-1kg / 1-1.5kg' },
      { key: 'local_fee',    label: 'Local (₹)',    type: 'number', placeholder: '102', step: '0.01' },
      { key: 'zonal_fee',    label: 'Zonal (₹)',    type: 'number', placeholder: '122', step: '0.01' },
      { key: 'national_fee', label: 'National (₹)', type: 'number', placeholder: '162', step: '0.01',
        help: 'Highest charge — cross-state delivery' },
    ],
    defaultSlab: () => ({ price_min: '', price_max: '', weight_slab: '', local_fee: '', zonal_fee: '', national_fee: '' }),
    formHint: 'Add one row per order-value and weight band. Example: ₹0–500 / 0–0.5 kg, then ₹501+ / 0–0.5 kg.',
  },
  franchise_fee: {
    title: 'Franchise fee',
    icon: Building2,
    color: 'amber',
    description: 'Flat ₹ per order franchise fee charged by Flipkart for specific brands or categories. Included in GST basis.',
    tableHeaders: ['Category', 'Brand', 'Order item value', 'Fee (₹)'],
    renderRow: r => [r.category || 'ALL', r.brand_name || 'All brands', fmtPriceRange(r.price_min, r.price_max), fmtVal(r.rate)],
    formFields: [
      { key: 'brand_name', label: 'Brand',   type: 'text', placeholder: 'Pick or type brand…', flex: '1 1 150px',
        help: 'Leave blank = all brands under this category' },
      { key: 'price_min',  label: 'From ₹',  type: 'number', placeholder: '0',     flex: '1 1 70px' },
      { key: 'price_max',  label: 'To ₹',    type: 'number', placeholder: '∞',     flex: '1 1 70px' },
      { key: 'rate',       label: 'Fee (₹)', type: 'number', placeholder: '25.50', flex: '1 1 80px', step: '0.01',
        help: 'Flat ₹ charged per order as franchise fee' },
    ],
    defaultSlab: () => ({ brand_name: '', price_min: '', price_max: '', rate: '' }),
    formHint: 'Set brand-specific franchise fee — e.g. Youthnic = ₹25.50. Leave brand blank for a catch-all rate.',
  },
};

// Primary-action background per fee type (FEE_CONFIGS[type].color).
// Module-level so every component that renders fee actions shares one map.
// Every shade keeps white button text at >= 4.5:1 contrast (WCAG AA), which
// is why cyan and amber use 700: their 600 shades are ~3.7:1 and ~3.2:1.
const FEE_BUTTON_BG = {
  indigo: 'bg-primary',
  violet: 'bg-violet-600',
  blue: 'bg-blue-600',
  cyan: 'bg-cyan-700',
  rose: 'bg-rose-600',
  amber: 'bg-amber-700',
};

const TABS = ['commission','fixed_fee', 'collection_fee', 'pick_pack', 'reverse_shipping', 'franchise_fee'];


// Franchise fee is optional (not all categories charge it)
const REQUIRED_FEE_TYPES = ['commission', 'fixed_fee', 'collection_fee', 'pick_pack', 'reverse_shipping'];

/* ─── Status badge ────────────────────────────────────────────── */
function StatusBadge({ status }) {
  const MAP = {
    active:  { bg: 'bg-emerald-100', text: 'text-emerald-700', dot: 'bg-emerald-500', label: 'Active now' },
    expired: { bg: 'bg-surface-container',   text: 'text-secondary',   dot: 'bg-surface-container-highest',   label: 'Expired' },
    future:  { bg: 'bg-blue-100',    text: 'text-blue-700',    dot: 'bg-blue-500',     label: 'Upcoming' },
    // Running today but overridden by a later period that overlaps it.
    superseded: { bg: 'bg-amber-100', text: 'text-amber-800',  dot: 'bg-amber-500',    label: 'Superseded' },
  };
  const s = MAP[status] || MAP.expired;
  return (
    <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-2xs font-medium ${s.bg} ${s.text}`}>
      <span className={`w-1.5 h-1.5 rounded-full ${s.dot}`} />
      {s.label}
    </span>
  );
}

/* ─── Rate slab table ─────────────────────────────────────────── */
function RateSlabTable({ rows, config, compact = false }) {
  if (!rows || rows.length === 0) return null;
  return (
    <div className="overflow-x-auto">
    <table className="w-full min-w-[520px] text-sm">
      <thead>
        <tr className="border-b border-border">
          {config.tableHeaders.map(h => (
            <th key={h} className={`text-left text-2xs font-medium text-secondary pr-6 ${compact ? 'py-1.5' : 'py-2'}`}>{h}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((r, i) => {
          const cols = config.renderRow(r);
          return (
            <tr key={i} className="border-b border-border last:border-0 hover:bg-surface-container-low/50 transition-colors">
              {cols.map((c, j) => (
                <td key={j} className={`pr-6 ${compact ? 'py-1' : 'py-2'} ${j === cols.length - 1 ? 'font-semibold text-ink' : 'text-secondary'}`}>
                  {c}
                </td>
              ))}
            </tr>
          );
        })}
      </tbody>
    </table>
    </div>
  );
}

/* ─── Category card ───────────────────────────────────────────── */
function ModalSection({ step, title, children, className = '' }) {
  return (
    <section className={`rounded-xl border border-border/80 bg-surface-container-low/40 p-4 ${className}`}>
      <div className="flex items-center gap-2.5 mb-3">
        <span className="w-7 h-7 rounded-lg bg-primary text-on-primary text-xs font-medium flex items-center justify-center shadow-sm shrink-0">
          {step}
        </span>
        <h3 className="text-sm font-semibold text-ink">{title}</h3>
      </div>
      {children}
    </section>
  );
}

// Largest row id of a period (BIGINT ids may exceed Number precision).
function periodMaxId(rows) {
  return rows.reduce((max, r) => {
    try { const id = BigInt(r.id); return id > max ? id : max; } catch { return max; }
  }, 0n);
}

function CategoryCard({ category, allRows, config, onEdit, onEditPeriod, onCopyPeriod, onDelete, onClosePeriod }) {
  const [showHistory, setShowHistory] = useState(false);

  // Group rows into periods by start AND end date: a bounded period and an
  // open one that share a start date are two different periods.
  const periodMap = {};
  allRows.forEach(r => {
    const key = `${toDateStr(r.start_date) || 'no-date'}|${toDateStr(r.end_date) || 'open'}`;
    if (!periodMap[key]) periodMap[key] = [];
    periodMap[key].push(r);
  });
  const periodStart = key => toDateStr(periodMap[key][0].start_date) || '';
  // Latest start first (a period without a start date is the oldest); ties go
  // to the most recently saved period — the same order fee lookups use.
  const sortedPeriods = Object.keys(periodMap).sort((a, b) => {
    const byStart = periodStart(b).localeCompare(periodStart(a));
    if (byStart) return byStart;
    return periodMaxId(periodMap[b]) > periodMaxId(periodMap[a]) ? 1 : -1;
  });

  // Several periods can run today when an earlier one was never closed; the
  // latest one is the rate that is applied, the others are superseded.
  const activePeriods = sortedPeriods.filter(key => rowStatus(periodMap[key][0]) === 'active');
  const effectiveKey = activePeriods[0] || null;
  const supersededKeys = activePeriods.slice(1);
  const activeRows = effectiveKey ? periodMap[effectiveKey] : [];
  const activePeriodStart = effectiveKey ? (periodStart(effectiveKey) || null) : null;
  const closeEarlierOn = activePeriodStart ? dateMinus1(activePeriodStart) : null;

  return (
    <div className="bg-surface rounded-xl border border-border/80 shadow-card overflow-hidden hover:shadow-md transition-shadow">
      {/* Card header — clean white surface with a thin burgundy accent bar
          on the left so the category name reads as a strong, dark heading
          instead of being washed out against a pastel gradient. */}
      <div className="relative px-5 py-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between border-b border-border bg-surface">
        <span aria-hidden="true" className="absolute inset-y-0 left-0 w-1 bg-primary/85 rounded-r-sm" />
        <div className="pl-3">
          <h3 className="text-body-lg font-semibold text-ink">{category}</h3>
          {activePeriodStart ? (
            <p className="text-xs text-emerald-600 mt-0.5 flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-emerald-500 inline-block animate-pulse" />
              Active from {fmtDate(activePeriodStart)}
            </p>
          ) : activeRows.length > 0 ? (
            // Active rules exist but none of them carry a parseable start_date
            // (legacy data). Be honest about it instead of telling the user to
            // "add a rate".
            <p className="text-xs text-amber-600 mt-0.5 flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-amber-400 inline-block" />
              Active period has no start date on file — backfill it for cleaner history
            </p>
          ) : (
            <p className="text-xs text-amber-600 mt-0.5 flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-amber-400 inline-block" />
              No active rate for today — add one!
            </p>
          )}
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {sortedPeriods.length > 0 && (
            <button
              onClick={() => setShowHistory(v => !v)}
              className="inline-flex items-center gap-1.5 text-xs px-3 py-1.5 border border-border text-secondary rounded-lg hover:bg-surface-container focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:ring-offset-2 transition-colors whitespace-nowrap shrink-0"
            >
              <svg aria-hidden="true" className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
              {showHistory ? 'Hide' : 'History'} ({sortedPeriods.length})
            </button>
          )}
          <button
            onClick={() => onEdit(category, activeRows)}
            className="text-xs px-4 py-1.5 bg-primary text-on-primary rounded-lg hover:bg-primary/90 active:bg-primary focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:ring-offset-2 flex items-center gap-1.5 font-medium shadow-sm transition-colors"
          >
            <svg aria-hidden="true" className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
            </svg>
            New rate period
          </button>
        </div>
      </div>

      {supersededKeys.length > 0 && (
        <div className="mx-5 mt-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900" role="status">
          <p className="font-medium tabular-nums">
            {supersededKeys.length} earlier period{supersededKeys.length > 1 ? 's are' : ' is'} still open and overlap{supersededKeys.length > 1 ? '' : 's'} the current rate
            {activePeriodStart ? ` from ${fmtDate(activePeriodStart)}` : ''}.
          </p>
          <p className="mt-0.5 text-amber-800">Fee calculations use the current rate. Close the earlier period so the history stays clean.</p>
          <ul className="mt-2 space-y-1.5">
            {supersededKeys.map(key => {
              const pRows = periodMap[key];
              const start = toDateStr(pRows[0].start_date);
              const end = toDateStr(pRows[0].end_date);
              const canClose = closeEarlierOn && (!start || closeEarlierOn >= start);
              return (
                <li key={key} className="flex flex-wrap items-center justify-between gap-2">
                  <span className="tabular-nums">{start ? fmtDate(start) : 'No start date'} → {fmtDate(end)} · {pRows.length} row{pRows.length > 1 ? 's' : ''}</span>
                  {canClose ? (
                    <button
                      type="button"
                      onClick={() => onClosePeriod(category, pRows, closeEarlierOn)}
                      className="rounded-lg border border-amber-300 bg-surface px-2.5 py-1 font-medium text-amber-900 tabular-nums hover:bg-amber-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                    >
                      Close on {fmtDate(closeEarlierOn)}
                    </button>
                  ) : (
                    <span className="text-amber-800">Starts the same day — edit or delete it in History</span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {/* Active rates */}
      {activeRows.length > 0 ? (
        <div className="px-5 py-4">
          <RateSlabTable rows={activeRows} config={config} />
        </div>
      ) : (
        <div className="px-5 py-5 text-sm text-secondary italic text-center">
          No active rates — click <strong className="font-medium text-primary not-italic">New rate period</strong> to add
        </div>
      )}

      {/* Rate history */}
      {showHistory && (
        <div className="border-t border-border divide-y divide-border bg-surface-container-low/60">
          {sortedPeriods.map(periodKey => {
            const pRows  = periodMap[periodKey];
            const st     = supersededKeys.includes(periodKey) ? 'superseded' : rowStatus(pRows[0]);
            const endStr = toDateStr(pRows[0].end_date);
            const startLabel = toDateStr(pRows[0].start_date)
              ? fmtDate(pRows[0].start_date)
              : 'No start date';
            return (
              <div key={periodKey} className={`transition-colors ${st === 'active' ? 'bg-emerald-50/50' : ''}`}>
                <div className="px-5 py-3 flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <StatusBadge status={st} />
                    <span className="text-xs text-secondary font-medium tabular-nums">
                      {startLabel}
                      <span className="text-secondary font-normal mx-1">→</span>
                      {fmtDate(endStr)}
                    </span>
                    <span className="text-2xs text-secondary tabular-nums">{pRows.length} row{pRows.length > 1 ? 's' : ''}</span>
                  </div>
                  <div className="flex items-center gap-2.5">
                    {/* ── Copy Period ── */}
                    <button
                      onClick={() => onCopyPeriod(category, pRows)}
                      className="flex items-center gap-1 text-2xs text-secondary hover:text-ink font-medium transition-colors"
                      title="Copy these slabs to a new period or different category"
                    >
                      <svg aria-hidden="true" className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                      </svg>
                      Copy
                    </button>
                    <span className="text-surface">|</span>
                    {/* ── Edit Period ── */}
                    <button
                      onClick={() => onEditPeriod(category, pRows)}
                      className="flex items-center gap-1 text-2xs text-primary hover:text-primary font-medium transition-colors"
                      title="Edit this period's dates and rates"
                    >
                      <svg aria-hidden="true" className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
                      </svg>
                      Edit
                    </button>
                    <span className="text-surface">|</span>
                    <button
                      onClick={() => onDelete(pRows.map(r => r.id))}
                      className="text-2xs text-rose-700 hover:text-rose-800 font-medium transition-colors"
                      title="Delete this period from database"
                    >
                      Delete
                    </button>
                  </div>
                </div>
                <div className="px-5 pb-4">
                  <RateSlabTable rows={pRows} config={config} compact />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* ─── Category selector dropdown ──────────────────────────────── */
function CategorySelector({ marketplace, sellerAccount = 'default', value, onChange, disabled }) {
  const [cats, setCats]         = useState([]);
  const [catsLoading, setCatsL] = useState(false);
  const [addMode, setAddMode]   = useState(false);

  useEffect(() => {
    if (disabled) return;
    let cancelled = false;
    setCatsL(true);
    fetchRateCardCategoryList(marketplace, sellerAccount)
      .then(d => { if (!cancelled) setCats(d.categories || []); })
      .catch(() => {})
      .finally(() => { if (!cancelled) setCatsL(false); });
    return () => { cancelled = true; };
  }, [marketplace, sellerAccount, disabled]);

  if (disabled) {
    return (
      <div className="bg-surface-container-low border border-border rounded-xl px-4 py-3 text-sm text-ink font-medium flex items-center gap-2">
        <svg aria-hidden="true" className="w-4 h-4 text-outline" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
        </svg>
        {value}
        <span className="text-2xs text-secondary ml-auto font-normal">locked while editing</span>
      </div>
    );
  }

  if (addMode) {
    return (
      <div className="space-y-2">
        <div className="flex gap-2">
          <input
            autoFocus
            value={value}
            onChange={e => onChange(e.target.value)}
            placeholder="Type new category name e.g. Ethnic Wear"
            className="flex-1 text-sm border-2 border-primary rounded-xl px-4 py-2.5 focus:ring-2 focus:ring-primary outline-none"
          />
          <button type="button" onClick={() => { setAddMode(false); onChange(''); }}
            className="px-3 py-2 text-xs border border-border rounded-xl text-secondary hover:bg-surface-container-low whitespace-nowrap">
            ← Back
          </button>
        </div>
        <p className="text-2xs text-primary flex items-center gap-1.5">
          <svg aria-hidden="true" className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
          New category will be created for {MARKETPLACES.find(m => m.id === marketplace)?.label || marketplace}
        </p>
      </div>
    );
  }

  return (
    <div className="relative">
      <select
        value={value || ''}
        onChange={e => {
          if (e.target.value === '__new__') { setAddMode(true); onChange(''); }
          else onChange(e.target.value);
        }}
        className="w-full text-sm border border-border rounded-xl px-4 py-3 pr-10 focus:ring-2 focus:ring-primary/50 focus:border-primary outline-none appearance-none bg-surface font-medium text-ink shadow-sm"
      >
        <option value="">Select a category from your orders…</option>
        {catsLoading && <option disabled>Loading…</option>}
        {cats.map(c => <option key={c} value={c}>{c}</option>)}
        <option disabled>──────────────</option>
        <option value="__new__">✚ Add new category…</option>
      </select>
      <svg aria-hidden="true" className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 text-outline pointer-events-none" fill="none" viewBox="0 0 24 24" stroke="currentColor">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
      </svg>
    </div>
  );
}

/* ─── Additional Categories Selector (multi-apply) ───────────────
   Lets user check multiple categories that share the same slabs.
   Only shown in Add / Copy mode (not edit mode).
──────────────────────────────────────────────────────────────────── */
function AdditionalCategoriesSelector({ marketplace, sellerAccount = 'default', primaryCategory, value, onChange }) {
  const [cats, setCats]  = useState([]);
  const [open, setOpen]  = useState(value.length > 0);
  const [loading, setLd] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLd(true);
    fetchRateCardCategoryList(marketplace, sellerAccount)
      .then(d => { if (!cancelled) setCats(d.categories || []); })
      .catch(() => {})
      .finally(() => { if (!cancelled) setLd(false); });
    return () => { cancelled = true; };
  }, [open, marketplace, sellerAccount]);

  const available = cats.filter(c => c !== primaryCategory);

  if (!open && value.length === 0) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="w-full text-left text-xs px-4 py-2.5 border-2 border-dashed border-border rounded-xl text-secondary hover:border-primary hover:text-primary flex items-center gap-2 transition-colors group mt-2"
      >
        <svg aria-hidden="true" className="w-4 h-4 group-hover:scale-110 transition-transform" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z" />
        </svg>
        Apply same slabs to multiple categories at once — click to select
      </button>
    );
  }

  return (
    <div className="mt-2 rounded-xl border-2 border-primary bg-primary-container/40 p-3">
      <div className="flex items-center justify-between mb-2.5">
        <span className="text-xs font-medium text-primary flex items-center gap-1.5">
          <svg aria-hidden="true" className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z" />
          </svg>
          Also apply to {value.length > 0 ? <span className="bg-primary text-on-primary px-1.5 py-0.5 rounded-full text-2xs ml-1 tabular-nums">{value.length} selected</span> : 'other categories'}
        </span>
        <button
          type="button"
          onClick={() => { setOpen(false); onChange([]); }}
          className="inline-flex items-center gap-1 rounded-md text-2xs font-medium text-secondary transition-colors hover:text-rose-500 focus-visible:ring-2 focus-visible:ring-primary/40"
        >
          <span className="material-symbols-outlined text-[14px]" aria-hidden="true">close</span>
          Clear & close
        </button>
      </div>
      {loading ? (
        <p className="text-xs text-secondary py-2 text-center">Loading categories…</p>
      ) : available.length === 0 ? (
        <p className="text-xs text-secondary py-1 text-center">No other categories found for this marketplace</p>
      ) : (
        <div className="max-h-44 overflow-y-auto space-y-0.5 rounded-lg border border-primary bg-surface">
          {available.map(cat => {
            const checked = value.includes(cat);
            return (
              <label key={cat} className={`flex items-center gap-2.5 px-3 py-2 cursor-pointer transition-colors border-b border-border last:border-0 ${checked ? 'bg-primary-container' : 'hover:bg-surface-container-low'}`}>
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={e => onChange(e.target.checked ? [...value, cat] : value.filter(c => c !== cat))}
                  className="w-3.5 h-3.5 text-primary rounded border-border cursor-pointer"
                />
                <span className={`text-xs font-medium flex-1 ${checked ? 'text-primary' : 'text-secondary'}`}>{cat}</span>
                {checked && (
                  <span className="material-symbols-outlined shrink-0 text-[16px] text-primary" aria-hidden="true">check</span>
                )}
              </label>
            );
          })}
        </div>
      )}
      {value.length > 0 && (
        <div className="mt-2 pt-2 border-t border-primary flex flex-wrap gap-1.5">
          {value.map(cat => (
            <span key={cat} className="inline-flex items-center gap-1 px-2 py-0.5 bg-primary text-on-primary text-2xs font-medium rounded-full">
              {cat}
              <button type="button" onClick={() => onChange(value.filter(c => c !== cat))} aria-label={`Remove ${cat}`} className="ml-0.5 inline-flex h-4 w-4 items-center justify-center rounded-full leading-none hover:text-red-300 focus-visible:ring-2 focus-visible:ring-white/80">
                <span className="material-symbols-outlined text-[12px]" aria-hidden="true">close</span>
              </button>
            </span>
          ))}
        </div>
      )}
      <p className="text-2xs text-primary mt-2">
        Rates will be saved separately for each category — same slabs, same dates, one click
      </p>
    </div>
  );
}

/* ─── FormHintTip — inline ℹ icon with hover tooltip ─────────────
   Replaces the yellow formHint block. Small, unobtrusive.
──────────────────────────────────────────────────────────────────── */
function FormHintTip({ hint }) {
  const [show, setShow] = useState(false);
  return (
    <div className="mt-2 flex justify-end">
      <div className="relative inline-block">
        <button
          type="button"
          onMouseEnter={() => setShow(true)}
          onMouseLeave={() => setShow(false)}
          onFocus={() => setShow(true)}
          onBlur={() => setShow(false)}
          className="flex items-center gap-1 text-2xs text-secondary hover:text-primary transition-colors"
        >
          <svg aria-hidden="true" className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/>
          </svg>
          <span>Tip</span>
        </button>
        {show && (
          <div className="absolute bottom-full right-0 mb-2 w-64 bg-primary text-on-primary text-2xs rounded-xl px-3 py-2.5 shadow-xl leading-relaxed z-50 pointer-events-none">
            <div className="absolute bottom-0 right-3 translate-y-full w-0 h-0 border-l-4 border-r-4 border-t-4 border-l-transparent border-r-transparent border-t-primary" />
            {hint}
          </div>
        )}
      </div>
    </div>
  );
}

/* ─── Brand Combobox ─────────────────────────────────────────────
   Searchable dropdown backed by live brand list from orders.
   Typing filters the list; chevron opens full list; × clears.
──────────────────────────────────────────────────────────────────── */
function BrandCombobox({ id, value, onChange, brandList, onRefreshBrands, placeholder }) {
  const [open, setOpen]       = useState(false);
  const [query, setQuery]     = useState('');
  const [syncing, setSyncing] = useState(false);
  const [syncMsg, setSyncMsg] = useState(null);
  // dropPos: { top, left, width } for fixed-position dropdown (escapes overflow:hidden scroll parent)
  const [dropPos, setDropPos] = useState(null);
  const rootRef  = useRef(null);
  const inputRef = useRef(null);

  // Recalculate dropdown position whenever it opens or the window scrolls/resizes
  useEffect(() => {
    if (!open || !rootRef.current) { setDropPos(null); return; }
    function calcPos() {
      const r = rootRef.current?.getBoundingClientRect();
      if (r) setDropPos({ top: r.bottom + 4, left: r.left, width: r.width });
    }
    calcPos();
    window.addEventListener('scroll', calcPos, true);
    window.addEventListener('resize', calcPos);
    return () => {
      window.removeEventListener('scroll', calcPos, true);
      window.removeEventListener('resize', calcPos);
    };
  }, [open]);

  // Close on outside click
  useEffect(() => {
    if (!open) return;
    const h = e => {
      if (rootRef.current && !rootRef.current.contains(e.target)) {
        setOpen(false); setQuery('');
      }
    };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, [open]);

  async function handleSync(e) {
    e.stopPropagation();
    setSyncing(true); setSyncMsg(null);
    try {
      const r = await backfillBrands(false);
      setSyncMsg(`✓ ${r.ordersUpdated} updated · ${r.brandCount} brands`);
      if (onRefreshBrands) onRefreshBrands();
    } catch (err) {
      setSyncMsg('Warning: ' + (err?.response?.data?.error || err.message));
    }
    setSyncing(false);
  }

  const filtered = query
    ? brandList.filter(b => b.toLowerCase().includes(query.toLowerCase()))
    : brandList;

  function select(b) { onChange(b); setOpen(false); setQuery(''); }

  function handleInputChange(e) {
    setQuery(e.target.value);
    onChange(e.target.value);
    if (!open) setOpen(true);
  }

  const showDrop = open && dropPos;

  return (
    <div ref={rootRef} className="relative">
      {/* ── Input row ── */}
      <div className={`flex items-center border-2 rounded-lg bg-surface transition-colors duration-150 ${
        open ? 'border-primary ring-2 ring-primary' : 'border-primary hover:border-primary'
      }`}>
        <input
          id={id}
          ref={inputRef}
          type="text"
          value={open ? query : (value || '')}
          onChange={handleInputChange}
          onFocus={() => { setOpen(true); setQuery(value || ''); }}
          placeholder={value && !open ? value : (brandList.length > 0 ? 'Pick or type brand…' : (placeholder || 'Brand name…'))}
          className="flex-1 text-xs px-2 py-2 outline-none bg-transparent min-w-0 text-ink font-medium"
        />
        {value && !open && (
          <button type="button"
            onMouseDown={e => { e.preventDefault(); onChange(''); }}
            className="px-1.5 text-outline hover:text-rose-500 transition-colors text-sm leading-none shrink-0"
            title="Clear — applies to all brands"
          >×</button>
        )}
        <button type="button"
          onMouseDown={e => e.preventDefault()}
          onClick={() => { setOpen(o => !o); setTimeout(() => inputRef.current?.focus(), 0); }}
          className="px-2 py-2 border-l border-primary text-primary/40 hover:text-primary transition-colors shrink-0"
        >
          <svg aria-hidden="true" className={`w-3 h-3 transition-transform duration-150 ${open ? 'rotate-180' : ''}`}
            fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M19 9l-7 7-7-7"/>
          </svg>
        </button>
      </div>

      {/* ── Dropdown — fixed position so it escapes overflow:hidden scroll containers ── */}
      {showDrop && (
        <div
          style={{ position: 'fixed', top: dropPos.top, left: dropPos.left, width: dropPos.width, zIndex: 9999 }}
          className="bg-surface border border-border rounded-xl shadow-2xl overflow-hidden"
        >
          {/* "All brands" row always at top */}
          <button type="button"
            onMouseDown={e => e.preventDefault()}
            onClick={() => select('')}
            className={`w-full text-left px-3 py-2.5 text-xs border-b border-border transition-colors flex items-center gap-2.5 ${
              !value ? 'bg-surface-container-low text-secondary font-medium' : 'text-secondary hover:bg-surface-container-low'
            }`}
          >
            <span className="w-5 h-5 rounded-full bg-surface-container-high flex items-center justify-center text-2xs shrink-0 font-medium text-secondary">∀</span>
            <span>All brands (generic rate)</span>
            {!value && <svg aria-hidden="true" className="w-3.5 h-3.5 text-primary ml-auto shrink-0" fill="currentColor" viewBox="0 0 20 20">
              <path fillRule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clipRule="evenodd"/>
            </svg>}
          </button>

          {/* Brand list */}
          <div className="max-h-48 overflow-y-auto overscroll-contain">
            {filtered.length === 0 ? (
              <div className="px-3 py-3 text-center">
                <p className="text-xs font-medium text-secondary">{query ? `"${query}"` : 'No brands yet'}</p>
                <p className="text-2xs text-secondary mt-0.5 leading-tight">
                  {query ? 'Will be saved as new brand' : 'Click "Sync" below to load from SKU master'}
                </p>
              </div>
            ) : filtered.map(b => (
              <button key={b} type="button"
                onMouseDown={e => e.preventDefault()}
                onClick={() => select(b)}
                className={`w-full text-left px-3 py-2.5 text-xs transition-colors flex items-center gap-2.5 ${
                  value === b
                    ? 'bg-primary-container text-primary font-medium'
                    : 'text-ink hover:bg-primary-container hover:text-primary'
                }`}
              >
                <span className={`w-5 h-5 rounded-full text-2xs flex items-center justify-center shrink-0 font-medium ${
                  value === b ? 'bg-primary text-on-primary' : 'bg-surface-container text-secondary'
                }`}>{b[0]?.toUpperCase()}</span>
                <span className="flex-1 truncate">{b}</span>
                {value === b && (
                  <svg aria-hidden="true" className="w-3.5 h-3.5 text-primary shrink-0" fill="currentColor" viewBox="0 0 20 20">
                    <path fillRule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clipRule="evenodd"/>
                  </svg>
                )}
              </button>
            ))}
          </div>

          {/* Footer: status + sync button */}
          <div className="border-t border-border bg-surface-container-low px-3 py-2 flex items-center gap-2">
            <p className="text-2xs flex-1 min-w-0 truncate tabular-nums">
              {syncMsg
                ? <span className={syncMsg.startsWith('✓') ? 'text-emerald-600 font-medium' : 'text-rose-500'}>{syncMsg}</span>
                : <span className="text-secondary">{brandList.length > 0 ? `${brandList.length} brand${brandList.length !== 1 ? 's' : ''} from orders` : 'No brands — click Sync'}</span>}
            </p>
            <button type="button"
              onMouseDown={e => e.preventDefault()}
              onClick={handleSync}
              disabled={syncing}
              className="shrink-0 text-2xs px-2.5 py-1 rounded-lg bg-primary text-on-primary hover:bg-primary disabled:opacity-60 transition-colors font-medium flex items-center gap-1 whitespace-nowrap"
              title="Sync brand names from SKU master → orders table"
            >
              <svg aria-hidden="true" className={`w-2.5 h-2.5 ${syncing ? 'animate-spin' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"/>
              </svg>
              {syncing ? 'Syncing…' : 'Sync'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/* ─── Multi-Brand Select ─────────────────────────────────────────
   Like BrandCombobox but allows selecting multiple brands.
   Saves as chips; on form-save each brand becomes its own DB row.
──────────────────────────────────────────────────────────────────── */
function MultiBrandSelect({ id, value = [], onChange, brandList, onRefreshBrands, placeholder }) {
  const [open, setOpen]       = useState(false);
  const [query, setQuery]     = useState('');
  const [syncing, setSyncing] = useState(false);
  const [syncMsg, setSyncMsg] = useState(null);
  const [dropPos, setDropPos] = useState(null);
  const rootRef  = useRef(null);
  const inputRef = useRef(null);
  const queryRef = useRef('');
  const valueRef = useRef(value);
  queryRef.current = query;
  valueRef.current = value;

  // Recalculate dropdown position whenever it opens or window scrolls/resizes
  useEffect(() => {
    if (!open || !rootRef.current) { setDropPos(null); return; }
    function calcPos() {
      const r = rootRef.current?.getBoundingClientRect();
      if (r) setDropPos({ top: r.bottom + 4, left: r.left, width: r.width });
    }
    calcPos();
    window.addEventListener('scroll', calcPos, true);
    window.addEventListener('resize', calcPos);
    return () => {
      window.removeEventListener('scroll', calcPos, true);
      window.removeEventListener('resize', calcPos);
    };
  }, [open]);

  // Close on outside click
  useEffect(() => {
    if (!open) return;
    const h = e => {
      if (rootRef.current && !rootRef.current.contains(e.target)) {
        commitTypedBrand();
        setOpen(false); setQuery('');
      }
    };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, [open]);

  async function handleSync(e) {
    e.stopPropagation();
    setSyncing(true); setSyncMsg(null);
    try {
      const r = await backfillBrands(false);
      setSyncMsg(`✓ ${r.ordersUpdated} updated · ${r.brandCount} brands`);
      if (onRefreshBrands) onRefreshBrands();
    } catch (err) {
      setSyncMsg('Warning: ' + (err?.response?.data?.error || err.message));
    }
    setSyncing(false);
  }

  const filtered = query
    ? brandList.filter(b => b.toLowerCase().includes(query.toLowerCase()))
    : brandList;

  function toggle(b) {
    if (value.includes(b)) onChange(value.filter(x => x !== b));
    // Clear the search text on select: it was only a filter for picking from
    // the list, and committing it on outside-click would add the partial
    // text as a second, unintended brand chip.
    else { onChange([...value, b]); setQuery(''); }
  }

  // A typed brand that is not in the orders list yet still saves (the empty
  // state in the dropdown promises this): commit it as a chip on Enter and
  // when the dropdown closes, instead of silently dropping the text. Reads
  // live refs because the outside-click handler closes over the render in
  // which the dropdown opened, before the user typed or picked anything.
  function commitTypedBrand(text = queryRef.current) {
    const b = text.trim();
    const current = valueRef.current;
    if (b && !current.some(v => v.toLowerCase() === b.toLowerCase())) onChange([...current, b]);
  }

  function removeChip(b, e) {
    e.preventDefault(); e.stopPropagation();
    onChange(value.filter(x => x !== b));
  }

  const showDrop = open && dropPos;

  return (
    <div ref={rootRef} className="relative">
      {/* ── Tag chips + search input ── */}
      <div
        className={`flex flex-wrap items-center gap-1 border-2 rounded-lg bg-surface px-2 py-1.5 min-h-[34px] cursor-text transition-colors duration-150 ${
          open ? 'border-primary ring-2 ring-primary' : 'border-primary hover:border-primary'
        }`}
        onClick={() => { setOpen(true); setTimeout(() => inputRef.current?.focus(), 0); }}
      >
        {value.map(b => (
          // Brand chip — burgundy tint via primary-container. The max-w
          // was 100px which clipped brand names like "Ethnic Junction" at
          // ~10 chars; 200px is enough for any brand label the marketplace
          // produces while still keeping the input usable on narrow rows.
          <span key={b} className="flex items-center gap-1 px-2 py-0.5 bg-primary-container text-primary rounded-md text-2xs font-medium whitespace-nowrap max-w-[200px] border border-primary/15">
            <span className="truncate">{b}</span>
            <button type="button"
              onMouseDown={e => e.preventDefault()}
              onClick={e => removeChip(b, e)}
              aria-label={`Remove ${b}`}
              className="text-primary/50 hover:text-primary leading-none shrink-0 ml-0.5 transition-colors"
            >×</button>
          </span>
        ))}
        <input
          id={id}
          ref={inputRef}
          type="text"
          value={query}
          onChange={e => setQuery(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); commitTypedBrand(); setQuery(''); } }}
          onFocus={() => setOpen(true)}
          placeholder={value.length === 0 ? (placeholder || 'All brands (generic rate)') : '+ add brand…'}
          className="flex-1 text-xs outline-none bg-transparent min-w-[60px] text-ink py-0.5"
        />
        <button type="button"
          onMouseDown={e => e.preventDefault()}
          onClick={e => { e.stopPropagation(); setOpen(o => !o); setTimeout(() => inputRef.current?.focus(), 0); }}
          className="text-primary/40 hover:text-primary transition-colors shrink-0 pl-1"
        >
          <svg aria-hidden="true" className={`w-3 h-3 transition-transform duration-150 ${open ? 'rotate-180' : ''}`}
            fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M19 9l-7 7-7-7"/>
          </svg>
        </button>
      </div>

      {/* ── Dropdown — fixed position to escape overflow:hidden scroll container ── */}
      {showDrop && (
        <div
          style={{ position: 'fixed', top: dropPos.top, left: dropPos.left, width: dropPos.width, zIndex: 9999 }}
          className="bg-surface border border-border rounded-xl shadow-2xl overflow-hidden"
        >
          {/* "All brands" (clear) row */}
          <button type="button"
            onMouseDown={e => e.preventDefault()}
            onClick={() => { onChange([]); setQuery(''); }}
            className={`w-full text-left px-3 py-2.5 text-xs border-b border-border transition-colors flex items-center gap-2.5 ${
              value.length === 0 ? 'bg-surface-container-low text-secondary font-medium' : 'text-secondary hover:bg-surface-container-low'
            }`}
          >
            <span className="w-5 h-5 rounded-full bg-surface-container-high flex items-center justify-center text-2xs shrink-0 font-medium text-secondary">∀</span>
            <span className="flex-1">All brands (generic rate)</span>
            {value.length === 0 && <svg aria-hidden="true" className="w-3.5 h-3.5 text-primary ml-auto shrink-0" fill="currentColor" viewBox="0 0 20 20">
              <path fillRule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clipRule="evenodd"/>
            </svg>}
          </button>

          {/* Brand list with multi-checkmarks */}
          <div className="max-h-48 overflow-y-auto overscroll-contain">
            {filtered.length === 0 ? (
              <div className="px-3 py-3 text-center">
                <p className="text-xs font-medium text-secondary">{query ? `"${query}"` : 'No brands yet'}</p>
                <p className="text-2xs text-secondary mt-0.5 leading-tight">
                  {query ? 'Not in orders yet — will still save' : 'Click "Sync" below to load from SKU master'}
                </p>
              </div>
            ) : filtered.map(b => {
              const sel = value.includes(b);
              return (
                <button key={b} type="button"
                  onMouseDown={e => e.preventDefault()}
                  onClick={() => toggle(b)}
                  className={`w-full text-left px-3 py-2.5 text-xs transition-colors flex items-center gap-2.5 ${
                    sel ? 'bg-primary-container text-primary font-medium' : 'text-ink hover:bg-primary-container hover:text-primary'
                  }`}
                >
                  <span className={`w-5 h-5 rounded-full text-2xs flex items-center justify-center shrink-0 font-medium ${
                    sel ? 'bg-primary text-on-primary' : 'bg-surface-container text-secondary'
                  }`}>{b[0]?.toUpperCase()}</span>
                  <span className="flex-1 truncate">{b}</span>
                  {/* checkbox-style indicator */}
                  <span className={`w-4 h-4 rounded border-2 flex items-center justify-center shrink-0 transition-colors ${
                    sel ? 'bg-primary border-primary' : 'border-border'
                  }`}>
                    {sel && <svg aria-hidden="true" className="w-2.5 h-2.5 text-white" fill="currentColor" viewBox="0 0 20 20">
                      <path fillRule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clipRule="evenodd"/>
                    </svg>}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Footer: count + sync */}
          <div className="border-t border-border bg-surface-container-low px-3 py-2 flex items-center gap-2">
            <p className="text-2xs flex-1 min-w-0 truncate tabular-nums">
              {syncMsg
                ? <span className={syncMsg.startsWith('✓') ? 'text-emerald-600 font-medium' : 'text-rose-500'}>{syncMsg}</span>
                : value.length > 0
                  ? <span className="text-primary font-medium">{value.length} selected → saves {value.length} row{value.length !== 1 ? 's' : ''}</span>
                  : <span className="text-secondary">{brandList.length > 0 ? `${brandList.length} brands from orders` : 'No brands — click Sync'}</span>}
            </p>
            <button type="button"
              onMouseDown={e => e.preventDefault()}
              onClick={handleSync}
              disabled={syncing}
              className="shrink-0 text-2xs px-2.5 py-1 rounded-lg bg-primary text-on-primary hover:bg-primary disabled:opacity-60 transition-colors font-medium flex items-center gap-1 whitespace-nowrap"
              title="Sync brand names from SKU master → orders table"
            >
              <svg aria-hidden="true" className={`w-2.5 h-2.5 ${syncing ? 'animate-spin' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"/>
              </svg>
              {syncing ? 'Syncing…' : 'Sync'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// Mirrors POST /rate-card/parse-image: PNG, JPEG, or WebP screenshots up to 6 MB.
const AI_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
const AI_IMAGE_MAX_MB = 6;

/* ─── Rate Period Drawer ──────────────────────────────────────────
   Modes:
   1. Add new period  — initialCategory='', editPeriodIds=null
   2. New rate for category — initialCategory set, editPeriodIds=null
   3. Edit existing period  — initialCategory set, editPeriodIds=[ids], initialFrom/To set
   4. Copy period     — isCopy=true, copyFromCategory set, category blank, slabs pre-filled
──────────────────────────────────────────────────────────────────── */
function RatePeriodDrawer({
  type, config, marketplace, sellerAccount = 'default',
  initialCategory,
  currentRows,
  editPeriodIds,      // array of row IDs to delete before re-inserting (edit mode)
  initialFrom,        // pre-fill effectiveFrom in edit mode
  initialTo,          // pre-fill endDate in edit mode
  isCopy,             // copy mode — slabs pre-filled, category unlocked, fresh dates
  copyFromCategory,   // source category label shown in subtitle
  onClose, onSaved,
}) {
  const isEditPeriod  = !!editPeriodIds?.length;   // editing an existing period
  const isEditing     = !!initialCategory;          // category is locked (not copy/add)
  const slabFieldId   = useId();

  const [category, setCategory]         = useState(initialCategory || '');
  const [extraCategories, setExtraCats] = useState([]);  // multi-apply
  // Editing a legacy period that has no start date must not default to
  // tomorrow: saving would replace the active rate with a future-dated one
  // and the current rate would vanish. The operator enters the real date.
  const [effectiveFrom, setFrom]        = useState(
    isEditPeriod ? (initialFrom || '') : (initialFrom || getTomorrow()),
  );
  const [endDate, setEndDate]           = useState(initialTo   || '');
  const [autoClose, setAutoClose]       = useState(!isEditPeriod);
  // Two-step save: first click snapshots the form into a preview; any edit
  // after that changes the key and drops back to the normal Save button.
  const [previewKey, setPreviewKey]     = useState(null);
  const [slabs, setSlabs]               = useState(
    currentRows.length > 0
      ? currentRows.map(r => {
          const slab = {};
          config.formFields.forEach(f => {
            if (f.type === 'multi_brand') {
              // Existing rows have a single string; wrap it in an array
              slab[f.key] = r[f.key] ? [r[f.key]] : [];
            } else {
              slab[f.key] = r[f.key] ?? '';
            }
          });
          return slab;
        })
      : [config.defaultSlab()]
  );
  const [saving, setSaving] = useState(false);
  const [saveProgress, setSaveProgress] = useState('');   // "Saving category 2 / 5…"
  const [err, setErr]       = useState(null);

  // ── Brand list for commission / franchise_fee brand dropdowns ────
  // 'd.brands' is the key returned by GET /api/filters (plural, not d.brand)
  const [brandList, setBrandList] = useState([]);
  function refreshBrandList() {
    fetchFilters()
      .then(d => setBrandList((d.brands || []).filter(Boolean).sort()))
      .catch(() => {});
  }
  useEffect(() => {
    if (type === 'commission' || type === 'franchise_fee') refreshBrandList();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [type]);

  const showAutoClose = !endDate && !isEditPeriod;
  const mpMeta = MARKETPLACES.find(m => m.id === marketplace) || MARKETPLACES[0];

  // ── AI Screenshot Parser ──────────────────────────────────────
  const [aiOpen, setAiOpen]       = useState(false);
  const fileInputRef     = useRef(null);
  const [aiImage, setAiImage]       = useState(null);   // data-URL preview
  const [aiImageB64, setAiB64]      = useState(null);   // base64 only (no prefix)
  const [aiMime, setAiMime]         = useState('image/png');
  const [aiParsing, setAiParsing]   = useState(false);
  const [aiMsg, setAiMsg]           = useState(null);   // { ok, text }
  // Server range checks for each parsed slab ({ errors, warnings }), in slab
  // order. A slab's entry is cleared once the admin edits it.
  const [slabChecks, setSlabChecks] = useState([]);

  function loadImageFile(file) {
    if (!file) return;
    if (!AI_IMAGE_TYPES.includes(file.type)) {
      setAiMsg({ ok: false, text: 'Use a PNG, JPEG, or WebP screenshot.' });
      setAiOpen(true);
      return;
    }
    if (file.size > AI_IMAGE_MAX_MB * 1024 * 1024) {
      setAiMsg({ ok: false, text: `Screenshot is larger than ${AI_IMAGE_MAX_MB} MB. Crop it to the rate table.` });
      setAiOpen(true);
      return;
    }
    setAiMime(file.type);
    const reader = new FileReader();
    reader.onload = e => {
      const dataUrl = e.target.result;
      setAiImage(dataUrl);
      // Strip the "data:image/...;base64," prefix
      setAiB64(dataUrl.split(',')[1]);
      setAiMsg(null);
      setAiOpen(true);
    };
    reader.readAsDataURL(file);
  }

  function handleImagePaste(e) {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        e.preventDefault();
        loadImageFile(item.getAsFile());
        return;
      }
    }
  }

  function handleFileDrop(e) {
    e.preventDefault();
    loadImageFile(e.dataTransfer.files[0]);
  }

  async function handleParseImage() {
    if (!aiImageB64) return;
    setAiParsing(true); setAiMsg(null);
    try {
      const { slabs: parsed, checks, count, modelUsed } = await parseRateCardImage({
        imageBase64: aiImageB64,
        mimeType:    aiMime,
        type,
      });

      // Guard against empty/undefined response from backend
      if (!Array.isArray(parsed) || parsed.length === 0) {
        setAiMsg({ ok: false, text: 'No slabs detected in the screenshot. Try a clearer image or enter slabs manually.' });
        setAiParsing(false);
        return;
      }

      let existingBrand = null;
      if (slabs.length > 0 && slabs[0].brand_name && slabs[0].brand_name.length > 0) {
        existingBrand = slabs[0].brand_name;
      }

      // Map parsed fields to form fields (strip unknown keys)
      const mapped = parsed.map(row => {
        const slab = config.defaultSlab();
        config.formFields.forEach(f => {
          if (f.key in row) slab[f.key] = row[f.key];
        });
        if (existingBrand && slab.brand_name !== undefined) {
          slab.brand_name = existingBrand;
        }
        return slab;
      });
      setSlabs(mapped);
      const parsedChecks = Array.isArray(checks) ? checks : [];
      setSlabChecks(parsedChecks);
      const flagged = parsedChecks.filter(c => c?.errors?.length || c?.warnings?.length).length;
      const modelLabel = modelUsed ? ` · via ${modelUsed}` : '';
      const flaggedLabel = flagged ? ` — ${flagged} need${flagged === 1 ? 's' : ''} a closer look (notes under each slab)` : '';
      setAiMsg({ ok: true, text: `✓ ${count} slabs extracted${modelLabel}${flaggedLabel} — check & adjust before saving` });
    } catch (e) {
      setAiMsg({ ok: false, text: e.response?.data?.error || e.message });
    }
    setAiParsing(false);
  }
  // ─────────────────────────────────────────────────────────────

  function addSlab()             { setSlabs(s => [...s, config.defaultSlab()]); }
  function removeSlab(i) {
    setSlabs(s => s.filter((_, j) => j !== i));
    setSlabChecks(c => c.filter((_, j) => j !== i));
  }
  function setSlabField(i, k, v) {
    setSlabs(s => s.map((row, j) => j === i ? { ...row, [k]: v } : row));
    setSlabChecks(c => c.map((check, j) => (j === i ? null : check)));
  }

  const formKey = JSON.stringify([category, effectiveFrom, endDate, slabs, extraCategories, autoClose]);
  const confirming = previewKey !== null && previewKey === formKey;
  const flaggedSlabs = slabChecks.filter(c => c?.errors?.length).length;
  const expandedRowCount = slabs.reduce((n, s) => n + (Array.isArray(s.brand_name) && s.brand_name.length ? s.brand_name.length : 1), 0);

  async function handleSave() {
    setErr(null);
    if (!category.trim())        { setErr('Please select or enter a category'); return; }
    if (!effectiveFrom) {
      setErr(isEditPeriod && !initialFrom
        ? 'This period has no start date on record. Enter the date this rate actually began.'
        : 'Effective from date is required');
      return;
    }
    // A one-day period (end = start) is valid: the API and the DB CHECK allow end_date >= start_date.
    if (endDate && endDate < effectiveFrom) { setErr('End date cannot be before the effective from date'); return; }
    if (slabs.length === 0)      { setErr('Add at least one slab/row'); return; }
    if (!confirming) { setPreviewKey(formKey); return; }
    setSaving(true); setSaveProgress('');
    try {
      // Expand multi-brand slabs: each selected brand becomes its own DB row
      const expandedSlabs = slabs.flatMap(s => {
        const brands = Array.isArray(s.brand_name) ? s.brand_name : [];
        if (brands.length === 0) return [{ ...s, brand_name: null }];
        return brands.map(b => ({ ...s, brand_name: b }));
      });

      const closedPeriods = [];
      // Rows the server saved but flagged as implausible (e.g. a percentage
      // on the wrong scale). Every category gets the same rows, so the first
      // response's warnings cover them all.
      let rowWarnings = [];
      if (isEditPeriod) {
        // The server deletes and re-inserts in one transaction, so a validation
        // or network error never leaves an edited rate period half deleted.
        setSaveProgress('Saving revised period…');
        const result = await saveRateCardPeriod(type, {
          category: category.trim(), marketplace, seller_account: sellerAccount,
          // Backend reads `start_date` / `end_date`. Renaming on the client
          // keeps the API contract consistent and stops every "edit" from
          // recording NULL dates (which is what previously wiped unrelated
          // historical rows that happened to share start_date IS NULL).
          start_date: effectiveFrom, end_date: endDate || null,
          replaceIds: editPeriodIds,
          rows: expandedSlabs,
        });
        rowWarnings = result?.rowWarnings || [];
      } else {
        // Build full category list — primary + any extras selected for multi-apply
        const allCats = [...new Set([category.trim(), ...extraCategories])].filter(Boolean);
        for (let i = 0; i < allCats.length; i++) {
          setSaveProgress(allCats.length > 1 ? `Saving ${i + 1} / ${allCats.length}: ${allCats[i]}…` : '');
          const result = await saveRateCardPeriod(type, {
            category: allCats[i], marketplace, seller_account: sellerAccount,
            start_date: effectiveFrom, end_date: endDate || null,
            // The server ends every earlier period still running on the new
            // start date, on the day before (only for open-ended periods).
            auto_close: showAutoClose && autoClose,
            rows: expandedSlabs,
          });
          if (result?.closed?.rows > 0) closedPeriods.push({ category: allCats[i], ...result.closed });
          if (i === 0) rowWarnings = result?.rowWarnings || [];
        }
      }
      onSaved({ closedPeriods, rowWarnings });
    } catch (e) {
      setErr(e.response?.data?.error || e.message);
    }
    setSaving(false); setSaveProgress('');
  }

  const btnColor = FEE_BUTTON_BG[config.color] || 'bg-primary';

  const drawerTitle = isEditPeriod
    ? `Edit period — ${initialCategory}`
    : isCopy
      ? `Copy rate period`
      : isEditing
        ? `New rate period — ${initialCategory}`
        : 'Add new rate period';

  const drawerSubtitle = isEditPeriod
    ? `Editing: ${fmtDate(initialFrom)} → ${fmtDate(initialTo || null)} · Changes saved to PostgreSQL`
    : isCopy
      ? `Copied from: ${copyFromCategory} · ${config.title} · ${mpMeta.label}`
      : `${config.title} · ${mpMeta.label}`;

  return (
    <>
      <div className="fixed inset-0 modal-backdrop z-40" onClick={onClose} />

      {/* Modal dialog — centered, scrollable */}
      <div
        className="fixed inset-0 z-50 flex items-center justify-center p-4"
        onPaste={handleImagePaste}
      >
        <div className="bg-surface rounded-2xl shadow-2xl w-full max-w-[800px] max-h-[92vh] flex flex-col overflow-hidden border border-border/80 ring-1 ring-border/5">

          {/* ── Gradient Header ── */}
          <div className={`px-5 sm:px-6 py-4 border-b border-border shrink-0 ${isEditPeriod ? 'bg-gradient-to-r from-amber-50 to-orange-50' : isCopy ? 'bg-gradient-to-r from-teal-50 to-emerald-50' : 'bg-gradient-to-r from-primary-container via-white to-blue-50'}`}>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className={`w-10 h-10 rounded-xl flex items-center justify-center shadow-sm ${
                  isEditPeriod ? 'bg-amber-100 text-amber-700' : isCopy ? 'bg-teal-100 text-teal-700' : 'bg-primary-container text-primary'
                }`}>
                  {isEditPeriod ? <Pencil className="w-5 h-5" aria-hidden="true" /> : isCopy ? <Copy className="w-5 h-5" aria-hidden="true" /> : <config.icon className="w-5 h-5" aria-hidden="true" />}
                </div>
                <div>
                  <h2 className="text-ink text-headline-md">{drawerTitle}</h2>
                  <p className="text-xs text-secondary mt-0.5">{drawerSubtitle}</p>
                </div>
              </div>
              <button type="button" aria-label="Close" onClick={onClose} className="w-8 h-8 rounded-full bg-surface-container hover:bg-surface-container-high flex items-center justify-center text-secondary transition-colors">
                <svg aria-hidden="true" className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12"/>
                </svg>
              </button>
            </div>
            {isEditPeriod && (
              <div className="mt-3 inline-flex items-center gap-1.5 text-2xs bg-amber-100 text-amber-800 px-2.5 py-1 rounded-lg font-medium border border-amber-200">
                <svg aria-hidden="true" className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-2.5L13.732 4c-.77-.833-1.964-.833-2.732 0L3.07 16.5c-.77.833.192 2.5 1.732 2.5z" />
                </svg>
                Edit mode — old period will be deleted and replaced in DB
              </div>
            )}
            {isCopy && (
              <div className="mt-2 inline-flex items-center gap-1.5 text-2xs bg-teal-100 text-teal-800 px-2.5 py-1 rounded-full font-medium">
                <svg aria-hidden="true" className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                </svg>
                Copy mode — slabs pre-filled, pick new category &amp; dates
              </div>
            )}
          </div>

          {/* ── Scrollable body ── */}
          <div className="flex-1 overflow-y-auto px-5 sm:px-6 py-5 space-y-4">

          {/* Step progress */}
          <div className="flex items-center gap-1 mb-1">
            {['Category', 'Dates', 'Slabs'].map((label, i) => (
              <div key={label} className="flex items-center flex-1 min-w-0">
                <div className={`flex items-center gap-1.5 text-2xs font-medium truncate ${
                  (i === 0 && category) || (i === 1 && effectiveFrom) || (i === 2 && slabs.length > 0)
                    ? 'text-primary' : 'text-secondary'
                }`}>
                  <span className={`w-5 h-5 rounded-full flex items-center justify-center text-2xs shrink-0 ${
                    (i === 0 && category) || (i === 1 && effectiveFrom) || (i === 2 && slabs.length > 0)
                      ? 'bg-primary text-on-primary' : 'bg-surface-container-high text-secondary'
                  }`}>{i + 1}</span>
                  <span className="hidden sm:inline">{label}</span>
                </div>
                {i < 2 && <div className="flex-1 h-px bg-surface-container-high mx-2" />}
              </div>
            ))}
          </div>

          {/* Section 1: Category */}
          <ModalSection step="1" title="Category">
            <CategorySelector
              marketplace={marketplace}
              sellerAccount={sellerAccount}
              value={category}
              onChange={setCategory}
              disabled={isEditing}
            />
            {!isEditing && (
              <>
                <p className="text-2xs text-secondary mt-2 leading-relaxed">
                  Loaded from your actual {mpMeta.label} orders — rates always match reconciliation reports.
                </p>
                <AdditionalCategoriesSelector
                  marketplace={marketplace}
                  sellerAccount={sellerAccount}
                  primaryCategory={category}
                  value={extraCategories}
                  onChange={setExtraCats}
                />
                {extraCategories.length > 0 && (
                  <div className="mt-2 text-2xs text-primary font-medium bg-primary-container border border-primary rounded-lg px-3 py-2 tabular-nums">
                    Will save identical slabs for {1 + extraCategories.length} categories
                  </div>
                )}
              </>
            )}
          </ModalSection>

          {/* Section 2: Dates */}
          <ModalSection step="2" title="Rate period dates">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label htmlFor="rate-period-from" className="block text-xs font-medium text-secondary mb-1.5">
                  Effective from <span className="text-rose-500">*</span>
                </label>
                <input
                  id="rate-period-from"
                  type="date"
                  value={effectiveFrom}
                  onChange={e => setFrom(e.target.value)}
                  className="w-full text-sm border border-border rounded-xl px-3 py-2.5 bg-surface focus:ring-2 focus:ring-primary/50 focus:border-primary outline-none shadow-sm"
                />
                <p className="text-2xs text-secondary mt-1">When this rate starts</p>
              </div>
              <div>
                <label htmlFor="rate-period-end" className="block text-xs font-medium text-secondary mb-1.5">
                  End date <span className="text-secondary font-normal">(optional)</span>
                </label>
                <input
                  id="rate-period-end"
                  type="date"
                  value={endDate}
                  onChange={e => setEndDate(e.target.value)}
                  min={effectiveFrom || undefined}
                  className="w-full text-sm border border-border rounded-xl px-3 py-2.5 bg-surface focus:ring-2 focus:ring-primary/50 focus:border-primary outline-none shadow-sm"
                />
                <p className="text-2xs text-secondary mt-1">Leave blank if still active today</p>
              </div>
            </div>

            {isEditPeriod ? (
              <div className="mt-3 bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 text-xs text-amber-800 flex items-start gap-2">
                <svg aria-hidden="true" className="w-4 h-4 mt-0.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                </svg>
                <span className="tabular-nums">
                  <strong className="font-medium">Editing period</strong> — old rows ({editPeriodIds.length}) will be replaced in PostgreSQL.
                </span>
              </div>
            ) : endDate ? (
              <div className="mt-3 bg-blue-50 border border-blue-200 rounded-xl px-4 py-3 text-xs text-blue-700 tabular-nums">
                <strong className="font-medium">Historical entry</strong> — {fmtDate(effectiveFrom)} → {fmtDate(endDate)}. Auto-close is off.
              </div>
            ) : (
              <label className="mt-3 flex items-start gap-3.5 p-3.5 bg-primary-container/25 rounded-2xl border-2 border-primary/30 cursor-pointer hover:border-primary transition-colors shadow-sm">
                <input
                  type="checkbox"
                  checked={autoClose}
                  onChange={e => setAutoClose(e.target.checked)}
                  className="mt-1 w-4 h-4 text-primary rounded border-border focus:ring-primary accent-primary"
                />
                <span className="flex-1">
                  <span className="text-sm font-medium text-ink flex items-center gap-2">
                    Auto-close current active rate
                    <span className="text-2xs bg-primary text-on-primary font-medium px-2 py-0.5 rounded-full">
                      Recommended
                    </span>
                  </span>
                  <span className="text-xs text-secondary block mt-1 leading-relaxed tabular-nums">
                    Ends existing rate on <strong className="text-primary font-medium">{effectiveFrom ? fmtDate(dateMinus1(effectiveFrom)) : '—'}</strong> (day before new rate starts). Past orders stay accurate on historical rates, and the new rate becomes active on <strong className="font-medium text-ink">{fmtDate(effectiveFrom)}</strong>.
                  </span>
                </span>
              </label>
            )}
          </ModalSection>

          {/* ── AI Screenshot Parser (collapsible) ───────────────── */}
          <section className="rounded-xl border border-purple-200/60 bg-purple-50/30 overflow-hidden">
            <button
              type="button"
              onClick={() => setAiOpen(o => !o)}
              className="w-full px-4 py-3 flex items-center justify-between gap-2 hover:bg-purple-50/60 transition-colors text-left"
            >
              <div className="flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-purple-600" aria-hidden="true" />
                <span className="text-sm font-semibold text-ink">Auto-fill from screenshot</span>
                <span className="text-2xs bg-purple-100 text-purple-700 px-1.5 py-0.5 rounded-full font-medium">AI, Gemini Vision</span>
                {aiImage && <span className="text-2xs text-emerald-600 font-medium">Image loaded</span>}
              </div>
              <svg aria-hidden="true" className={`w-4 h-4 text-outline transition-transform ${aiOpen ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
              </svg>
            </button>

            {aiOpen && (
              <div className="px-4 pb-4 pt-3 border-t border-purple-100" onDrop={handleFileDrop} onDragOver={e => e.preventDefault()}>
                {aiImage ? (
                  <div className="rounded-xl border border-purple-200 bg-surface overflow-hidden">
                    <div className="px-4 pt-3 pb-2 flex items-start gap-3">
                      <img
                        src={aiImage}
                        alt="Rate card screenshot"
                        className="max-h-28 max-w-[160px] rounded-lg border border-purple-200 object-contain shrink-0 cursor-pointer"
                        onClick={() => { setAiImage(null); setAiB64(null); setAiMsg(null); }}
                        title="Click to remove image"
                      />
                      <div className="flex-1 min-w-0">
                        <p className="text-xs text-secondary font-medium mb-1">Screenshot loaded</p>
                        <p className="text-2xs text-secondary mb-3">
                          Gemini reads every row from your screenshot and maps the slabs automatically.
                        </p>
                        <div className="flex gap-2 flex-wrap">
                          <button
                            type="button"
                            onClick={handleParseImage}
                            disabled={aiParsing}
                            className="flex items-center gap-1.5 px-4 py-2 bg-purple-600 text-white rounded-xl text-xs font-medium hover:bg-purple-700 disabled:opacity-60 shadow-sm transition-colors"
                          >
                            {aiParsing ? 'Parsing…' : <span className="inline-flex items-center gap-1.5"><Sparkles className="w-3.5 h-3.5" aria-hidden="true" /> Extract all slabs</span>}
                          </button>
                          <button
                            type="button"
                            onClick={() => { setAiImage(null); setAiB64(null); setAiMsg(null); }}
                            className="px-3 py-2 text-xs border border-border text-secondary rounded-xl hover:bg-surface-container-low"
                          >
                            Remove
                          </button>
                        </div>
                      </div>
                    </div>
                    {aiMsg && (
                      <div className={`mx-3 mb-3 px-3 py-2 rounded-lg text-xs font-medium ${aiMsg.ok ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-rose-50 text-rose-700 border border-rose-200'}`}>
                        {aiMsg.text}
                      </div>
                    )}
                  </div>
                ) : (
                  <div
                    onClick={() => fileInputRef.current?.click()}
                    className="border-2 border-dashed border-purple-200 rounded-xl px-5 py-4 flex flex-col items-center text-center cursor-pointer hover:border-purple-400 hover:bg-white/60 transition-colors"
                  >
                    <div className="w-10 h-10 rounded-full bg-purple-100 flex items-center justify-center mb-2">
                      <svg aria-hidden="true" className="w-5 h-5 text-purple-600" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" />
                      </svg>
                    </div>
                    <p className="text-sm font-medium text-secondary">
                      Paste <kbd className="bg-surface-container px-1.5 py-0.5 rounded text-2xs font-mono">Ctrl+V</kbd> or click to upload
                    </p>
                    <p className="text-2xs text-secondary mt-1">Screenshot your marketplace rate card table (PNG, JPEG, or WebP, up to {AI_IMAGE_MAX_MB} MB)</p>
                    {aiMsg && !aiMsg.ok && (
                      <p className="mt-2 text-xs font-medium text-rose-700">{aiMsg.text}</p>
                    )}
                  </div>
                )}
                <input
                  ref={fileInputRef}
                  type="file"
                  accept={AI_IMAGE_TYPES.join(',')}
                  className="hidden"
                  onChange={e => loadImageFile(e.target.files[0])}
                />
              </div>
            )}
          </section>

          {/* Section 3: Rate slabs */}
          <ModalSection step="3" title={`Rate slabs · ${slabs.length} row${slabs.length !== 1 ? 's' : ''}`}>

            {slabs.length === 0 && (
              <div className="text-center py-8 border-2 border-dashed border-border rounded-2xl">
                <Copy className="w-8 h-8 mx-auto mb-2 text-outline" aria-hidden="true" />
                <p className="text-secondary font-medium text-sm">No slabs yet</p>
                <p className="text-secondary text-xs mt-1">Click "+ Add another slab" below to start</p>
              </div>
            )}

            <div className="space-y-3">
              {slabs.map((slab, i) => {
                const check = slabChecks[i];
                const slabErrors = check?.errors || [];
                const slabWarnings = check?.warnings || [];
                const borderClass = slabErrors.length ? 'border-rose-300' : slabWarnings.length ? 'border-amber-300' : 'border-border';
                return (
                <div key={i} className={`rounded-2xl border-2 ${borderClass} bg-surface-container-low/60 overflow-hidden`}>
                  {/* Slab header */}
                  <div className="flex items-center justify-between px-4 py-2 bg-surface border-b border-border">
                    <span className="text-2xs font-medium text-secondary tabular-nums">Slab {i + 1}</span>
                    <button
                      onClick={() => removeSlab(i)}
                      className="flex items-center gap-1 text-2xs text-rose-700 hover:text-rose-800 transition-colors font-medium"
                    >
                      <svg aria-hidden="true" className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                      </svg>
                      Remove
                    </button>
                  </div>
                  {/* Slab fields */}
                  <div className="px-4 py-3 flex items-end gap-2 flex-wrap">
                    {config.formFields.map(field => {
                      const fid = `${slabFieldId}-slab${i}-${field.key}`;
                      // ── ₹/% toggle ──
                      if (field.type === 'rate_type') {
                        const cur = slab[field.key] || 'pct';
                        return (
                          <div key={field.key} className="flex flex-col" style={{ flex: field.flex || '0 0 60px' }}>
                            <span id={fid} className="text-2xs text-secondary font-medium mb-1.5">{field.label}</span>
                            <div role="group" aria-labelledby={fid} className="flex rounded-lg overflow-hidden border-2 border-border bg-surface" style={{ height: 34 }}>
                              {[['pct', '%'], ['flat', '₹']].map(([val, lbl]) => (
                                <button key={val} type="button"
                                  aria-pressed={cur === val}
                                  onClick={() => setSlabField(i, field.key, val)}
                                  className={`flex-1 text-[12px] font-medium transition-colors ${
                                    cur === val
                                      ? val === 'pct'
                                        ? 'bg-primary text-on-primary'
                                        : 'bg-emerald-700 text-white'
                                      : 'text-secondary hover:bg-surface-container-low'
                                  }`}
                                >{lbl}</button>
                              ))}
                            </div>
                          </div>
                        );
                      }

                      // ── Regular field ──
                      const isPct  = field.hint?.includes('Decimal') || field.hint?.includes('decimal') || field.hint?.includes('%');
                      const isFlat = ['rate', 'local_fee', 'zonal_fee', 'national_fee'].includes(field.key) && !isPct;
                      const badge  = (field.key === 'price_min' || field.key === 'price_max') ? '₹'
                        : isPct ? '%' : isFlat ? '₹' : null;
                      return (
                        <div key={field.key} className="flex flex-col min-w-0" style={{ flex: field.flex || '1 1 80px' }}>
                          <label htmlFor={fid} className="text-2xs font-medium text-secondary mb-1.5 flex items-center gap-1">
                            {field.label}
                            {badge && (
                              <span className={`px-1 py-0.5 rounded text-2xs font-medium ${badge === '%' ? 'bg-primary-container text-primary' : 'bg-emerald-100 text-emerald-700'}`}>
                                {badge}
                              </span>
                            )}
                          </label>
                          {field.type === 'multi_brand' ? (
                            <MultiBrandSelect
                              id={fid}
                              value={Array.isArray(slab[field.key]) ? slab[field.key] : (slab[field.key] ? [slab[field.key]] : [])}
                              onChange={v => setSlabField(i, field.key, v)}
                              brandList={brandList}
                              onRefreshBrands={refreshBrandList}
                              placeholder={field.placeholder}
                            />
                          ) : field.key === 'brand_name' ? (
                            <BrandCombobox
                              id={fid}
                              value={slab[field.key] ?? ''}
                              onChange={v => setSlabField(i, field.key, v)}
                              brandList={brandList}
                              onRefreshBrands={refreshBrandList}
                              placeholder={field.placeholder}
                            />
                          ) : field.type === 'select' ? (
                            <select
                              id={fid}
                              value={slab[field.key] ?? ''}
                              onChange={e => setSlabField(i, field.key, e.target.value)}
                              className="w-full text-xs border-2 border-border rounded-lg px-2 py-2 bg-surface focus:ring-2 focus:ring-primary focus:border-primary outline-none"
                            >
                              {field.options.map(o => <option key={o}>{o}</option>)}
                            </select>
                          ) : (
                            <input
                              id={fid}
                              type={field.type}
                              step={field.step}
                              value={slab[field.key] ?? ''}
                              onChange={e => setSlabField(i, field.key, e.target.value)}
                              placeholder={field.placeholder}
                              title={field.hint || field.help}
                              className="w-full text-xs border-2 border-border rounded-lg px-2 py-2 bg-surface focus:ring-2 focus:ring-primary focus:border-primary outline-none"
                            />
                          )}
                          {field.help && (
                            <p className="text-2xs text-secondary mt-1 leading-tight">{field.help}</p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                  {(slabErrors.length > 0 || slabWarnings.length > 0) && (
                    <ul className="px-4 pb-3 space-y-1 text-2xs leading-snug" aria-label={`Checks for slab ${i + 1}`}>
                      {slabErrors.map(message => <li key={message} className="text-rose-700">✕ {message}</li>)}
                      {slabWarnings.map(message => <li key={message} className="text-amber-700"><TriangleAlert className="inline w-3 h-3 mr-1" aria-hidden="true" />{message}</li>)}
                    </ul>
                  )}
                </div>
                );
              })}
            </div>

            {/* ── Add slab button — at the bottom ── */}
            <button
              onClick={addSlab}
              className="w-full mt-2 py-3 border-2 border-dashed border-primary text-primary hover:border-primary hover:bg-primary-container/60 rounded-xl text-sm font-medium flex items-center justify-center gap-2 transition-colors group"
            >
              <svg aria-hidden="true" className="w-4 h-4 group-hover:scale-110 transition-transform" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
              </svg>
              + Add another slab
            </button>

            {/* formHint — collapsed into a small ℹ tooltip, not a yellow bar */}
            {config.formHint && <FormHintTip hint={config.formHint} />}
          </ModalSection>

          {/* Error */}
          {err && (
            <div className="bg-rose-50 border-2 border-rose-200 rounded-xl px-4 py-3 text-sm text-rose-700 flex items-start gap-2">
              <svg aria-hidden="true" className="w-4 h-4 mt-0.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
              {err}
            </div>
          )}
          </div>{/* end scrollable body */}

          {/* Footer */}
          <div className="px-5 sm:px-6 py-4 border-t border-border bg-surface shrink-0">
            <div className="flex items-center justify-between gap-3 mb-3 text-2xs text-secondary tabular-nums">
              <span>
                {category ? <strong className="font-medium text-ink">{category}</strong> : 'No category'}
                {effectiveFrom && <> · from {fmtDate(effectiveFrom)}</>}
                {slabs.length > 0 && <> · {slabs.length} slab{slabs.length !== 1 ? 's' : ''}</>}
              </span>
              <span className="text-secondary">{mpMeta.label}</span>
            </div>
            {confirming && (
              <div className="mb-3 rounded-xl border-2 border-primary/30 bg-primary-container/25 px-4 py-3 text-sm">
                <p className="font-medium text-ink mb-1">Preview before saving</p>
                <p className="text-secondary text-xs leading-relaxed tabular-nums">
                  {config.title} for <strong className="font-medium text-ink">{category.trim()}</strong>
                  {extraCategories.length > 0 && <> (+{extraCategories.length} more categor{extraCategories.length === 1 ? 'y' : 'ies'})</>}
                  {' '}· {expandedRowCount} row{expandedRowCount === 1 ? '' : 's'} from {effectiveFrom ? fmtDate(effectiveFrom) : '—'}
                  {endDate ? <> until {fmtDate(endDate)}</> : ' (open-ended)'}
                </p>
                <p className="text-secondary text-xs mt-1 tabular-nums">
                  {isEditPeriod
                    ? <>Replaces {editPeriodIds.length} existing row{editPeriodIds.length === 1 ? '' : 's'} in this period.</>
                    : showAutoClose && autoClose
                      ? <>Auto-close on: the previous open rate ends {effectiveFrom ? fmtDate(dateMinus1(effectiveFrom)) : '—'}.</>
                      : endDate
                        ? 'Historical entry — nothing is auto-closed.'
                        : 'Auto-close off: the previous open rate stays open, so periods may overlap.'}
                </p>
                {flaggedSlabs > 0 && (
                  <p className="text-amber-800 bg-amber-100 border border-amber-200 rounded-lg px-2.5 py-1.5 text-xs font-medium mt-2 tabular-nums">
                    {flaggedSlabs} slab{flaggedSlabs === 1 ? '' : 's'} ha{flaggedSlabs === 1 ? 's' : 've'} validation errors — review them above before confirming.
                  </p>
                )}
              </div>
            )}
            <div className="flex gap-3">
            <button onClick={confirming ? () => setPreviewKey(null) : onClose}
              className="flex-1 py-2.5 border border-border text-secondary rounded-xl text-sm hover:bg-surface-container-low font-medium transition-colors">
              {confirming ? 'Back to edit' : 'Cancel'}
            </button>
            <button
              onClick={handleSave}
              disabled={saving || !category || !effectiveFrom || slabs.length === 0}
              className={`flex-[1.4] py-2.5 text-on-primary rounded-xl text-sm font-medium disabled:opacity-50 ${btnColor} hover:opacity-90 shadow-md transition-colors`}
            >
              {saving ? (
                <span className="flex items-center justify-center gap-2">
                  <svg aria-hidden="true" className="w-4 h-4 animate-spin" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                  </svg>
                  {saveProgress || 'Saving to PostgreSQL…'}
                </span>
              ) : confirming
                ? '✓ Confirm save'
                : isEditPeriod
                ? '✓ Save edited period'
                : isCopy
                  ? '✓ Save copied period'
                  : extraCategories.length > 0
                    ? `✓ Save for ${1 + extraCategories.length} categories`
                    : '✓ Save rate period'}
            </button>
            </div>
          </div>

        </div>
      </div>
    </>
  );
}

  /* ─── Fee type view (one tab) ─────────────────────────────────── */
  function FeeTypeView({ type, marketplace, sellerAccount = 'default', onCoverageDirty, coverage }) {
    const config = FEE_CONFIGS[type];
    const [rows, setRows]         = useState([]);
    const [loading, setLoading]   = useState(true);
    const [err, setErr]           = useState(null);
    const [viewMode, setViewMode] = useState('active');
    const [catQuery, setCatQuery] = useState('');
    const [drawer, setDrawer]     = useState(null);
    // Toast-style banner for ephemeral success / error feedback, replacing
    // window.alert / window.confirm.
    const [banner, setBanner]     = useState(null); // { tone: 'success' | 'warning' | 'error', text }
    // Confirm dialog state for destructive flows.
    const [confirm, setConfirm]   = useState(null); // { title, description, action, variant }
    const [confirmBusy, setConfirmBusy] = useState(false);
    const [autoClosingAll, setAutoClosingAll] = useState(false);

    const loadSeq = useRef(0);
    const loadScopeRef = useRef(`${marketplace}:${sellerAccount}`);
    loadScopeRef.current = `${marketplace}:${sellerAccount}`;
    const load = useCallback(async () => {
      // Only the newest response for the still-selected account may replace
      // the table. The scope check matters because an action's captured load
      // bumps the sequence itself: without it, a slow earlier account's
      // refresh would win the sequence and overwrite the current account.
      const seq = ++loadSeq.current;
      const scope = `${marketplace}:${sellerAccount}`;
      setLoading(true); setErr(null);
      try {
        const d = await fetchRateCardConfig(type, marketplace, sellerAccount);
        if (seq !== loadSeq.current || scope !== loadScopeRef.current) return;
        setRows(d.rows || []);
      } catch (e) { if (seq === loadSeq.current && scope === loadScopeRef.current) setErr(e.message); }
      if (seq === loadSeq.current && scope === loadScopeRef.current) setLoading(false);
    }, [type, marketplace, sellerAccount]);

  useEffect(() => { load(); }, [load]);

  // Group by category
  const byCategory = {};
  rows.forEach(r => {
    const cat = r.category || '(no category)';
    if (!byCategory[cat]) byCategory[cat] = [];
    byCategory[cat].push(r);
  });

  const allCategories = Object.keys(byCategory).sort();
  const visibleCategories = viewMode === 'active'
    ? allCategories.filter(cat => byCategory[cat].some(r => rowStatus(r) === 'active'))
    : allCategories;
  const catQueryLower = catQuery.trim().toLowerCase();
  const filteredCategories = catQueryLower
    ? visibleCategories.filter(cat => cat.toLowerCase().includes(catQueryLower))
    : visibleCategories;

  function handleClosePeriod(category, periodRows, closeOn) {
    const start = toDateStr(periodRows[0]?.start_date);
    const end = toDateStr(periodRows[0]?.end_date);
    setConfirm({
      title: `Close the earlier ${category} period?`,
      description: `${start ? fmtDate(start) : 'No start date'} → ${fmtDate(end)} (${periodRows.length} row${periodRows.length > 1 ? 's' : ''}) will end on ${fmtDate(closeOn)}, the day before the current rate starts. Rates are not changed.`,
      confirmLabel: 'Close period',
      variant: 'primary',
      action: async () => {
        setConfirmBusy(true);
        try {
          await closeRateCardPeriod(type, {
            category, marketplace, seller_account: sellerAccount,
            start_date: start, end_date: end, close_on: closeOn,
          });
          await load();
          if (onCoverageDirty) onCoverageDirty();
          setConfirm(null);
          setBanner({ tone: 'success', text: `Earlier ${category} period closed on ${fmtDate(closeOn)}.` });
        } catch (err) {
          setConfirm(null);
          setBanner({ tone: 'error', text: err.response?.data?.error || err.message });
        } finally {
          setConfirmBusy(false);
        }
      },
    });
  }

  async function handleDeletePeriod(ids) {
    if (!ids?.length) return;
    const mpLabel = MARKETPLACES.find(m => m.id === marketplace)?.label || marketplace;
    setConfirm({
      title: `Delete ${ids.length} rate row${ids.length > 1 ? 's' : ''}?`,
      description: `Marketplace: ${mpLabel} · Account: ${sellerAccount} · Fee: ${config.title}\n\nThis permanently removes them from PostgreSQL.`,
      variant: 'danger',
      confirmLabel: 'Delete',
      action: async () => {
        setConfirmBusy(true);
        try {
          // Sequential delete with per-row failure capture so the user sees
          // exactly which rows could not be removed (instead of half-deleting
          // silently and reporting nothing).
          const failed = [];
          for (const id of ids) {
            try { await deleteRateCardRow(type, id, marketplace, sellerAccount); }
            catch (err) { failed.push({ id, message: err.response?.data?.error || err.message }); }
          }
          await load();
          setConfirm(null);
          if (failed.length === 0) {
            setBanner({ tone: 'success', text: `Deleted ${ids.length} rate row${ids.length > 1 ? 's' : ''}.` });
          } else {
            setBanner({
              tone: 'error',
              text: `Deleted ${ids.length - failed.length} of ${ids.length} rows. ${failed.length} failed: ${failed.map(f => f.message).join('; ')}`,
            });
          }
        } catch (err) {
          setConfirm(null);
          setBanner({ tone: 'error', text: err.response?.data?.error || err.message });
        } finally {
          setConfirmBusy(false);
        }
      },
    });
  }

  const supersededCount = Object.values(byCategory).reduce((sum, catRows) => {
    const pMap = {};
    catRows.forEach(r => {
      const k = `${toDateStr(r.start_date) || 'no-date'}|${toDateStr(r.end_date) || 'open'}`;
      if (!pMap[k]) pMap[k] = [];
      pMap[k].push(r);
    });
    const sorted = Object.keys(pMap).sort((a, b) => {
      const sA = toDateStr(pMap[a][0].start_date) || '';
      const sB = toDateStr(pMap[b][0].start_date) || '';
      return sB.localeCompare(sA);
    });
    const act = sorted.filter(k => rowStatus(pMap[k][0]) === 'active');
    return sum + Math.max(0, act.length - 1);
  }, 0);

  async function handleAutoCloseAllSuperseded() {
    setAutoClosingAll(true);
    try {
      const res = await autoCloseSupersededPeriods(type, marketplace, sellerAccount);
      await load();
      if (onCoverageDirty) onCoverageDirty();
      setBanner({
        tone: 'success',
        text: `Cleaned up ${res.closedRows || 0} overlapping rows across ${res.resolved?.length || 0} categories. All earlier periods are now cleanly closed.`,
      });
    } catch (err) {
      setBanner({ tone: 'error', text: err.response?.data?.error || err.message });
    } finally {
      setAutoClosingAll(false);
    }
  }

  // PR #58 dropped this block while restructuring the view, which left every
  // fee tab referencing undeclared names (colorBgMap, mpMeta, bannerPalette,
  // handleEditPeriod, handleCopyPeriod) and crashing on render. The ESLint
  // gate in frontend/eslint.config.js now fails the build on that class of bug.
  function handleEditPeriod(category, pRows) {
    setDrawer({
      category,
      rows: pRows,
      editIds:     pRows.map(r => r.id),
      initialFrom: toDateStr(pRows[0]?.start_date),
      initialTo:   toDateStr(pRows[0]?.end_date),
      isCopy:      false,
      copyFromCat: null,
    });
  }

  function handleCopyPeriod(sourceCategory, pRows) {
    setDrawer({
      category:    '',        // blank — user picks target category
      rows:        pRows,     // slabs pre-filled from source period
      editIds:     null,      // NOT edit mode
      initialFrom: null,      // fresh dates
      initialTo:   null,
      isCopy:      true,
      copyFromCat: sourceCategory,
    });
  }

  const mpMeta = MARKETPLACES.find(m => m.id === marketplace) || MARKETPLACES[0];
  const addButtonBg = FEE_BUTTON_BG[config?.color] || 'bg-primary';

  // Auto-dismiss the toast banner after a few seconds. Warnings list rows the
  // admin may need to fix, so they stay until dismissed.
  const bannerTimerRef = useRef(null);
  useEffect(() => {
    if (!banner) return undefined;
    if (bannerTimerRef.current) clearTimeout(bannerTimerRef.current);
    if (banner.tone === 'warning') return undefined;
    bannerTimerRef.current = setTimeout(() => setBanner(null), 4500);
    return () => { if (bannerTimerRef.current) clearTimeout(bannerTimerRef.current); };
  }, [banner]);

  if (loading) return (
    <div className="animate-pulse space-y-4" aria-busy="true" aria-label="Loading rate card">
      {[1, 2, 3].map(i => <div key={i} className="h-32 bg-surface-container rounded-xl" />)}
    </div>
  );
  if (err) return (
    <div className="bg-rose-50 border border-rose-200 rounded-xl p-5 text-rose-700 text-sm flex items-center justify-between gap-3" role="alert">
      <span>Failed to load: {err}</span>
      <button type="button" onClick={load} className="text-xs font-medium underline hover:no-underline">Retry</button>
    </div>
  );

  const bannerPalette = banner?.tone === 'success'
    ? { ring: 'border-emerald-200', bg: 'bg-emerald-50', text: 'text-emerald-800', icon: 'text-emerald-600' }
    : banner?.tone === 'warning'
      ? { ring: 'border-amber-200', bg: 'bg-amber-50', text: 'text-amber-900', icon: 'text-amber-600' }
      : { ring: 'border-rose-200',   bg: 'bg-rose-50',   text: 'text-rose-800',   icon: 'text-rose-600' };

    return (
      <div className="space-y-4">
        {banner && (
          <div
            role="status"
            aria-live="polite"
            className={`flex items-start gap-3 rounded-xl border ${bannerPalette.ring} ${bannerPalette.bg} px-4 py-3 ${bannerPalette.text} shadow-sm animate-[modal-fade-in_200ms_ease-out]`}
          >
            <svg aria-hidden="true" className={`w-4 h-4 mt-0.5 shrink-0 ${bannerPalette.icon}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              {banner.tone === 'success'
                ? <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                : <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75M12 17.25h.008v.008H12v-.008zM10.29 3.86l-8.18 14.18A2 2 0 003.84 21h16.32a2 2 0 001.73-2.96L13.71 3.86a2 2 0 00-3.42 0z" />}
            </svg>
            <p className="text-sm flex-1 whitespace-pre-line">{banner.text}</p>
            <button
              type="button"
              onClick={() => setBanner(null)}
              className="text-current opacity-60 hover:opacity-100 transition-opacity"
              aria-label="Dismiss notification"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 6l12 12M6 18L18 6" />
              </svg>
            </button>
          </div>
        )}

        {supersededCount > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-3 p-4 bg-amber-50/90 border border-amber-200 rounded-2xl text-amber-900 shadow-sm animate-[modal-fade-in_200ms_ease-out]">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-amber-100 flex items-center justify-center text-amber-700 shrink-0">
                <Zap className="w-5 h-5" aria-hidden="true" />
              </div>
              <div>
                <p className="text-sm font-medium text-amber-950 tabular-nums">
                  {supersededCount} overlapping rate period{supersededCount > 1 ? 's' : ''} detected on {mpMeta.label}
                </p>
                <p className="text-xs text-amber-800 mt-0.5">
                  Earlier rate periods were left open when new rates were added. Auto-closing sets their end date to the day before their successors started.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={handleAutoCloseAllSuperseded}
              disabled={autoClosingAll}
              className="inline-flex items-center gap-2 px-4 py-2 bg-amber-700 text-white rounded-xl text-xs font-medium hover:bg-amber-800 disabled:opacity-50 transition-colors shadow-sm"
            >
              {autoClosingAll ? (
                <>
                  <svg aria-hidden="true" className="w-3.5 h-3.5 animate-spin" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                  </svg>
                  Closing overlaps…
                </>
              ) : (
                <>
                  <span>✓</span> Auto-close all overlaps (1-click)
                </>
              )}
            </button>
          </div>
        )}

        <FeeTypeCoveragePanel
          feeType={type}
          coverage={coverage}
          marketplace={marketplace}
          sellerAccount={sellerAccount}
          onConfigureCategory={(cat) => setDrawer({
            category: cat,
            rows: [],
            editIds: null,
            isCopy: false,
            copyFromCat: null,
          })}
        />

        {/* Controls bar */}
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <p className="text-sm text-secondary flex-1">{config.description}</p>
          <div className="flex items-center gap-2 flex-wrap">
            <div className="relative">
              <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-outline pointer-events-none" aria-hidden="true" />
              <input
                type="search"
                value={catQuery}
                onChange={e => setCatQuery(e.target.value)}
                placeholder="Search categories…"
                aria-label="Search categories"
                className="pl-8 pr-9 py-1.5 w-40 sm:w-48 max-w-full text-xs rounded-lg border border-border bg-surface text-ink placeholder:text-outline focus:ring-2 focus:ring-primary/40 focus:border-primary focus:outline-none transition-colors"
              />
              {catQuery && (
                <button
                  type="button"
                  onClick={() => setCatQuery('')}
                  aria-label="Clear category search"
                  className="absolute right-1 top-1/2 -translate-y-1/2 w-6 h-6 flex items-center justify-center rounded-full text-outline hover:text-ink transition-colors"
                >
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={async () => {
                try {
                  await downloadFeeTemplate(type, marketplace, sellerAccount);
                } catch (e) {
                  setBanner({ tone: 'error', text: e.response?.data?.error || e.message });
                }
              }}
              title={`Download ${config.title} Excel template`}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border text-xs font-medium text-secondary hover:text-primary hover:border-primary/40 transition-colors whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              Template
            </button>
            <div className="flex bg-surface-container rounded-xl p-0.5">
              {[['active', '● Active now'], ['all', '⊙ All history']].map(([v, l]) => (
                <button key={v} onClick={() => setViewMode(v)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                    viewMode === v ? 'bg-surface text-ink shadow-sm' : 'text-secondary hover:text-ink'
                  }`}>{l}</button>
              ))}
            </div>
            <button
              onClick={() => setDrawer({ category: '', rows: [], editIds: null, isCopy: false, copyFromCat: null })}
              className={`flex items-center gap-1.5 text-xs px-4 py-2 rounded-xl text-white font-medium ${addButtonBg} hover:opacity-90 shadow-sm transition-colors`}
            >
              <svg aria-hidden="true" className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
              </svg>
              Add rate period
            </button>
          </div>
        </div>

        <p className="text-xs text-secondary tabular-nums">
          {viewMode === 'active'
            ? `${visibleCategories.length} categor${visibleCategories.length !== 1 ? 'ies' : 'y'} with active rates on ${mpMeta.label}`
            : `${allCategories.length} total categor${allCategories.length !== 1 ? 'ies' : 'y'} · ${rows.length} rows in database`}
          {viewMode === 'active' && allCategories.length > visibleCategories.length &&
            ` — ${allCategories.length - visibleCategories.length} have no active rate (switch to All history to see them)`}
        </p>

        {/* Category cards */}
        {catQueryLower && filteredCategories.length === 0 ? (
          <div className="text-center py-12 border-2 border-dashed border-border rounded-2xl">
            <p className="text-secondary font-medium">No categories match “{catQuery.trim()}”</p>
            <p className="text-secondary text-sm mt-1 mb-4">Try a different spelling, or clear the search to see all categories.</p>
            <button
              type="button"
              onClick={() => setCatQuery('')}
              className="text-sm px-4 py-2 bg-primary text-on-primary rounded-xl hover:bg-primary/90 font-medium shadow-sm transition-colors"
            >
              Clear search
            </button>
          </div>
        ) : visibleCategories.length === 0 ? (
          <div className="text-center py-16 border-2 border-dashed border-border rounded-2xl">
            <config.icon className="w-12 h-12 mx-auto mb-3 text-primary/50" aria-hidden="true" />
            <p className="text-secondary font-medium text-base">No rates configured yet for {mpMeta.label}</p>
            <p className="text-secondary text-sm mt-1 mb-5">Add one rate period per product category to get started</p>
            <button
              onClick={() => setDrawer({ category: '', rows: [], editIds: null, isCopy: false, copyFromCat: null })}
              className="text-sm px-5 py-2.5 bg-primary text-on-primary rounded-xl hover:bg-primary/90 font-medium shadow-sm"
            >
              + Add first rate period
            </button>
          </div>
        ) : (
          <div className="space-y-3">
            {filteredCategories.map(cat => (
              <CategoryCard
                key={cat}
                category={cat}
                allRows={byCategory[cat]}
                config={config}
                onEdit={(category, activeRows) => setDrawer({ category, rows: activeRows, editIds: null, isCopy: false, copyFromCat: null })}
                onEditPeriod={handleEditPeriod}
                onCopyPeriod={handleCopyPeriod}
                onDelete={handleDeletePeriod}
                onClosePeriod={handleClosePeriod}
              />
            ))}
          </div>
        )}

        {/* Drawer */}
      {drawer && (
        <RatePeriodDrawer
          type={type}
          config={config}
          marketplace={marketplace}
          sellerAccount={sellerAccount}
          initialCategory={drawer.category}
          currentRows={drawer.rows}
          editPeriodIds={drawer.editIds}
          initialFrom={drawer.initialFrom}
          initialTo={drawer.initialTo}
          isCopy={drawer.isCopy}
          copyFromCategory={drawer.copyFromCat}
          onClose={() => setDrawer(null)}
          onSaved={({ closedPeriods = [], rowWarnings = [] } = {}) => {
            setDrawer(null);
            load();
            if (onCoverageDirty) onCoverageDirty();
            const notes = [];
            if (closedPeriods.length) {
              const rowsClosed = closedPeriods.reduce((sum, item) => sum + item.rows, 0);
              notes.push(`Previous rate auto-closed on ${fmtDate(closedPeriods[0].end_date)} (${rowsClosed} row${rowsClosed > 1 ? 's' : ''}${closedPeriods.length > 1 ? ` across ${closedPeriods.length} categories` : ''}).`);
            }
            if (rowWarnings.length) {
              notes.push(
                `${rowWarnings.length} row${rowWarnings.length === 1 ? '' : 's'} look${rowWarnings.length === 1 ? 's' : ''} unusual — check and edit the period if needed:`,
                ...rowWarnings.map(w => `Row ${w.row}: ${w.warnings.join(' ')}`),
              );
            }
            if (notes.length) {
              // Warnings stay until dismissed; a plain auto-close note fades.
              setBanner({ tone: rowWarnings.length ? 'warning' : 'success', text: `Saved. ${notes.join('\n')}` });
            }
          }}
        />
      )}

      <ConfirmDialog
        open={!!confirm}
        busy={confirmBusy}
        title={confirm?.title}
        description={confirm?.description}
        confirmLabel={confirm?.confirmLabel}
        variant={confirm?.variant}
        onClose={() => { if (!confirmBusy) setConfirm(null); }}
        onConfirm={async () => { await confirm?.action?.(); }}
      />
    </div>
  );
}

/* ─── Account picker pill strip ──────────────────────────────── */
// Picks one of the marketplace's accounts. Accounts are added, deactivated and
// restored only under Administration → Marketplace Accounts ("Manage accounts").
function AccountStrip({ marketplace, value, onChange }) {
  const [accounts, setAccounts]   = useState([]);
  const [loading, setLoading]     = useState(false);

  const mpMeta    = MARKETPLACES.find(m => m.id === marketplace) || MARKETPLACES[0];
  const isMyntra  = marketplace === 'myntra' || marketplace === 'myntra_vb' || marketplace === 'myntra_ej';
  const accountLabel = isMyntra ? 'Myntra account' : 'Account';
  // Myntra has only its fixed VB / EJ accounts, so the Admin add form gets no preselection.
  const manageHref = `/admin-center?tab=marketplace${isMyntra ? '' : `&marketplace=${marketplace === 'shopsy' ? 'flipkart' : marketplace}`}`;

  // Loads the picker list for this marketplace. Only the newest request may
  // apply its result: a slow response for the marketplace the user just left
  // must not replace the new selection.
  const loadSeq = useRef(0);
  const currentMarketplace = useRef(marketplace);
  currentMarketplace.current = marketplace;
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const d = await fetchMarketplaceAccounts(marketplace);
      // Also stale once the page has re-rendered for another marketplace,
      // even before that render's effect has started its own request.
      if (seq !== loadSeq.current || marketplace !== currentMarketplace.current) return;
      setAccounts(d.accounts || []);
      // If current selection is gone or invalid, set to first available or default
      if (d.accounts?.length > 0 && !d.accounts.some(a => a.account_id === value)) {
        onChange(d.accounts[0].account_id, marketplace);
      } else if (!value) {
        onChange('default', marketplace);
      }
    } catch {}
    if (seq === loadSeq.current && marketplace === currentMarketplace.current) setLoading(false);
  }, [marketplace, value, onChange]);

  useEffect(() => { load(); }, [load]);

  if (loading) return <div className="h-8 bg-surface-container rounded-full animate-pulse w-40" />;

  return (
    <div className="flex items-center gap-2 flex-wrap">
      <span className="text-2xs font-medium text-secondary mr-1">{accountLabel}:</span>
      {accounts.map(a => (
        <button
          key={a.account_id}
          onClick={() => onChange(a.account_id, marketplace)}
          className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium border transition-colors ${
            value === a.account_id
              ? 'bg-primary text-on-primary border-primary shadow-sm'
              : 'bg-surface text-secondary border-border hover:border-primary hover:text-primary'
          }`}
        >
          {a.display_name}
        </button>
      ))}
      <Link
        to={manageHref}
        className="inline-flex items-center gap-1 rounded-full px-2 py-1.5 text-xs font-medium text-primary underline hover:no-underline focus-visible:ring-2 focus-visible:ring-primary/40"
      >
        <span className="material-symbols-outlined text-[14px]" aria-hidden="true">manage_accounts</span>
        Manage accounts
      </Link>
    </div>
  );
}

/* ─── Per-fee-type coverage panel (shown inside each tab only) ─── */
function FeeTypeCoveragePanel({ feeType, coverage, marketplace, sellerAccount, onConfigureCategory }) {
  const [open, setOpen] = useState(true);

  if (coverage === undefined) {
    return <div className="h-12 animate-pulse bg-surface-container rounded-xl mb-4" />;
  }

  if (!coverage?.gaps) return null;

  const missing = coverage.gaps[feeType] || [];
  const cfg = FEE_CONFIGS[feeType];
  const mpMeta = MARKETPLACES.find(m => m.id === marketplace) || MARKETPLACES[0];
  const brandGaps = coverage.brandGaps || {};
  const isOptional = feeType === 'franchise_fee';
  const showBrandGaps = feeType === 'commission';

  if (missing.length === 0) {
    return (
      <div className="flex items-center gap-2.5 px-4 py-3 mb-4 bg-emerald-50 border border-emerald-200 rounded-xl text-xs text-emerald-700">
        <svg aria-hidden="true" className="w-4 h-4 shrink-0 text-emerald-500" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
        </svg>
        <span className="tabular-nums">
          <strong className="font-medium">{cfg.title}</strong> fully configured for <strong className="font-medium">{mpMeta.label}</strong>
          {coverage.allCategories?.length > 0 && <> · all {coverage.allCategories.length} categories covered</>}
        </span>
      </div>
    );
  }

  return (
    <div className="mb-4 rounded-xl border border-orange-200 bg-orange-50/50 overflow-hidden">
      <button
        type="button"
        className="w-full flex items-center gap-3 px-4 py-3 hover:bg-orange-50 transition-colors text-left"
        onClick={() => setOpen(o => !o)}
      >
        <div className="w-8 h-8 rounded-lg bg-orange-500 flex items-center justify-center shrink-0 text-white">
          <cfg.icon className="w-4 h-4" aria-hidden="true" />
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-medium text-orange-900 tabular-nums">
            {missing.length} categor{missing.length !== 1 ? 'ies' : 'y'} missing {cfg.title}
            {isOptional && <span className="ml-1.5 text-2xs font-medium text-orange-600">(optional)</span>}
          </p>
          <p className="text-2xs text-orange-700 mt-0.5">
            {mpMeta.label} · click a category below to add its rate period
          </p>
        </div>
        <span className="shrink-0 text-2xs text-orange-600 font-medium flex items-center gap-1">
          {open ? 'Hide' : 'Show'}
          <svg aria-hidden="true" className={`w-3.5 h-3.5 transition-transform ${open ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M19 9l-7 7-7-7" />
          </svg>
        </span>
      </button>

      {open && (
        <div className="px-4 pb-4 border-t border-orange-100/80">
          <div className="flex flex-wrap items-center justify-between gap-3 py-2">
            <p className="text-2xs text-secondary">
              {isOptional
                ? `${cfg.title} is optional — add rows only for categories that charge it.`
                : `Orders without a ${cfg.title.toLowerCase()} rate cannot be checked in Payment Check. Configure each category.`}
            </p>
            <button
              type="button"
              onClick={async () => {
                try {
                  await downloadFeeTemplate(feeType, marketplace, sellerAccount);
                } catch(e) {
                  console.error('Failed to download template', e);
                  alert('Failed to download template: ' + (e.response?.data?.error || e.message || 'Unknown error'));
                }
              }}
              className="shrink-0 flex items-center gap-1.5 text-2xs font-medium text-primary bg-primary-container/50 hover:bg-primary-container px-2.5 py-1 rounded transition-colors"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              Download Excel template
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
            {missing.map(cat => {
              const bGaps = showBrandGaps ? (brandGaps[cat] || []) : [];
              return (
                <div key={cat} className="rounded-lg border border-orange-200/80 bg-surface p-2.5 hover:border-orange-300 transition-colors">
                  <button
                    type="button"
                    onClick={() => onConfigureCategory(cat)}
                    className="w-full flex items-center justify-between gap-2 text-left group"
                  >
                    <span className="text-xs font-medium text-ink truncate">{cat}</span>
                    <span className="shrink-0 text-2xs font-medium text-primary bg-primary-container px-2 py-0.5 rounded-md group-hover:bg-primary-container">
                      + Add
                    </span>
                  </button>
                  {bGaps.length > 0 && (
                    <div className="mt-2 pt-2 border-t border-border flex flex-wrap gap-1">
                      {bGaps.map(brand => (
                        <span
                          key={brand}
                          className="px-1.5 py-0.5 bg-rose-50 border border-rose-200 text-rose-600 text-2xs rounded font-medium"
                          title={`${brand} has no commission rate for ${cat}`}
                        >
                          {brand}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

/* ─── Marketplace coverage summary (compact strip) ───────────── */
function MarketplaceCoverageSummary({ coverage, marketplace }) {
  if (!coverage?.gaps) return null;

  const mpMeta = MARKETPLACES.find(m => m.id === marketplace) || MARKETPLACES[0];
  const perType = TABS.map(type => ({
    type,
    count: coverage.gaps[type]?.length || 0,
    cfg: FEE_CONFIGS[type],
  }));
  const totalRequired = REQUIRED_FEE_TYPES.reduce((s, t) => s + (coverage.gaps[t]?.length || 0), 0);
  const totalOptional = coverage.gaps.franchise_fee?.length || 0;

  if (totalRequired === 0 && totalOptional === 0) {
    return (
      <div className="flex items-center gap-2 px-4 py-2.5 bg-emerald-50 border border-emerald-200 rounded-xl text-xs text-emerald-700 font-medium">
        <span className="tabular-nums"><strong className="font-medium">{mpMeta.label}</strong> — all fee types configured across {coverage.allCategories?.length || 0} categories</span>
      </div>
    );
  }

  return (
    <div className="px-4 py-3 bg-surface-container-low border border-border rounded-xl">
      <p className="text-2xs font-medium text-secondary mb-2">
        {mpMeta.label} — missing configs by fee type
      </p>
      <div className="flex flex-wrap gap-2">
        {perType.map(({ type, count, cfg }) => (
          <span
            key={type}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-2xs font-medium border ${
              count > 0
                ? 'bg-orange-50 border-orange-200 text-orange-800'
                : 'bg-emerald-50 border-emerald-200 text-emerald-700'
            }`}
          >
            <cfg.icon className="w-3.5 h-3.5" aria-hidden="true" />
            {cfg.title}
            <span className={`min-w-[18px] h-[18px] px-1 rounded-full text-2xs flex items-center justify-center tabular-nums ${
              count > 0 ? 'bg-orange-700 text-white' : 'bg-emerald-700 text-white'
            }`}>
              {count > 0 ? count : '✓'}
            </span>
          </span>
        ))}
      </div>
    </div>
  );
}

function RateCardVersionPanel({ marketplace, sellerAccount, onRestored }) {
  const [versions, setVersions] = useState([]);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  const loadSeq = useRef(0);
  const loadScopeRef = useRef(`${marketplace}:${sellerAccount}`);
  loadScopeRef.current = `${marketplace}:${sellerAccount}`;
  const load = useCallback(async () => {
    // Scope check alongside the sequence: an action started for account A
    // calls this captured load after a switch to B; the bump would make A's
    // fetch "newest" and discard B's, leaving A's versions actionable.
    const seq = ++loadSeq.current;
    const scope = `${marketplace}:${sellerAccount}`;
    try {
      const data = await fetchRateCardVersions(marketplace, sellerAccount);
      if (seq !== loadSeq.current || scope !== loadScopeRef.current) return;
      setVersions(data.versions || []);
    } catch (err) {
      if (seq === loadSeq.current && scope === loadScopeRef.current) setError(err.response?.data?.error || err.message);
    }
  }, [marketplace, sellerAccount]);

  useEffect(() => { load(); }, [load]);

  const createVersion = async () => {
    setBusy('create');
    setError('');
    try {
      await createRateCardVersion({
        marketplace,
        seller_account: sellerAccount,
        version_name: name.trim() || undefined,
        effective_from: toDateStr(new Date()),
      });
      setName('');
      await load();
    } catch (err) {
      setError(err.response?.data?.error || err.message);
    } finally {
      setBusy('');
    }
  };

  const act = async (version, mode) => {
    setBusy(`${mode}:${version.id}`);
    setError('');
    try {
      if (mode === 'publish') await publishRateCardVersion(version.id);
      else await rollbackRateCardVersion(version.id);
      await load();
      onRestored?.();
    } catch (err) {
      setError(err.response?.data?.error || err.message);
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="overflow-hidden rounded-xl border border-border bg-surface shadow-sm">
      <div className="flex flex-col gap-3 border-b border-border px-5 py-4 md:flex-row md:items-center">
        <div className="flex-1">
          <p className="text-sm font-semibold text-ink">Rate-card versions</p>
          <p className="mt-0.5 text-xs text-secondary">Snapshot current rates before changes, publish approved versions, or roll back safely.</p>
        </div>
        <div className="flex gap-2">
          <input
            value={name}
            onChange={event => setName(event.target.value)}
            placeholder="Version name"
            className="min-w-0 rounded-lg border border-border px-3 py-2 text-xs outline-none focus:border-primary"
          />
          <button
            onClick={createVersion}
            disabled={busy === 'create'}
            className="shrink-0 rounded-lg bg-primary px-3 py-2 text-xs font-medium text-on-primary disabled:opacity-50"
          >
            Save snapshot
          </button>
        </div>
      </div>
      {error && <p className="border-b border-rose-100 bg-rose-50 px-5 py-2 text-xs font-medium text-rose-700">{error}</p>}
      <div className="divide-y divide-border">
        {versions.slice(0, 6).map(version => (
          <div key={version.id} className="flex flex-wrap items-center gap-3 px-5 py-3">
            <div className="min-w-0 flex-1">
              <p className="truncate text-xs font-medium text-ink">{version.version_name}</p>
              <p className="mt-0.5 text-2xs text-secondary tabular-nums">
                {new Date(version.created_at).toLocaleString('en-IN')}
                {version.effective_from ? ` · Effective ${String(version.effective_from).slice(0, 10)}` : ''}
              </p>
            </div>
            <span className={`rounded-full px-2 py-1 text-2xs font-medium capitalize ${
              version.status === 'published'
                ? 'bg-emerald-50 text-emerald-700'
                : version.status === 'archived'
                  ? 'bg-surface-container text-secondary'
                  : 'bg-amber-50 text-amber-700'
            }`}>
              {version.status}
            </span>
            {version.status === 'draft' && (
              <button
                onClick={() => act(version, 'publish')}
                disabled={!!busy}
                className="rounded-lg border border-emerald-200 px-2.5 py-1.5 text-2xs font-medium text-emerald-700 hover:bg-emerald-50 disabled:opacity-40"
              >
                Publish
              </button>
            )}
            <button
              onClick={() => act(version, 'rollback')}
              disabled={!!busy}
              className="rounded-lg border border-border px-2.5 py-1.5 text-2xs font-medium text-secondary hover:bg-surface-container-low disabled:opacity-40"
            >
              Restore
            </button>
          </div>
        ))}
        {!versions.length && <p className="px-5 py-4 text-xs text-secondary">No snapshots yet. Save one before your next rate change.</p>}
      </div>
    </div>
  );
}

/* ─── Flipkart Rate Card Live Sync & New Category Discovery ──── */
function FlipkartAutomationPanel({ onSyncComplete }) {
  const [status, setStatus] = useState(null);
  const [unconfigured, setUnconfigured] = useState([]);
  const [workers, setWorkers] = useState([]);
  const [activeJob, setActiveJob] = useState(null);
  const [publishing, setPublishing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [customCat, setCustomCat] = useState('');
  const [inspecting, setInspecting] = useState(false);
  const [inspectResult, setInspectResult] = useState(null);
  const [toast, setToast] = useState('');
  const [error, setError] = useState('');

  const loadStatus = useCallback(async () => {
    setLoading(true);
    try {
      const [sData, uData, wData, jData] = await Promise.all([
        fetchFlipkartSyncStatus().catch(() => null),
        fetchUnconfiguredCategories().catch(() => ({ categories: [] })),
        fetchWorkers().catch(() => ({ workers: [] })),
        fetchWorkerJobs({ marketplace: 'flipkart', job_type: 'RATE_CARD_SCRAPE', limit: 1 }).catch(() => ({ jobs: [] }))
      ]);
      setStatus(sData);
      setUnconfigured(uData?.categories || []);
      setWorkers(wData?.workers || []);
      setActiveJob(current => {
        if (current && ['queued', 'claimed', 'running'].includes(current.status)) return current;
        const latest = jData?.jobs?.[0];
        if (latest && (['queued', 'claimed', 'running'].includes(latest.status) || (latest.status === 'completed' && latest.diff_summary?.hasChanges))) {
          if (['queued', 'claimed', 'running'].includes(latest.status)) {
            setSyncing(true);
          }
          return latest;
        }
        return current;
      });
    } catch (e) {
      console.warn('Status load note:', e.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadStatus();
    const interval = setInterval(loadStatus, 15000);
    return () => clearInterval(interval);
  }, [loadStatus]);

  // Poll active worker job if running
  useEffect(() => {
    if (!activeJob || ['completed', 'published', 'failed', 'cancelled'].includes(activeJob.status)) {
      if (syncing) setSyncing(false);
      return;
    }
    const timer = setInterval(async () => {
      try {
        const res = await fetchWorkerJob(activeJob.id);
        if (res.success && res.job) {
          setActiveJob(res.job);
          if (res.job.status === 'completed') {
            setSyncing(false);
            if (res.job.diff_summary?.diffCount === 0) {
              setToast('✓ Flipkart rate card verified. Live rates in PostgreSQL already 100% identical. Zero rows modified.');
            } else {
              setToast(`✓ Extraction complete. ${res.job.diff_summary?.diffCount || 0} rate changes detected for review.`);
            }
          } else if (res.job.status === 'failed') {
            setSyncing(false);
            setError(res.job.error_message || 'Worker scrape task failed');
          } else if (res.job.status === 'cancelled') {
            setSyncing(false);
            setToast('Job was cancelled.');
          }
        }
      } catch (err) {
        console.warn('Job polling error:', err.message);
      }
    }, 3000);
    return () => clearInterval(timer);
  }, [activeJob, syncing]);

  const handleSyncAll = async () => {
    setSyncing(true);
    setError('');
    setToast('');
    try {
      const res = await syncFlipkartRateCards();
      if (res.success && res.job) {
        setActiveJob(res.job);
        setToast(`✓ Extraction job #${res.job.id} queued for desktop worker. Tracking live progress...`);
      } else if (res.jobId) {
        setActiveJob({ id: res.jobId, status: 'queued', progress_pct: 0, progress_message: 'Job queued' });
        setToast(`✓ Extraction job #${res.jobId} queued for desktop worker.`);
      } else {
        setError(res.error || 'Failed to dispatch worker job');
        setSyncing(false);
      }
    } catch (err) {
      setError(err.response?.data?.error || err.message || 'Worker dispatch failed');
      setSyncing(false);
    }
  };

  const handlePublishJob = async (jobId) => {
    if (!jobId) return;
    setPublishing(true);
    setError('');
    try {
      const res = await publishWorkerJob(jobId);
      if (res.success) {
        setToast(`✓ Successfully published rate card changes to database! Version: ${res.publishResult?.versionName || ''}`);
        setActiveJob(prev => prev ? { ...prev, status: 'published' } : null);
        if (onSyncComplete) onSyncComplete();
        loadStatus();
      } else {
        setError(res.error || 'Failed to publish changes');
      }
    } catch (err) {
      setError(err.response?.data?.error || err.message || 'Publish failed');
    } finally {
      setPublishing(false);
    }
  };

  const handleCancelJob = async () => {
    if (!activeJob?.id) return;
    try {
      await cancelWorkerJob(activeJob.id);
      setActiveJob(prev => prev ? { ...prev, status: 'cancelled', progress_message: 'Cancelled by user' } : null);
      setSyncing(false);
      setToast('Job cancelled successfully.');
    } catch (err) {
      setError(err.response?.data?.error || err.message || 'Failed to cancel job');
    }
  };

  const handleCheckCategory = async (categoryName, autoSync = false) => {
    const cat = (categoryName || customCat || '').trim();
    if (!cat) return;
    setInspecting(true);
    setError('');
    setToast('');
    try {
      const res = await checkCategoryRateCard(cat, autoSync);
      if (res.success) {
        if (res.jobId) {
          setInspectResult(null);
          setActiveJob(res.job || { id: res.jobId, status: 'queued', progress_pct: 0, progress_message: 'Job queued' });
          setToast(`Worker job #${res.jobId} queued for category "${cat}".`);
        } else if (res.rates) {
          setInspectResult(res);
          if (autoSync) {
            setToast(`✓ Category "${cat}" rate card successfully extracted and saved to DB!`);
            if (onSyncComplete) onSyncComplete();
            loadStatus();
          }
        }
      } else {
        setError(res.error || `Could not find rate card for category "${cat}" on Flipkart`);
      }
    } catch (err) {
      setError(err.response?.data?.error || err.message || 'Category check failed');
    } finally {
      setInspecting(false);
    }
  };

  const handleCommitInspected = async () => {
    if (!inspectResult?.category) return;
    await handleCheckCategory(inspectResult.category, true);
  };

  return (
    <div className="bg-surface rounded-2xl border border-border shadow-sm overflow-hidden mb-6">
      {/* Header bar */}
      <div className="p-4 sm:p-5 bg-gradient-to-r from-primary/10 via-primary-container/20 to-surface border-b border-border flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-primary flex items-center justify-center text-on-primary shadow-md">
            <ShoppingCart className="w-5 h-5" aria-hidden="true" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold text-ink">Flipkart live rate card automation</h3>
              {workers.some(w => w.status === 'online') ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-2xs font-medium bg-emerald-100 text-emerald-800" title="Connected desktop worker online">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-600 animate-pulse" />
                  Desktop worker online
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-2xs font-medium bg-amber-100 text-amber-800" title="Launch desktop worker to process automated scraping jobs">
                  <span className="w-1.5 h-1.5 rounded-full bg-amber-600" />
                  Worker standby
                </span>
              )}
            </div>
            <p className="text-xs text-secondary mt-0.5">
              Directly checks & extracts commission, fixed fee, and reverse shipping from Flipkart Seller Hub (<strong className="font-medium text-ink">EthnicJunction</strong>).
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {status?.latestVersion && (
            <div className="hidden sm:block text-right pr-2 border-r border-border">
              <p className="text-2xs text-secondary font-medium">Latest version</p>
              <p className="text-xs font-mono font-medium text-primary truncate max-w-[140px]" title={status.latestVersion.version_name}>
                {status.latestVersion.version_name}
              </p>
            </div>
          )}
          <button
            type="button"
            onClick={handleSyncAll}
            disabled={syncing || inspecting}
            className="px-4 py-2 rounded-xl bg-primary text-on-primary text-xs font-medium hover:bg-primary/90 active:scale-95 transition-colors shadow-sm flex items-center gap-1.5 disabled:opacity-50"
          >
            {syncing ? (
              <>
                <svg aria-hidden="true" className="w-4 h-4 animate-spin" fill="none" viewBox="0 0 24 24">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" />
                </svg>
                <span>Scraping & syncing...</span>
              </>
            ) : (
              <>
                <svg aria-hidden="true" className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                </svg>
                <span>Sync all rates now</span>
              </>
            )}
          </button>
        </div>
      </div>

      {toast && (
        <div className="px-5 py-2.5 bg-emerald-50 border-b border-emerald-200 text-xs font-medium text-emerald-800 flex items-center justify-between">
          <span>{toast}</span>
          <button type="button" onClick={() => setToast('')} className="text-emerald-600 hover:text-emerald-900">✕</button>
        </div>
      )}

      {error && (
        <div className="px-5 py-2.5 bg-rose-50 border-b border-rose-200 text-xs font-medium text-rose-800 flex items-center justify-between">
          <span>{error}</span>
          <button type="button" onClick={() => setError('')} className="text-rose-600 hover:text-rose-900">✕</button>
        </div>
      )}

            {activeJob && (
        <div className="px-5 py-3 bg-primary-container/30 border-b border-primary/20 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className="font-medium text-primary tabular-nums">Job #{activeJob.id}</span>
              <span className="px-2 py-0.5 rounded text-2xs capitalize font-medium bg-white/80 border border-primary/20 text-primary">
                {activeJob.status}
              </span>
              <span className="text-secondary">{activeJob.progress_message || 'Processing...'}</span>
            </div>
            <div className="flex items-center gap-2">
              {['queued', 'claimed', 'running'].includes(activeJob.status) && (
                <button
                  type="button"
                  onClick={handleCancelJob}
                  className="px-2.5 py-1 rounded-lg border border-rose-300 text-rose-700 font-medium text-xs hover:bg-rose-50 active:scale-95 transition-colors"
                >
                  Cancel job
                </button>
              )}
              {activeJob.status === 'completed' && activeJob.diff_summary?.diffCount > 0 && (
                <button
                  type="button"
                  onClick={() => handlePublishJob(activeJob.id)}
                  disabled={publishing}
                  className="px-3 py-1 rounded-lg bg-emerald-700 text-white font-medium text-xs hover:bg-emerald-800 active:scale-95 transition-colors shadow-sm flex items-center gap-1 disabled:opacity-50"
                >
                  {publishing ? 'Publishing...' : 'Approve & publish to PostgreSQL'}
                </button>
              )}
            </div>
          </div>
          {activeJob.status === 'running' && (
            <div className="w-full bg-gray-200 rounded-full h-1.5 mt-2 overflow-hidden">
              <div className="bg-primary h-1.5 rounded-full transition-[width] duration-300" style={{ width: `${activeJob.progress_pct || 20}%` }} />
            </div>
          )}
          {activeJob.status === 'completed' && activeJob.diff_summary?.diffs?.length > 0 && (
            <div className="mt-3 p-3 bg-white rounded-xl border border-primary/10 max-h-48 overflow-y-auto">
              <div className="font-medium text-2xs text-ink mb-1 tabular-nums">Detected rate differences ({activeJob.diff_summary.diffCount}):</div>
              <ul className="space-y-1 text-2xs">
                {activeJob.diff_summary.diffs.map((d, i) => (
                  <li key={i} className="flex items-center justify-between text-secondary">
                    <span><strong className="font-medium">{d.category}</strong> ({d.table}): {d.details || d.slab}</span>
                    <span className="text-primary font-medium tabular-nums whitespace-nowrap">{d.oldRate ?? 'None'} → {d.newRate}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {/* Dynamic New Category Discovery & Checker */}
      <div className="p-4 sm:p-5 space-y-4">
        {/* Unconfigured categories chips */}
        {unconfigured.length > 0 && (
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <span className="text-2xs font-medium text-secondary tabular-nums">
                Unconfigured categories in orders ({unconfigured.length})
              </span>
              <span className="text-2xs text-secondary">Click any category to inspect Flipkart rate card live:</span>
            </div>
            <div className="flex flex-wrap gap-2">
              {unconfigured.map(c => (
                <button
                  key={c.category}
                  type="button"
                  onClick={() => handleCheckCategory(c.category)}
                  disabled={inspecting}
                  className="px-2.5 py-1 rounded-lg border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-900 text-xs font-medium transition-colors flex items-center gap-1.5 active:scale-95 disabled:opacity-50"
                >
                  <span>{c.category}</span>
                  <span className="px-1.5 py-0.2 rounded-full bg-amber-200/80 text-2xs text-amber-800 tabular-nums whitespace-nowrap">
                    {c.order_count} orders
                  </span>
                  <span className="text-amber-700 font-medium inline-flex items-center gap-1"><Search className="w-3.5 h-3.5" aria-hidden="true" /> Check</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Custom Category Input & Check Tool */}
        <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-border">
          <div className="flex-1 min-w-[220px]">
            <input
              type="text"
              value={customCat}
              onChange={e => setCustomCat(e.target.value)}
              placeholder="Check any category (e.g. lehenga_choli, blouse, gown, dupatta, shirt)..."
              className="w-full px-3 py-2 rounded-xl border border-border text-xs text-ink placeholder:text-outline focus:outline-none focus:border-primary focus:ring-1 focus:ring-primary"
            />
          </div>
          <button
            type="button"
            onClick={() => handleCheckCategory(customCat, false)}
            disabled={inspecting || !customCat.trim()}
            className="px-3.5 py-2 rounded-xl bg-surface-container hover:bg-surface-container-high border border-border text-ink text-xs font-medium transition-colors disabled:opacity-40 flex items-center gap-1"
          >
            {inspecting ? (
              <span>Inspecting Flipkart...</span>
            ) : (
              <>
                <span className="inline-flex items-center gap-1.5"><Search className="w-3.5 h-3.5" aria-hidden="true" /> Inspect rates</span>
              </>
            )}
          </button>
          <button
            type="button"
            onClick={() => handleCheckCategory(customCat, true)}
            disabled={inspecting || !customCat.trim()}
            className="px-3.5 py-2 rounded-xl bg-primary-container hover:bg-primary-container/80 text-primary text-xs font-medium transition-colors disabled:opacity-40 flex items-center gap-1"
          >
            <span className="inline-flex items-center gap-1.5"><Zap className="w-3.5 h-3.5" aria-hidden="true" /> Inspect & sync to DB</span>
          </button>
        </div>

        {/* Live Inspection Result Card */}
        {inspectResult && (
          <div className="rounded-xl border border-primary/20 bg-primary/5 p-4 space-y-3 animate-[modal-fade-in_200ms_ease-out]">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-primary/10 pb-2.5">
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold text-ink">
                  Rate card for <span className="text-primary capitalize">{inspectResult.category}</span>
                </span>
                <span className={`px-2 py-0.5 rounded-full text-2xs font-medium ${
                  inspectResult.isConfiguredInDb ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'
                }`}>
                  {inspectResult.isConfiguredInDb ? 'Configured in DB' : 'New / unconfigured'}
                </span>
                <span className="text-2xs text-secondary">
                  (Found 9 tables on Flipkart)
                </span>
              </div>
              <div className="flex items-center gap-2">
                {!inspectResult.synced && (
                  <button
                    type="button"
                    onClick={handleCommitInspected}
                    disabled={inspecting}
                    className="px-3 py-1.5 rounded-lg bg-primary text-on-primary text-xs font-medium hover:bg-primary/90 shadow-sm active:scale-95 transition-colors"
                  >
                    <span className="inline-flex items-center gap-1.5"><Save className="w-3.5 h-3.5" aria-hidden="true" /> Save to database</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setInspectResult(null)}
                  className="text-xs text-outline hover:text-ink px-1.5 py-1"
                >
                  ✕
                </button>
              </div>
            </div>

            {/* Fees Breakdown Grid */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
              {/* Commission */}
              <div className="p-3 rounded-lg bg-surface border border-border space-y-1.5">
                <p className="font-medium text-ink flex items-center gap-1 tabular-nums">
                  <Percent className="w-4 h-4" aria-hidden="true" /> Commission slabs ({inspectResult.rates?.commissionsCount || 0})
                </p>
                <div className="space-y-1 text-secondary tabular-nums">
                  {(inspectResult.rates?.data?.commissions || []).slice(0, 4).map((c, idx) => (
                    <div key={idx} className="flex justify-between text-2xs">
                      <span>₹{c.price_min} - ₹{c.price_max}</span>
                      <strong className="font-medium text-ink">{(c.rate * 100).toFixed(1)}%</strong>
                    </div>
                  ))}
                  {(!inspectResult.rates?.data?.commissions || inspectResult.rates.data.commissions.length === 0) && (
                    <p className="text-2xs text-secondary">0% standard rate</p>
                  )}
                </div>
              </div>

              {/* Fixed Fee */}
              <div className="p-3 rounded-lg bg-surface border border-border space-y-1.5">
                <p className="font-medium text-ink flex items-center gap-1 tabular-nums">
                  <Tag className="w-4 h-4" aria-hidden="true" /> Fixed fee slabs ({inspectResult.rates?.fixedFeesCount || 0})
                </p>
                <div className="space-y-1 text-secondary tabular-nums">
                  {(inspectResult.rates?.data?.fixedFees || [])
                    .filter(f => f.fulfilment_type === 'Silver' || f.fulfilment_type === 'Bronze')
                    .slice(0, 3)
                    .map((f, idx) => (
                      <div key={idx} className="flex justify-between text-2xs">
                        <span>{f.fulfilment_type} (₹{f.price_min} - ₹{f.price_max})</span>
                        <strong className="font-medium text-ink">₹{f.rate}</strong>
                      </div>
                    ))}
                </div>
              </div>

              {/* Reverse Shipping */}
              <div className="p-3 rounded-lg bg-surface border border-border space-y-1.5">
                <p className="font-medium text-ink flex items-center gap-1 tabular-nums">
                  <Truck className="w-4 h-4" aria-hidden="true" /> Reverse shipping slabs ({inspectResult.rates?.reverseShippingCount || 0})
                </p>
                <div className="space-y-1 text-secondary tabular-nums">
                  {(inspectResult.rates?.data?.reverseShipping || []).slice(0, 2).map((r, idx) => (
                    <div key={idx} className="text-2xs leading-tight">
                      <div className="font-medium text-ink">{r.weight_slab}</div>
                      <div className="text-secondary">Local: ₹{r.local_fee} | Zonal: ₹{r.zonal_fee} | Nat: ₹{r.national_fee}</div>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* Changes detected count */}
            {inspectResult.changesCount > 0 && (
              <div className="text-2xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-2 font-medium tabular-nums">
                <Zap className="w-3.5 h-3.5 inline-block -mt-0.5" aria-hidden="true" /> <strong className="font-medium">{inspectResult.changesCount} rate differences detected</strong> compared to currently active rates.
                {!inspectResult.synced && ' Click "Save to database" to auto-close prior periods and activate these rates.'}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/* ─── Main page ───────────────────────────────────────────────── */
function RateCardNotificationPanel() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [testing, setTesting] = useState(false);
  const [message, setMessage] = useState('');

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setData(await fetchRateCardNotificationStatus());
      setMessage('');
    } catch (error) {
      setMessage(error.response?.data?.error || error.message || 'Could not load email status');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  async function sendTest() {
    setTesting(true); setMessage('');
    try {
      const result = await sendRateCardNotificationTest();
      const status = result.event?.status || 'unknown';
      const testMessage = status === 'accepted'
        ? 'Test accepted by Resend. Check payments@youthnic.shop inbox.'
        : `Test status: ${status}${result.event?.error_message ? ` — ${result.event.error_message}` : ''}`;
      await refresh();
      setMessage(testMessage);
    } catch (error) {
      setMessage(error.response?.data?.error || error.message || 'Test email failed');
    } finally {
      setTesting(false);
    }
  }

  const statusStyle = status => ({
    accepted: 'bg-emerald-100 text-emerald-700',
    skipped: 'bg-amber-100 text-amber-700',
    failed: 'bg-rose-100 text-rose-700',
  }[status] || 'bg-surface-container text-secondary');

  return (
    <div className="bg-surface rounded-xl border border-border/80 shadow-sm overflow-hidden">
      <div className="px-5 py-4 border-b border-border flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-sm font-semibold text-ink">Rate-card change email</p>
          <p className="text-xs text-secondary mt-0.5">Every add, edit, deletion, rate period, publish, and rollback is logged and notified.</p>
        </div>
        <button type="button" onClick={sendTest} disabled={loading || testing || !data?.configured}
          className="px-3 py-2 rounded-lg bg-primary text-on-primary text-xs font-medium hover:bg-primary disabled:opacity-50 transition-colors">
          {testing ? 'Sending test…' : 'Send test email'}
        </button>
      </div>
      <div className="px-5 py-3 bg-surface-container-low/70 text-xs">
        {loading ? <span className="text-secondary">Checking Resend setup…</span> : data ? (
          <div className="space-y-1">
            <p className={data.configured ? 'text-emerald-700 font-medium' : 'text-amber-700 font-medium'}>
              {data.configured ? `Ready to notify ${data.recipient}` : `Not ready — add ${(data.missing || []).join(' and ')} on the VPS`}
            </p>
            <p className="text-secondary">{data.deliveryMeaning}</p>
          </div>
        ) : <span className="text-rose-600">{message || 'Email status unavailable'}</span>}
        {message && data && <p className="mt-2 text-secondary">{message}</p>}
      </div>
      {!!data?.events?.length && (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-surface border-b border-border text-secondary">
              <tr><th className="text-left font-medium px-5 py-2">When</th><th className="text-left font-medium px-3 py-2">Event</th><th className="text-left font-medium px-3 py-2">Status</th><th className="text-left font-medium px-3 py-2">Details</th></tr>
            </thead>
            <tbody>
              {data.events.slice(0, 5).map(event => (
                <tr key={event.id} className="border-b border-border last:border-0">
                  <td className="px-5 py-2 text-secondary whitespace-nowrap">{event.created_at ? new Date(event.created_at).toLocaleString('en-IN') : '—'}</td>
                  <td className="px-3 py-2 text-ink">{event.event_type.replace(/_/g, ' ')}</td>
                  <td className="px-3 py-2"><span className={`inline-flex px-2 py-0.5 rounded-full font-medium ${statusStyle(event.status)}`}>{event.status}</span></td>
                  <td className="px-3 py-2 text-secondary max-w-xs truncate" title={event.error_message || event.subject}>{event.error_message || event.subject}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export default function RateCardConfigPage() {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const [searchParams, setSearchParams] = useSearchParams();
  // The URL is the single source of truth for the selected marketplace and
  // account: deep links (Payment Check's "Configure … Rate Card"), later
  // query-only navigation, reload and back/forward all show the same card.
  const { marketplace, sellerAccount } = useMemo(
    () => rateCardSelectionFromParams(searchParams, MARKETPLACES),
    [searchParams],
  );
  // Written by the same helper the parser is tested against, so any account id
  // the account picker offers (Admin → Marketplace Accounts stores free text:
  // spaces, '&', non-Latin text) reads back intact.
  // react-router 6.30 hands a functional setSearchParams the params of the
  // render that created it, so two writes in one tick both start from the same
  // old URL and the later one silently undoes the earlier. Every write here
  // builds on the newest params instead (synced from the router whenever its
  // params actually change).
  const latestParams = useRef(searchParams);
  const routerParams = useRef(searchParams);
  if (routerParams.current !== searchParams) {
    routerParams.current = searchParams;
    latestParams.current = searchParams;
  }
  const writeParams = useCallback(build => {
    const next = build(new URLSearchParams(latestParams.current));
    if (!next) return;
    latestParams.current = next;
    setSearchParams(next, { replace: true });
  }, [setSearchParams]);
  const selectRateCard = useCallback((nextMarketplace, nextAccount) => {
    writeParams(previous => withRateCardSelection(previous, nextMarketplace, nextAccount));
  }, [writeParams]);
  // `forMarketplace` is the marketplace the account belongs to. The check runs
  // against the newest params, after any marketplace switch written earlier in
  // the same tick, so a late callback for the old marketplace (an account list that arrived
  // just as the user switched) is dropped instead of writing its account into
  // the new marketplace.
  const setAccount = useCallback((nextAccount, forMarketplace) => {
    writeParams(previous => {
      const current = rateCardSelectionFromParams(previous, MARKETPLACES).marketplace;
      if (forMarketplace && forMarketplace !== current) return null;
      return withRateCardSelection(previous, current, nextAccount);
    });
  }, [writeParams]);
  const [tab, setTab] = useState(TABS[0]);
  const [coverage, setCoverage] = useState(undefined);
  const [coverageVer, setCoverageVer] = useState(0);
  // Bumped when an approval changes live rates: remounts the fee tables and version history so they reload.
  const [ratesVer, setRatesVer] = useState(0);
  const [showHelp, setShowHelp] = useState(false);
  // Pending fee-monitoring approvals, mirrored in a header badge so the queue
  // stays visible now that the panel renders below the fee tables.
  const [pendingApprovals, setPendingApprovals] = useState(0);
  const [approvalTick, setApprovalTick] = useState(0);
  const handleQueueChanged = useCallback(() => setApprovalTick(t => t + 1), []);

  useEffect(() => {
    if (!isAdmin) return undefined;
    let cancelled = false;
    fetchFeeMonitoringRuns('anomalies_detected', 200)
      .then(data => {
        if (cancelled) return;
        const runs = Array.isArray(data?.runs) ? data.runs : [];
        setPendingApprovals(runs.filter(r => r.status === 'anomalies_detected').length);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [isAdmin, ratesVer, approvalTick]);

  const scrollToApprovals = () => {
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    document.getElementById('fee-monitoring-approvals')?.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
  };

  const handleCoverageDirty = useCallback(() => {
    setCoverageVer(v => v + 1);
  }, []);
  const handleRatesApproved = useCallback(() => {
    setCoverageVer(v => v + 1);
    setRatesVer(v => v + 1);
  }, []);

  const handleMarketplaceChange = (mp) => {
    const meta = MARKETPLACES.find(m => m.id === mp);
    selectRateCard(mp, meta?.defaultAccount || 'default');
  };

  // Amazon is priced only from amazon_rate_card_rules (AmazonRateCardEditor); the generic fee tables do not apply to it.
  const isAmazon = marketplace === 'amazon';
  const isFlipkartFamily = marketplace === 'flipkart' || marketplace === 'shopsy';

  // Load coverage whenever marketplace, account, or coverageVer changes
  useEffect(() => {
    if (isAmazon) { setCoverage(null); return undefined; }
    setCoverage(undefined);
    let cancelled = false;
    Promise.all([
      fetchRateCardCategoryList(marketplace, sellerAccount, true),
      ...TABS.map(type =>
        fetchRateCardConfig(type, marketplace, sellerAccount).catch(() => ({ rows: [] }))
      ),
    ]).then(([catData, ...configs]) => {
      if (cancelled) return;
      const allCats = (catData.categories || []).filter(Boolean).sort();
      const gaps    = {};
      // Compute "active for today" from start_date / end_date rather than a
      // non-existent `is_active` column. rowStatus(r) does the right thing
      // for legacy rows that have NULL start_date (they stay active).
      TABS.forEach((type, i) => {
        const rows = configs[i]?.rows || configs[i] || [];
        const activeCats = new Set(
          rows.filter(r => rowStatus(r) === 'active' && !r.brand_name).map(r => r.category)
        );
        gaps[type] = allCats.filter(c => !activeCats.has(c));
      });
      // Per-category brands sold without an active brand commission row;
      // the coverage panel shows them as chips under each missing category.
      const brandGaps = catData.brandGaps || {};
      setCoverage({ allCategories: allCats, gaps, brandGaps });
    }).catch(err => {
      console.error('Failed to load coverage', err);
      if (!cancelled) setCoverage(null);
    });
    return () => { cancelled = true; };
  }, [marketplace, sellerAccount, coverageVer, isAmazon]);

  // Make sure tab is valid if marketplace changes (if we had different tabs)
  useEffect(() => {
    if (!TABS.includes(tab)) setTab(TABS[0]);
  }, [marketplace, tab]);

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-7xl mx-auto space-y-6">
      <PageHeader
        title="Rate Card Config"
        subtitle="Manage fee rates per marketplace & category · Saved to PostgreSQL · Used in reconciliation"
      >
        {isAdmin && pendingApprovals > 0 && (
          <button
            type="button"
            onClick={scrollToApprovals}
            className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-amber-100 border border-amber-300 text-amber-900 text-xs font-medium hover:bg-amber-200 transition-colors whitespace-nowrap tabular-nums"
          >
            <span className="w-2 h-2 rounded-full bg-amber-500 animate-pulse" aria-hidden="true" />
            {pendingApprovals >= 200 ? '200+' : pendingApprovals} fee change{pendingApprovals === 1 ? '' : 's'} awaiting approval
          </button>
        )}
      </PageHeader>

      {/* ── 1. Top Marketplace Selector Navigation Bar ── */}
      <div className="bg-surface rounded-2xl border border-border shadow-sm p-4">
        <div className="flex items-center justify-between gap-3 mb-3">
          <div className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-primary" />
            <p className="text-xs font-medium text-secondary">Select marketplace channel</p>
          </div>
          {MARKETPLACES.find(m => m.id === marketplace)?.note && (
            <span className="text-2xs text-secondary font-medium">
              {MARKETPLACES.find(m => m.id === marketplace).note}
            </span>
          )}
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 xl:grid-cols-7 gap-2.5">
          {MARKETPLACES.filter(mp => mp.id !== 'shopsy').map(mp => {
            const isSelected = marketplace === mp.id || (mp.id === 'flipkart' && isFlipkartFamily);
            return (
              <button
                key={mp.id}
                type="button"
                onClick={() => handleMarketplaceChange(mp.id)}
                className={`flex flex-col items-start gap-1 p-3 rounded-xl border text-left transition-colors ${
                  isSelected
                    ? 'bg-primary text-on-primary border-primary shadow-md ring-2 ring-primary/25'
                    : 'bg-surface text-secondary border-border hover:border-primary/40 hover:bg-primary-container/20'
                }`}
              >
                <div className="flex items-center justify-between w-full">
                  <span aria-hidden="true" className={`w-9 h-9 rounded-lg flex items-center justify-center font-display text-sm font-medium ${isSelected ? 'bg-white/15 text-on-primary' : 'bg-primary-container text-primary'}`}>
                    {mp.label.charAt(0)}
                  </span>
                  {isSelected && (
                    <span className="w-2 h-2 rounded-full bg-white/80 animate-pulse" />
                  )}
                </div>
                <span className={`text-sm font-medium mt-1 ${isSelected ? 'text-on-primary' : 'text-ink'}`}>
                  {mp.label}
                </span>
                <span className={`text-2xs ${isSelected ? 'text-on-primary/80' : 'text-secondary'}`}>
                  {mp.id.includes('myntra') ? 'Myntra MJIPL' : mp.id === 'flipkart' ? 'Flipkart & Shopsy' : 'Active channel'}
                </span>
              </button>
            );
          })}
        </div>

        {/* Account strip & utility bar */}
        <div className="mt-4 pt-3.5 border-t border-border flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            {isFlipkartFamily && (
              <div role="group" aria-label="Flipkart selling framework" className="flex gap-1.5">
                {[['flipkart', 'Flipkart'], ['shopsy', 'Shopsy']].map(([id, label]) => (
                  <button key={id} type="button" aria-pressed={marketplace === id} onClick={() => selectRateCard(id, sellerAccount)}
                    className={`rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${marketplace === id ? 'border-primary bg-primary text-on-primary' : 'border-border text-secondary hover:bg-surface-container'}`}>
                    {label} rates
                  </button>
                ))}
              </div>
            )}
            <AccountStrip marketplace={marketplace} value={sellerAccount} onChange={setAccount} />
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setShowHelp(v => !v)}
              className="text-xs font-medium px-3 py-1.5 rounded-lg border border-border text-secondary hover:text-ink hover:bg-surface-container transition-colors flex items-center gap-1.5"
            >
              <svg aria-hidden="true" className="w-3.5 h-3.5 text-primary" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
              {showHelp ? 'Hide guide' : 'How rate cards work'}
            </button>
          </div>
        </div>
      </div>

      {showHelp && (
        <div className="rounded-2xl border border-primary/30 bg-primary-container/30 p-4 text-xs text-secondary leading-relaxed space-y-2 animate-[modal-fade-in_200ms_ease-out]">
          <div className="flex items-center gap-2 text-primary font-medium">
            <Lightbulb className="w-4 h-4" aria-hidden="true" />
            <span>Rate card workflow guide</span>
          </div>
          <p>① <strong className="font-medium">Pick marketplace &amp; account</strong> above to configure rates specific to that legal entity.</p>
          <p>② <strong className="font-medium">Add rate period:</strong> Enter effective from date, rates, and slabs. Leaving end date blank marks it as the current active rate.</p>
          <p>③ <strong className="font-medium">Auto-close:</strong> When adding a new active period, the previous rate automatically ends on the day before, ensuring historical order reconciliation remains 100% accurate.</p>
          <p>④ <strong className="font-medium">Resolving overlaps:</strong> If earlier historical periods were left open, use the 1-click &quot;Auto-close all overlaps&quot; button to clean up transition dates instantly.</p>
        </div>
      )}

      {!isAmazon && coverage !== null && (
        <MarketplaceCoverageSummary coverage={coverage} marketplace={marketplace} />
      )}

      {isAmazon && <AmazonRateCardEditor sellerAccount={sellerAccount} />}

      {/* ── 2. Fee Type Tabs Bar ── */}
      {!isAmazon && <div id="fee-type-tabs" className="bg-surface rounded-2xl border border-border shadow-sm overflow-hidden">
        <div className="border-b border-border px-3 pt-3 flex gap-1.5 overflow-x-auto bg-surface-container-low/40">
          {TABS.map(key => {
            const cfg    = FEE_CONFIGS[key];
            const isAct  = tab === key;
            const gapCnt = coverage?.gaps?.[key]?.length || 0;
            return (
              <button
                key={key}
                type="button"
                onClick={() => setTab(key)}
                className={`flex items-center gap-2 px-3 py-3 text-xs sm:text-sm font-medium rounded-t-xl whitespace-nowrap shrink-0 transition-colors ${
                  isAct
                    ? 'bg-primary text-on-primary -mb-px border-t border-x border-primary shadow-sm'
                    : 'text-secondary hover:text-ink hover:bg-surface-container-low border-t border-x border-transparent'
                }`}
              >
                <cfg.icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>{cfg.title}</span>
                {coverage && (
                  gapCnt > 0 ? (
                    <span className={`ml-1 min-w-[20px] h-[20px] px-1 text-2xs font-medium tabular-nums rounded-full leading-none flex items-center justify-center ${
                      isAct ? 'bg-white/20 text-on-primary' : 'bg-amber-700 text-white'
                    }`}>
                      {gapCnt}
                    </span>
                  ) : (
                    <span className={`ml-1 text-2xs font-medium ${isAct ? 'text-on-primary/90' : 'text-emerald-600'}`}>
                      ✓
                    </span>
                  )
                )}
              </button>
            );
          })}
        </div>
        <div className="p-4 sm:p-6">
          <FeeTypeView
            key={`${tab}_${marketplace}_${sellerAccount}_${ratesVer}`}
            type={tab}
            marketplace={marketplace}
            sellerAccount={sellerAccount}
            coverage={coverage}
            onCoverageDirty={handleCoverageDirty}
          />
        </div>
      </div>}

      {/* ── 3. Operations panels (below the fee tables they support) ── */}
      {marketplace === 'flipkart' && (
        <FlipkartAutomationPanel onSyncComplete={handleCoverageDirty} />
      )}

      {isAdmin && (
        <div id="fee-monitoring-approvals" className="scroll-mt-24">
          <FeeMonitoringApprovalPanel onApproved={handleRatesApproved} onQueueChanged={handleQueueChanged} />
        </div>
      )}

      {isAdmin && (
        <p className="text-xs text-secondary">
          Seller Hub sessions, backfill and sync status are on{' '}
          <Link to="/desktop-agent" className="font-medium text-primary hover:underline">Desktop Agent</Link>.
        </p>
      )}

      {isAdmin && (marketplace === 'myntra_vb' || marketplace === 'myntra_ej') && (
        <MyntraLogisticsSeedPanel key={marketplace} initialAccount={marketplace} />
      )}

      {!isAmazon && <RateCardVersionPanel
        key={`versions-${ratesVer}`}
        marketplace={marketplace}
        sellerAccount={sellerAccount}
        onRestored={handleCoverageDirty}
      />}

      <RateCardNotificationPanel />
    </div>
  );
}
