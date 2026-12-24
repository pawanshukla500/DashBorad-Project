import { useState, useEffect, useCallback, useMemo, useRef, useId } from 'react';
import { Banknote, Factory, IndianRupee, Landmark, Package, Receipt, TriangleAlert, Undo2, Zap } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  ComposedChart, Bar, Line, XAxis, YAxis, Tooltip, Legend,
  ResponsiveContainer, CartesianGrid, Cell, PieChart, Pie,
} from 'recharts';
import {
  fetchProfitAnalysis,
  fetchSkuMaster, fetchUnmappedSkus,
  uploadSkuMasterFile, addSkuMasterRow, updateSkuMasterRow,
  deleteSkuMasterRow, clearSkuMaster,
  mergeSingleSku, fetchVbExportSkus, updateVbExportSku, fetchUnmergedSkus,
  downloadVbExportPrefilledTemplate,
} from '../api/client';
import { useFilters } from '../context/FilterContext';
import { useAuth } from '../context/AuthContext';
import { hasRole } from '../utils/roles';
import { OPS_ROLES } from '../navigation';
import useFetch from '../hooks/useFetch';
import { useAnimatedDisplayValue } from '../hooks/useAnimatedDisplayValue';
import PageHeader from '../components/PageHeader';
import ExportButton from '../components/ExportButton';
import {
  currencyCompact,
  currencyRounded as rupee,
  formatNumber as fmt,
  percentageOrDash as pct,
  toNum,
} from '../utils/format';
import { buildProfitAnalysisExport, CUSTOM_CHARGE_TYPE_LABELS, FEE_BREAKDOWN_ROWS } from '../utils/exportXlsx';
import { returnRiskBand } from '../utils/returnRisk';
import { outstandingHref } from '../utils/outstandingLinks';
import { CHART_COLORS, CHART_PALETTE } from '../components/charts/chartTheme';

// ── Formatters ──────────────────────────────────────────────────────────────────
const fmtK = (v) => currencyCompact(v, '—');

// ── Weight slab: stored as upper-bound number, displayed as range ───────────────
export const WEIGHT_SLABS = [
  { value: 0.5,  label: '0 – 0.5 kg' },
  { value: 1,    label: '0.5 – 1 kg' },
  { value: 1.5,  label: '1 – 1.5 kg' },
  { value: 2,    label: '1.5 – 2 kg' },
  { value: 3,    label: '2 – 3 kg' },
  { value: 5,    label: '3 – 5 kg' },
  { value: 10,   label: '5 – 10 kg' },
];

export function fmtWeightSlab(v) {
  if (v == null || v === '') return '—';
  const found = WEIGHT_SLABS.find(s => +s.value === +v);
  return found ? found.label : `${v} kg`;
}

// ── Suggest Base VB EXPORT SKU from Listing SKU ────────────────────────────────
export function suggestVbSku(listingSku) {
  if (!listingSku) return '';
  return String(listingSku)
    .replace(/[_-](?:INFNew|AI|New|FK|M|AZ|FBA|Flex|B2B|B2C)$/i, '')
    .replace(/[_-][SMLXL23456]+(?:[_-]New)?$/i, '')
    .trim();
}

// ── Marketplace Badges ──────────────────────────────────────────────────────────
const MP_BADGE = {
  flipkart: 'bg-primary-container text-primary',
  amazon:   'bg-amber-100 text-amber-700',
  myntra:   'bg-pink-100 text-pink-700',
  meesho:   'bg-purple-100 text-purple-700',
  all:      'bg-surface-container text-secondary',
};
function mpCls(mp) { return MP_BADGE[(mp||'').toLowerCase()] || 'bg-surface-container text-secondary'; }

// ── KPI card ────────────────────────────────────────────────────────────────────
function KpiCard({ label, value, sub, adjusted, color = 'slate', icon, trend }) {
  const colors = {
    slate:   'bg-surface border-border text-ink',
    indigo:  'bg-primary-container border-primary text-primary',
    emerald: 'bg-emerald-50 border-emerald-200 text-emerald-700',
    rose:    'bg-rose-50 border-rose-200 text-rose-700',
    amber:   'bg-amber-50 border-amber-200 text-amber-700',
    violet:  'bg-violet-50 border-violet-200 text-violet-700',
  };
  const trendColor = trend > 0 ? 'text-emerald-600' : trend < 0 ? 'text-rose-500' : 'text-secondary';
  const animatedValue = useAnimatedDisplayValue(value);
  const Icon = icon;

  return (
    <div className={`rounded-xl border px-5 py-4 shadow-sm ${colors[color]}`}>
      <div className="flex items-start justify-between mb-2">
        <p className="text-2xs font-medium text-secondary">{label}</p>
        {Icon && <Icon className="w-5 h-5 opacity-60" aria-hidden="true" />}
      </div>
      <p className={`text-financial-lg leading-tight tabular-nums ${color !== 'slate' ? '' : 'text-ink'}`}>{animatedValue}</p>
      {sub && <p className="text-xs text-secondary mt-0.5 tabular-nums">{sub}</p>}
      {adjusted && <p className="text-xs font-medium text-amber-800 mt-0.5 tabular-nums">{adjusted}</p>}
      {trend != null && (
        <p className={`text-xs font-medium mt-1 tabular-nums ${trendColor}`}>
          {trend > 0 ? '▲' : trend < 0 ? '▼' : '●'} {Math.abs(+trend).toFixed(1)}% margin
        </p>
      )}
    </div>
  );
}

// Net Bank Receipt rule (backend NET_CASH_SQL), shown wherever Net Bank appears.
const NET_BANK_NOTE = 'Flipkart and Amazon refunds are already netted in bank received; Myntra refunds are deducted separately.';

// ── Profit flow: each "=" row is the sum of the signed rows above it ─────────────
function ProfitFlow({ s, adjustment }) {
  if (!s) return null;
  const revenue = +s.grossRevenue || 0;
  const rows = [
    { label: 'Gross revenue', value: +s.grossRevenue || 0, color: 'bg-primary' },
    { label: 'Marketplace fees', value: +s.fkTotalFees || 0, color: 'bg-amber-400', info: 'info · already deducted from bank received' },
    { label: 'Bank received', value: +s.bankReceived || 0, color: 'bg-sky-500' },
    { label: 'Refund debited', value: +s.totalRefunds || 0, color: 'bg-rose-300', info: 'info · Flipkart / Amazon refunds already in bank received' },
    { label: '− Myntra refunds', value: -((+s.bankReceived || 0) - (+s.netBank || 0)), color: 'bg-rose-500' },
    { label: '= Net bank receipt', value: +s.netBank || 0, color: 'bg-emerald-500', total: true },
    { label: '− COGS', value: -(+s.totalCogs || 0), color: 'bg-orange-400' },
    { label: '= Gross profit', value: +s.grossProfit || 0, color: s.grossProfit >= 0 ? 'bg-emerald-600' : 'bg-rose-600', total: true },
  ];
  if (adjustment?.applied) {
    rows.push(
      { label: '± Charges adjustment', value: (+adjustment.grossProfit || 0) - (+s.grossProfit || 0), color: 'bg-amber-600' },
      { label: '= Adjusted gross profit', value: +adjustment.grossProfit || 0, color: adjustment.grossProfit >= 0 ? 'bg-emerald-600' : 'bg-rose-600', total: true },
    );
  }

  const max = Math.max(...rows.map(x => Math.abs(x.value)));

  return (
    <div className="space-y-2">
      {rows.map(it => (
        <div key={it.label} className="flex items-center gap-3">
          {/* Narrower columns below sm and the % on its own line keep the flow inside a 375px viewport. */}
          <div className="w-28 sm:w-40 shrink-0 text-right">
            <p className={`text-xs ${it.total ? 'font-medium text-ink' : 'text-secondary'}`}>{it.label}</p>
            {it.info && <p className="text-2xs text-secondary">{it.info}</p>}
          </div>
          <div className="flex-1 min-w-0 relative h-6 bg-surface-container rounded overflow-hidden">
            <div
              className={`h-full ${it.color} rounded transition-[width] ${it.info ? 'opacity-50' : ''}`}
              style={{ width: `${max > 0 ? (Math.abs(it.value) / max) * 100 : 0}%` }}
            />
          </div>
          <div className="w-24 sm:w-32 text-xs font-medium text-right shrink-0 tabular-nums">
            <span className={it.info ? 'text-secondary' : it.value < 0 ? 'text-rose-700' : 'text-ink'}>
              {it.value < 0 ? '−' : ''}₹{fmt(Math.abs(it.value), 0)}
            </span>
            <span className="block text-secondary sm:inline sm:ml-1">({revenue > 0 ? Math.abs((it.value / revenue) * 100).toFixed(1) : '0.0'}%)</span>
          </div>
        </div>
      ))}
      <p className="pt-1 text-2xs text-secondary">
        Revenue minus fees differs from bank received because of unsettled, cancelled and returned orders. {NET_BANK_NOTE}
      </p>
    </div>
  );
}

// ── Custom Recharts Tooltip ──────────────────────────────────────────────────────
function ChartTooltip({ active, payload, label }) {
  if (!active || !payload?.length) return null;
  return (
    <div className="bg-surface border border-border shadow-lg rounded-xl px-4 py-3 text-xs">
      <p className="font-medium text-ink mb-2">{label}</p>
      {payload.map(p => (
        <div key={p.dataKey} className="flex items-center gap-2 mb-0.5">
          <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: p.color }} />
          <span className="text-secondary">{p.name}:</span>
          <span className="font-medium text-ink tabular-nums">₹{fmt(p.value, 0)}</span>
        </div>
      ))}
    </div>
  );
}

// ── Tab pill ────────────────────────────────────────────────────────────────────
// Roving focus: only the selected tab is in the Tab order; arrows move between tabs.
function Tab({ id, panelId, label, active, onClick, badge }) {
  return (
    <button
      type="button"
      role="tab"
      id={id}
      aria-selected={active}
      aria-controls={active ? panelId : undefined}
      tabIndex={active ? 0 : -1}
      onClick={onClick}
      className={`relative px-4 py-2 rounded-lg text-sm font-medium transition flex items-center gap-2 whitespace-nowrap ${
        active ? 'bg-primary text-white shadow-sm' : 'text-secondary hover:text-ink hover:bg-surface-container'
      }`}
    >
      <span>{label}</span>
      {badge > 0 && (
        <span className={`px-1.5 py-0.2 rounded-full text-2xs font-medium tabular-nums ${
          active ? 'bg-white text-primary' : 'bg-amber-700 text-white'
        }`}>
          {badge}
        </span>
      )}
    </button>
  );
}

// ── Trend chart (in-tab Profit / Settlement mode toggle) ──────────────────────────
const TREND_MODES = {
  profit: {
    label: 'Profit',
    title: 'Revenue / fees / COGS / gross profit',
    bars: [
      { dataKey: 'revenue', name: 'Revenue', fill: CHART_COLORS.primary },
      { dataKey: 'fkTotalFees', name: 'Fees', fill: '#fbbf24' },
      { dataKey: 'cogs', name: 'COGS', fill: '#fb923c' },
    ],
    line: { dataKey: 'grossProfit', name: 'Gross profit' },
  },
  settlement: {
    label: 'Settlement',
    title: 'Revenue / bank received / refunds / net bank',
    bars: [
      { dataKey: 'revenue', name: 'Revenue', fill: CHART_COLORS.primary },
      { dataKey: 'bankReceived', name: 'Bank received', fill: CHART_PALETTE[6] },
      { dataKey: 'refunds', name: 'Refunds', fill: CHART_COLORS.warning },
    ],
    line: { dataKey: 'netBank', name: 'Net bank' },
  },
};

function TrendChart({ data }) {
  const [mode, setMode] = useState('profit');
  const config = TREND_MODES[mode];

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <p className="text-sm font-semibold text-ink">Trend — {config.title}</p>
        <div className="flex items-center gap-1 p-1 bg-surface-container rounded-lg" role="group" aria-label="Trend view">
          {Object.entries(TREND_MODES).map(([key, option]) => (
            <button
              key={key}
              type="button"
              aria-pressed={mode === key}
              onClick={() => setMode(key)}
              className={`px-3 py-1 rounded-md text-xs font-medium transition-colors ${
                mode === key ? 'bg-surface text-ink shadow-sm' : 'text-secondary hover:text-ink'
              }`}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>
      {!data?.length ? (
        <div className="text-center text-secondary py-12 text-sm">No data for selected filters</div>
      ) : (
        <ResponsiveContainer width="100%" height={320}>
          <ComposedChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 8 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
            <XAxis dataKey="period" tick={{ fontSize: 11, fill: '#94a3b8' }} tickLine={false} />
            <YAxis
              tickFormatter={v => fmtK(v).replace('₹', '')}
              tick={{ fontSize: 11, fill: '#94a3b8' }}
              tickLine={false}
              axisLine={false}
              width={52}
            />
            <Tooltip content={<ChartTooltip />} />
            <Legend wrapperStyle={{ fontSize: 12, paddingTop: 8 }} />
            {config.bars.map(bar => (
              <Bar key={bar.dataKey} dataKey={bar.dataKey} name={bar.name} fill={bar.fill} radius={[3,3,0,0]} maxBarSize={40} />
            ))}
            <Line dataKey={config.line.dataKey} name={config.line.name} stroke="#10b981" strokeWidth={2.5} dot={{ r: 3 }} type="monotone" />
          </ComposedChart>
        </ResponsiveContainer>
      )}
    </div>
  );
}

// ── Fee breakdown: settlement components minus hidden ones, plus custom charges ───
function FeeBreakdown({ fees, adjustment, isAdmin }) {
  const hidden = new Set((adjustment?.hiddenFees || []).map(fee => fee.key));
  const items = [
    ...FEE_BREAKDOWN_ROWS
      .filter(component => !hidden.has(component.chargeKey))
      .map(component => ({ key: component.feeKey, name: component.label, value: +fees?.[component.feeKey] || 0 }))
      .filter(item => item.value > 0),
    ...(adjustment?.customByType || []).map(entry => ({
      key: `custom-${entry.customType}`,
      name: CUSTOM_CHARGE_TYPE_LABELS[entry.customType] || CUSTOM_CHARGE_TYPE_LABELS.flat,
      value: +entry.amount || 0,
      isCustom: true,
    })),
  ];
  const total = items.reduce((sum, item) => sum + item.value, 0);

  return (
    <div>
      <div className="flex items-start justify-between gap-3 mb-4">
        <p className="text-sm font-semibold text-ink">Marketplace fee breakdown</p>
        {hidden.size > 0 && (isAdmin ? (
          <Link to="/charges" className="text-2xs text-secondary transition-colors hover:text-primary">
            {hidden.size} hidden · Configure
          </Link>
        ) : (
          <span className="text-2xs text-secondary tabular-nums">{hidden.size} fee type{hidden.size > 1 ? 's' : ''} hidden</span>
        ))}
      </div>
      {items.length === 0 ? (
        <p className="py-8 text-center text-sm text-secondary">No fee data in settlement rows</p>
      ) : (
        <div className="flex flex-col sm:flex-row items-center gap-6">
          <div aria-hidden="true" className="shrink-0">
            <PieChart width={140} height={140}>
              <Pie data={items} dataKey="value" nameKey="name" cx={65} cy={65} innerRadius={38} outerRadius={62} paddingAngle={2} strokeWidth={0}>
                {items.map((item, i) => <Cell key={item.key} fill={CHART_PALETTE[i % CHART_PALETTE.length]} />)}
              </Pie>
              <Tooltip formatter={(v) => `₹${fmt(v, 0)}`} />
            </PieChart>
          </div>
          <ul className="w-full flex-1 space-y-1.5">
            {items.map((item, i) => (
              <li key={item.key} className="flex items-center gap-2 text-2xs">
                <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: CHART_PALETTE[i % CHART_PALETTE.length] }} aria-hidden="true" />
                <span className="truncate text-secondary">{item.name}</span>
                {item.isCustom && <span className="shrink-0 rounded bg-emerald-100 px-1 font-medium text-emerald-700">Custom</span>}
                <span className="ml-auto font-medium text-ink tabular-nums">₹{fmt(item.value, 0)}</span>
                <span className="w-24 shrink-0 text-right text-secondary tabular-nums">
                  {total > 0 ? ((item.value / total) * 100).toFixed(1) : '0.0'}% of deductions
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

// ── Table helpers ────────────────────────────────────────────────────────────────
function Th({ children, right = false, onClick = null, sorted = false, sortDir = 'desc', title }) {
  const label = (
    <>
      <span>{children}</span>
      {sorted && <span aria-hidden="true" className="text-primary">{sortDir === 'asc' ? '↑' : '↓'}</span>}
    </>
  );
  const inner = `inline-flex items-center gap-1 ${right ? 'justify-end' : ''}`;
  return (
    <th
      title={title}
      aria-sort={sorted ? (sortDir === 'asc' ? 'ascending' : 'descending') : undefined}
      className={`px-3 py-2.5 text-2xs font-medium text-secondary whitespace-nowrap ${
        right ? 'text-right' : 'text-left'
      }`}
    >
      {onClick ? (
        // A button makes the sort reachable and operable from the keyboard.
        <button type="button" onClick={onClick} className={`${inner} select-none hover:text-ink transition-colors`}>
          {label}
        </button>
      ) : (
        <div className={inner}>{label}</div>
      )}
    </th>
  );
}
function Td({ children, right = false, bold = false, color = '', colSpan = 1 }) {
  return <td colSpan={colSpan} className={`px-3 py-2 text-xs whitespace-nowrap tabular-nums ${right ? 'text-right' : ''} ${bold ? 'font-medium' : ''} ${color || 'text-ink'}`}>{children}</td>;
}
// GpCell / MarginCell use 700 shades: the 600s fall below 4.5:1 on white at text-xs.
function GpCell({ value }) {
  if (value == null) return <Td right>—</Td>;
  const n = +value;
  return <Td right bold color={n >= 0 ? 'text-emerald-700' : 'text-rose-700'}>{n < 0 ? '−' : ''}₹{fmt(Math.abs(n), 0)}</Td>;
}
function MarginCell({ value }) {
  if (value == null) return <Td right>—</Td>;
  const n = +value;
  const color = n >= 20 ? 'text-emerald-700' : n >= 0 ? 'text-amber-700' : 'text-rose-700';
  return <Td right bold color={color}>{n.toFixed(1)}%</Td>;
}

const CATEGORY_TONES = [
  'bg-primary-container text-primary border-primary/20',
  'bg-sky-50 text-sky-700 border-sky-200',
  'bg-teal-50 text-teal-700 border-teal-200',
  'bg-violet-50 text-violet-700 border-violet-200',
  'bg-fuchsia-50 text-fuchsia-700 border-fuchsia-200',
  'bg-cyan-50 text-cyan-700 border-cyan-200',
];

function categoryTone(category) {
  const text = String(category || 'Uncategorized');
  const hash = [...text].reduce((sum, char) => sum + char.charCodeAt(0), 0);
  return CATEGORY_TONES[hash % CATEGORY_TONES.length];
}

// ── Modal: Edit COGS & Weight Slab for a VB EXPORT SKU ────────────────────────
function VbSkuEditModal({ skuItem, onClose, onSaved }) {
  const [form, setForm] = useState({
    cogs: skuItem?.cogs || '',
    weight_slab: skuItem?.weightSlab != null ? skuItem.weightSlab : '',
    category: skuItem?.category || '',
    product_name: skuItem?.productName || '',
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const fieldId = useId();

  const handleSubmit = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await updateVbExportSku(skuItem.vbExportSku, form);
      onSaved();
      onClose();
    } catch (err) {
      setError(err?.response?.data?.error || err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center modal-backdrop p-4">
      <div className="bg-surface border border-border rounded-2xl shadow-2xl w-full max-w-lg p-6 space-y-4">
        <div className="flex items-center justify-between border-b border-border pb-3">
          <div>
            <h3 className="text-base font-semibold text-ink">Configure VB EXPORT SKU</h3>
            <p className="font-mono text-xs text-primary font-medium mt-0.5">{skuItem.vbExportSku}</p>
          </div>
          <button onClick={onClose} className="text-secondary hover:text-ink text-xl leading-none">&times;</button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label htmlFor={`${fieldId}-cogs`} className="block text-xs font-medium text-secondary mb-1">COGS (₹ / unit)</label>
              <input
                id={`${fieldId}-cogs`}
                type="number"
                step="0.01"
                min="0"
                value={form.cogs}
                onChange={e => setForm(f => ({ ...f, cogs: e.target.value }))}
                placeholder="0.00"
                className="w-full text-xs border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary bg-surface font-medium text-ink tabular-nums"
              />
            </div>
            <div>
              <label htmlFor={`${fieldId}-weight`} className="block text-xs font-medium text-secondary mb-1">Weight slab</label>
              <select
                id={`${fieldId}-weight`}
                value={form.weight_slab}
                onChange={e => setForm(f => ({ ...f, weight_slab: e.target.value }))}
                className="w-full text-xs border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary bg-surface"
              >
                <option value="">— select weight slab —</option>
                {WEIGHT_SLABS.map(s => (
                  <option key={s.value} value={s.value}>{s.label}</option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label htmlFor={`${fieldId}-category`} className="block text-xs font-medium text-secondary mb-1">Product category</label>
            <input
              id={`${fieldId}-category`}
              type="text"
              value={form.category}
              onChange={e => setForm(f => ({ ...f, category: e.target.value }))}
              placeholder="e.g. Ethnic Jacket, Kurtis"
              className="w-full text-xs border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary bg-surface"
            />
          </div>

          <div>
            <label htmlFor={`${fieldId}-name`} className="block text-xs font-medium text-secondary mb-1">Product name / title</label>
            <input
              id={`${fieldId}-name`}
              type="text"
              value={form.product_name}
              onChange={e => setForm(f => ({ ...f, product_name: e.target.value }))}
              placeholder="e.g. Silk Blend Printed Jacket"
              className="w-full text-xs border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary bg-surface"
            />
          </div>

          {error && <p className="text-xs text-rose-600 bg-rose-50 p-2 rounded-lg">✗ {error}</p>}

          <p className="text-2xs text-secondary tabular-nums">
            Updating COGS and weight slab cascades to all {skuItem.listingCount || 1} marketplace listing SKUs mapped to this VB EXPORT SKU.
          </p>

          <div className="flex justify-end gap-2 pt-2 border-t border-border">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-xs font-medium text-secondary hover:text-ink border border-border rounded-lg"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-2 text-xs font-medium text-white bg-primary hover:bg-primary-hover rounded-lg shadow-sm disabled:opacity-50"
            >
              {saving ? 'Saving…' : 'Save changes'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ── Modal: Merge Marketplace Listing SKU into VB EXPORT SKU ──────────────────
function MergeSkuModal({ listingItem, onClose, onMerged }) {
  const suggested = useMemo(() => suggestVbSku(listingItem?.sku), [listingItem]);
  const [form, setForm] = useState({
    listing_sku: listingItem?.sku || '',
    master_sku: suggested || listingItem?.sku || '',
    category: listingItem?.category || '',
    marketplace: listingItem?.marketplace || 'all',
    cogs: '',
    weight_slab: '',
    product_name: '',
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const fieldId = useId();

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!form.master_sku.trim()) {
      setError('Master / VB EXPORT SKU is required');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await mergeSingleSku(form);
      onMerged();
      onClose();
    } catch (err) {
      setError(err?.response?.data?.error || err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center modal-backdrop p-4">
      <div className="bg-surface border border-border rounded-2xl shadow-2xl w-full max-w-lg p-6 space-y-4">
        <div className="flex items-center justify-between border-b border-border pb-3">
          <div>
            <h3 className="text-base font-semibold text-ink">Merge marketplace listing SKU</h3>
            <p className="text-xs text-secondary mt-0.5">Map to master VB EXPORT SKU to unify COGS and order reporting</p>
          </div>
          <button onClick={onClose} className="text-secondary hover:text-ink text-xl leading-none">&times;</button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="bg-surface-container-low p-3 rounded-xl space-y-1">
            <div className="flex items-center justify-between">
              <span className="text-2xs text-secondary">Marketplace listing SKU:</span>
              <span className="font-mono text-xs font-medium text-ink">{listingItem?.sku}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-2xs text-secondary">Marketplace & orders:</span>
              <span className="text-xs text-secondary tabular-nums">
                <span className={`px-2 py-0.5 rounded text-2xs font-medium capitalize mr-2 ${mpCls(listingItem?.marketplace)}`}>
                  {listingItem?.marketplace}
                </span>
                {listingItem?.order_count || listingItem?.orders} orders ({fmtK(listingItem?.total_revenue || listingItem?.revenue)})
              </span>
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label htmlFor={`${fieldId}-master-sku`} className="text-xs font-medium text-secondary">VB EXPORT SKU (master SKU) *</label>
              {suggested && suggested !== form.master_sku && (
                <button
                  type="button"
                  onClick={() => setForm(f => ({ ...f, master_sku: suggested }))}
                  className="text-2xs text-primary hover:underline font-medium"
                >
                  Use suggestion: {suggested}
                </button>
              )}
            </div>
            <input
              id={`${fieldId}-master-sku`}
              type="text"
              required
              value={form.master_sku}
              onChange={e => setForm(f => ({ ...f, master_sku: e.target.value }))}
              placeholder="e.g. EJ1201-16001"
              className="w-full text-xs border border-border rounded-lg px-3 py-2 font-mono focus:outline-none focus:ring-2 focus:ring-primary bg-surface font-medium text-ink"
            />
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label htmlFor={`${fieldId}-category`} className="block text-xs font-medium text-secondary mb-1">Category</label>
              <input
                id={`${fieldId}-category`}
                type="text"
                value={form.category}
                onChange={e => setForm(f => ({ ...f, category: e.target.value }))}
                placeholder="Product category"
                className="w-full text-xs border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary bg-surface"
              />
            </div>
            <div>
              <label htmlFor={`${fieldId}-weight`} className="block text-xs font-medium text-secondary mb-1">Weight slab</label>
              <select
                id={`${fieldId}-weight`}
                value={form.weight_slab}
                onChange={e => setForm(f => ({ ...f, weight_slab: e.target.value }))}
                className="w-full text-xs border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary bg-surface"
              >
                <option value="">— select —</option>
                {WEIGHT_SLABS.map(s => (
                  <option key={s.value} value={s.value}>{s.label}</option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label htmlFor={`${fieldId}-cogs`} className="block text-xs font-medium text-secondary mb-1">COGS (₹ / unit)</label>
              <input
                id={`${fieldId}-cogs`}
                type="number"
                step="0.01"
                min="0"
                value={form.cogs}
                onChange={e => setForm(f => ({ ...f, cogs: e.target.value }))}
                placeholder="Optional"
                className="w-full text-xs border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary bg-surface"
              />
            </div>
            <div>
              <label htmlFor={`${fieldId}-name`} className="block text-xs font-medium text-secondary mb-1">Product name</label>
              <input
                id={`${fieldId}-name`}
                type="text"
                value={form.product_name}
                onChange={e => setForm(f => ({ ...f, product_name: e.target.value }))}
                placeholder="Optional description"
                className="w-full text-xs border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary bg-surface"
              />
            </div>
          </div>

          {error && <p className="text-xs text-rose-600 bg-rose-50 p-2 rounded-lg">✗ {error}</p>}

          <div className="flex justify-end gap-2 pt-2 border-t border-border">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-xs font-medium text-secondary hover:text-ink border border-border rounded-lg"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-2 text-xs font-medium text-white bg-primary hover:bg-primary-hover rounded-lg shadow-sm disabled:opacity-50"
            >
              {saving ? 'Merging…' : 'Merge & backfill orders'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ── TABLE: By VB EXPORT SKU (Consolidated Master Product View) ─────────────────
const VB_SKU_TEXT_SORT = new Set(['vbExportSku', 'category']);

function VbSkuTable({ data = [], onEditSku }) {
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [expandedSku, setExpandedSku] = useState(null);
  const [sortBy, setSortBy] = useState('revenue');
  const [sortDir, setSortDir] = useState('desc');

  const categories = useMemo(() => {
    const cats = new Set();
    data.forEach(r => { if (r.category) cats.add(r.category); });
    return Array.from(cats).sort();
  }, [data]);

  const filtered = useMemo(() => {
    return data.filter(r => {
      if (categoryFilter !== 'all' && r.category !== categoryFilter) return false;
      if (search) {
        const q = search.toLowerCase();
        const matchSku = (r.vbExportSku || '').toLowerCase().includes(q);
        const matchCat = (r.category || '').toLowerCase().includes(q);
        const matchProd = (r.productName || '').toLowerCase().includes(q);
        const matchListing = (r.listingSkus || []).some(ls => String(ls).toLowerCase().includes(q));
        if (!matchSku && !matchCat && !matchProd && !matchListing) return false;
      }
      return true;
    }).sort((a, b) => {
      // Only the name columns sort as text: pg NUMERIC such as weightSlab ("10.00") arrives as a string.
      const diff = VB_SKU_TEXT_SORT.has(sortBy)
        ? String(a[sortBy] ?? '').localeCompare(String(b[sortBy] ?? ''))
        : toNum(a[sortBy]) - toNum(b[sortBy]);
      return sortDir === 'asc' ? diff : -diff;
    });
  }, [data, categoryFilter, search, sortBy, sortDir]);

  const tot = useMemo(() => {
    return filtered.reduce((acc, r) => ({
      units: acc.units + (+r.units || 0),
      orders: acc.orders + (+r.orders || 0),
      revenue: acc.revenue + (+r.revenue || 0),
      bankReceived: acc.bankReceived + (+r.bankReceived || 0),
      fkTotalFees: acc.fkTotalFees + (+r.fkTotalFees || 0),
      refunds: acc.refunds + (+r.refunds || 0),
      netBank: acc.netBank + (+r.netBank || 0),
      cogs: acc.cogs + (+r.cogs || 0),
      grossProfit: acc.grossProfit + (+r.grossProfit || 0),
      returns: acc.returns + (+r.returns || 0),
    }), { units: 0, orders: 0, revenue: 0, bankReceived: 0, fkTotalFees: 0, refunds: 0, netBank: 0, cogs: 0, grossProfit: 0, returns: 0 });
  }, [filtered]);

  const totMargin = tot.revenue > 0 ? ((tot.grossProfit / tot.revenue) * 100) : 0;
  const totReturnRate = tot.orders > 0 ? ((tot.returns / tot.orders) * 100) : 0;

  const handleSort = (field) => {
    if (sortBy === field) setSortDir(d => d === 'asc' ? 'desc' : 'asc');
    else { setSortBy(field); setSortDir('desc'); }
  };

  if (!data?.length) {
    return <div className="text-center text-secondary py-12 text-sm">No VB EXPORT SKU data found for the selected period.</div>;
  }

  return (
    <div className="space-y-4">
      {/* Controls Bar */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
        <div className="flex items-center gap-3 flex-1 max-w-xl">
          <input
            type="text"
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Search VB EXPORT SKU, category, listing SKU…"
            className="w-full text-xs border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary bg-surface font-mono"
          />
          {categories.length > 1 && (
            <select
              value={categoryFilter}
              onChange={e => setCategoryFilter(e.target.value)}
              className="text-xs border border-border rounded-lg px-3 py-2 bg-surface text-secondary focus:outline-none focus:ring-2 focus:ring-primary"
            >
              <option value="all">All categories ({categories.length})</option>
              {categories.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          )}
        </div>
        <div className="flex items-center gap-2 text-xs text-secondary self-end tabular-nums">
          <span className="font-medium text-ink">{filtered.length.toLocaleString()}</span> VB SKUs
          {search && <span>(filtered from {data.length.toLocaleString()})</span>}
        </div>
      </div>

      {/* Main Table */}
      <div className="overflow-x-auto rounded-xl border border-border shadow-sm">
        <table className="w-full text-left border-collapse">
          <thead className="bg-surface-container-low border-b border-border">
            <tr>
              <Th onClick={() => handleSort('vbExportSku')} sorted={sortBy==='vbExportSku'} sortDir={sortDir}>VB EXPORT SKU</Th>
              <Th onClick={() => handleSort('category')} sorted={sortBy==='category'} sortDir={sortDir}>Category</Th>
              <Th onClick={() => handleSort('weightSlab')} sorted={sortBy==='weightSlab'} sortDir={sortDir}>Weight slab</Th>
              <Th onClick={() => handleSort('listingCount')} sorted={sortBy==='listingCount'} sortDir={sortDir} right>Listings</Th>
              <Th onClick={() => handleSort('units')} sorted={sortBy==='units'} sortDir={sortDir} right>Units</Th>
              <Th onClick={() => handleSort('revenue')} sorted={sortBy==='revenue'} sortDir={sortDir} right>Revenue</Th>
              <Th onClick={() => handleSort('bankReceived')} sorted={sortBy==='bankReceived'} sortDir={sortDir} right>Bank recv.</Th>
              <Th onClick={() => handleSort('fkTotalFees')} sorted={sortBy==='fkTotalFees'} sortDir={sortDir} right>Fees</Th>
              <Th onClick={() => handleSort('refunds')} sorted={sortBy==='refunds'} sortDir={sortDir} right title={NET_BANK_NOTE}>Refunds</Th>
              <Th onClick={() => handleSort('netBank')} sorted={sortBy==='netBank'} sortDir={sortDir} right title={NET_BANK_NOTE}>Net bank</Th>
              <Th onClick={() => handleSort('cogsPerUnit')} sorted={sortBy==='cogsPerUnit'} sortDir={sortDir} right>COGS / unit</Th>
              <Th onClick={() => handleSort('grossProfit')} sorted={sortBy==='grossProfit'} sortDir={sortDir} right>Gross profit</Th>
              <Th onClick={() => handleSort('returnRate')} sorted={sortBy==='returnRate'} sortDir={sortDir} right>Ret. %</Th>
              <Th onClick={() => handleSort('marginPct')} sorted={sortBy==='marginPct'} sortDir={sortDir} right>Margin %</Th>
              {onEditSku && <th className="px-3 py-2.5 text-2xs text-right text-secondary font-medium">Config</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {filtered.map(r => {
              const isExpanded = expandedSku === r.vbExportSku;
              return (
                <tr key={r.vbExportSku} className="hover:bg-surface-container-low transition-colors group">
                  <Td bold>
                    <div className="flex flex-col">
                      <span className="font-mono text-xs text-primary font-medium">{r.vbExportSku}</span>
                      {r.productName && <span className="text-2xs text-secondary truncate max-w-[180px]">{r.productName}</span>}
                    </div>
                  </Td>
                  <Td>
                    <span className="px-2 py-0.5 rounded text-2xs font-medium bg-surface-container text-secondary">
                      {r.category || 'Uncategorized'}
                    </span>
                  </Td>
                  <Td>
                    <span className="text-2xs text-secondary">
                      {fmtWeightSlab(r.weightSlab)}
                    </span>
                  </Td>
                  <Td right>
                    <button
                      onClick={() => setExpandedSku(isExpanded ? null : r.vbExportSku)}
                      className="px-2 py-0.5 rounded text-2xs font-medium bg-primary-container text-primary hover:bg-primary hover:text-white transition-colors"
                      title="Click to view merged marketplace listing SKUs"
                    >
                      {r.listingCount || 1} listings {isExpanded ? '▲' : '▼'}
                    </button>
                  </Td>
                  <Td right>{fmt(r.units)}</Td>
                  <Td right bold>₹{fmt(r.revenue, 0)}</Td>
                  <Td right>₹{fmt(r.bankReceived, 0)}</Td>
                  <Td right color="text-amber-700">₹{fmt(r.fkTotalFees, 0)}</Td>
                  <Td right color="text-secondary">₹{fmt(r.refunds, 0)}</Td>
                  <Td right bold>₹{fmt(r.netBank, 0)}</Td>
                  <Td right>
                    <div className="flex flex-col items-end">
                      <span className={r.hasCogs ? 'font-medium text-orange-700' : 'text-amber-700 font-medium'}>
                        {r.hasCogs ? `₹${fmt(r.cogsPerUnit, 0)}` : (onEditSku ? '⚠️ Set COGS' : '⚠️ COGS not set')}
                      </span>
                      {r.hasCogs && <span className="text-2xs text-secondary">tot: ₹{fmt(r.cogs, 0)}</span>}
                    </div>
                  </Td>
                  <GpCell value={r.grossProfit} />
                  <ReturnRateCell value={r.returnRate} />
                  <MarginCell value={r.marginPct} />
                  {onEditSku && (
                    <Td right>
                      <button
                        onClick={() => onEditSku(r)}
                        className="text-xs px-2.5 py-1 text-primary hover:text-white border border-primary/40 hover:bg-primary rounded-lg transition-colors font-medium"
                        title="Edit COGS and weight slab for this master SKU"
                      >
                        Edit ⚙
                      </button>
                    </Td>
                  )}
                </tr>
              );
            })}
          </tbody>
          <tfoot className="bg-surface-container font-medium border-t-2 border-border">
            <tr>
              <Td bold>Total ({filtered.length})</Td>
              <Td>—</Td>
              <Td>—</Td>
              <Td right>—</Td>
              <Td right bold>{fmt(tot.units)}</Td>
              <Td right bold>₹{fmt(tot.revenue, 0)}</Td>
              <Td right bold>₹{fmt(tot.bankReceived, 0)}</Td>
              <Td right bold color="text-amber-700">₹{fmt(tot.fkTotalFees, 0)}</Td>
              <Td right bold color="text-secondary">₹{fmt(tot.refunds, 0)}</Td>
              <Td right bold>₹{fmt(tot.netBank, 0)}</Td>
              <Td right bold color="text-orange-700">₹{fmt(tot.cogs, 0)}</Td>
              <GpCell value={tot.grossProfit} />
              {tot.orders > 0 ? <ReturnRateCell value={totReturnRate} /> : <Td right bold>—</Td>}
              <MarginCell value={totMargin} />
              {onEditSku && <Td right>—</Td>}
            </tr>
          </tfoot>
        </table>
      </div>

      {/* Expand Drawer / Modal for Listings under selected VB SKU */}
      {expandedSku && (
        <div className="bg-primary-container/20 border border-primary/30 rounded-2xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-primary">Marketplace listings merged into master:</span>
              <span className="font-mono text-xs font-medium text-ink bg-surface px-2 py-0.5 rounded border border-border">{expandedSku}</span>
            </div>
            <button onClick={() => setExpandedSku(null)} className="text-secondary hover:text-ink text-xs font-medium">✕ Close</button>
          </div>
          <div className="flex flex-wrap gap-2">
            {(data.find(d => d.vbExportSku === expandedSku)?.listingSkus || []).map(ls => (
              <span key={ls} className="font-mono text-xs bg-surface border border-border px-2.5 py-1 rounded-lg text-ink shadow-xs">
                {ls}
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ── SECTION: Unmerged Listings (Trigger & System Alert) ──────────────────────
function UnmergedListingsSection({ onMerged, canEdit }) {
  const [unmerged, setUnmerged] = useState([]);
  const [loading, setLoading]   = useState(true);
  const [search, setSearch]     = useState('');
  const portal = useSearchParams()[0].get('portal');
  const [mpFilter, setMpFilter] = useState(portal || 'all');
  const latestLoad = useRef(0);
  const [mergeTarget, setMergeTarget] = useState(null);

  const loadUnmerged = useCallback(async () => {
    const load = ++latestLoad.current;
    setLoading(true);
    try {
      // Filtered on the server too: the list is capped at 200 across all portals.
      const res = await fetchUnmergedSkus(mpFilter === 'all' ? undefined : { marketplace: mpFilter });
      if (load === latestLoad.current) setUnmerged(res?.unmerged || []);
    } catch (e) {
      console.warn('[loadUnmerged]', e);
    } finally {
      if (load === latestLoad.current) setLoading(false);
    }
  }, [mpFilter]);

  useEffect(() => { loadUnmerged(); }, [loadUnmerged]);

  const filtered = useMemo(() => {
    return unmerged.filter(r => {
      if (mpFilter !== 'all' && (r.marketplace || '').toLowerCase() !== mpFilter.toLowerCase()) return false;
      if (search) {
        const q = search.toLowerCase();
        if (!r.sku?.toLowerCase().includes(q) && !r.category?.toLowerCase().includes(q)) return false;
      }
      return true;
    });
  }, [unmerged, mpFilter, search]);

  const handleMergedSuccess = () => {
    loadUnmerged();
    if (onMerged) onMerged();
  };

  return (
    <div className="space-y-4">
      {/* Header Explainer */}
      <div className="bg-gradient-to-r from-amber-50 to-orange-50 border border-amber-200 rounded-2xl p-5 space-y-2">
        <div className="flex items-center gap-2">
          <Zap className="w-5 h-5 text-amber-600" aria-hidden="true" />
          <h3 className="text-sm font-semibold text-amber-950">Marketplace listing SKU merge system</h3>
        </div>
        <p className="text-xs text-amber-800 leading-relaxed">
          When orders arrive from Flipkart, Amazon, Myntra, or Meesho, they use marketplace-specific listing SKUs.
          To track true profitability, COGS, and weight slabs, each marketplace listing must be merged into your master <strong className="font-medium">VB EXPORT SKU</strong>.
          Listings appearing below are in order history but not yet linked to a VB EXPORT SKU.
        </p>
      </div>

      {/* Filter Controls */}
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 flex-1 max-w-md">
          <input
            type="text"
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Search unmerged listing SKU…"
            className="w-full text-xs border border-border rounded-lg px-3 py-2 bg-surface font-mono"
          />
          <select
            value={mpFilter}
            onChange={e => setMpFilter(e.target.value)}
            className="text-xs border border-border rounded-lg px-3 py-2 bg-surface text-secondary"
          >
            <option value="all">All portals</option>
            <option value="flipkart">Flipkart</option>
            <option value="amazon">Amazon</option>
            <option value="myntra">Myntra</option>
            <option value="meesho">Meesho</option>
          </select>
        </div>
        <div className="text-xs text-secondary font-medium tabular-nums">
          {filtered.length} unmerged listings found
        </div>
      </div>

      {/* Table */}
      {loading ? (
        <div className="py-12 text-center text-secondary text-xs">Scanning orders for unmerged listing SKUs…</div>
      ) : filtered.length === 0 ? (
        <div className="py-14 text-center bg-emerald-50 border border-emerald-200 rounded-2xl space-y-2">
          <div className="w-10 h-10 rounded-full bg-emerald-200 text-emerald-800 flex items-center justify-center mx-auto text-xl font-medium">✓</div>
          <h4 className="text-sm font-medium text-emerald-900">All marketplace listings are merged!</h4>
          <p className="text-xs text-emerald-700">100% of order listing SKUs are successfully mapped to VB EXPORT SKUs.</p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-border">
          <table className="w-full text-left border-collapse text-xs tabular-nums">
            <thead className="bg-surface-container-low border-b border-border text-secondary">
              <tr>
                <Th>Marketplace listing SKU</Th>
                <Th>Portal</Th>
                <Th>Order category</Th>
                <Th right>Orders</Th>
                <Th right>Revenue</Th>
                <Th>Suggested VB SKU</Th>
                <Th>First / last order</Th>
                {canEdit && <th className="px-4 py-2.5 text-right font-medium">Action</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {filtered.map(r => {
                const suggested = suggestVbSku(r.sku);
                return (
                  <tr key={`${r.marketplace}-${r.sku}`} className="hover:bg-surface-container-low transition-colors">
                    <Td bold>
                      <span className="font-mono text-xs text-ink">{r.sku}</span>
                    </Td>
                    <Td>
                      <span className={`px-2 py-0.5 rounded text-2xs font-medium capitalize ${mpCls(r.marketplace)}`}>
                        {r.marketplace}
                      </span>
                    </Td>
                    <Td>{r.category || '—'}</Td>
                    <Td right bold>{fmt(r.order_count)}</Td>
                    <Td right className="text-emerald-700 font-semibold">₹{fmt(r.total_revenue, 0)}</Td>
                    <Td>
                      <span className="font-mono text-2xs text-primary font-medium">
                        {suggested}
                      </span>
                    </Td>
                    <Td>
                      <span className="text-2xs text-secondary">
                        {r.first_seen?.slice(0, 10)} → {r.last_seen?.slice(0, 10)}
                      </span>
                    </Td>
                    {canEdit && (
                      <Td right>
                        <button
                          onClick={() => setMergeTarget(r)}
                          className="px-3 py-1 text-xs font-medium text-white bg-primary hover:bg-primary-hover rounded-lg shadow-xs transition-colors"
                        >
                          Merge now
                        </button>
                      </Td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Merge Modal */}
      {mergeTarget && (
        <MergeSkuModal
          listingItem={mergeTarget}
          onClose={() => setMergeTarget(null)}
          onMerged={handleMergedSuccess}
        />
      )}
    </div>
  );
}

// ── SKU Master & COGS — config panel (admin/owner use) ────────────────────────
function SkuMasterSection({ onUpdated, initialSubTab = 'vb_catalog', unmergedCount = 0, canEdit = false, canDelete = false }) {
  const fileRef = useRef();
  const [activeSubTab, setActiveSubTab] = useState(initialSubTab); // 'vb_catalog' | 'listings' | 'unmerged'
  const [skuData, setSkuData]   = useState(null);
  const [vbData, setVbData]     = useState(null);
  const [loadingRows, setLoadingRows] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadResult, setUploadResult] = useState(null);
  const [uploadError, setUploadError]   = useState(null);
  const [page, setPage]   = useState(1);
  const [search, setSearch] = useState('');
  const [dragging, setDragging] = useState(false);
  const [adding, setAdding]     = useState(false);
  const [addForm, setAddForm]   = useState({ master_sku: '', marketplace: 'all', listing_sku: '', cogs: '', launch_date: '', product_name: '', weight_slab: '', category: '' });
  const [addErr, setAddErr]     = useState(null);
  const [editingVbSku, setEditingVbSku] = useState(null);

  useEffect(() => {
    if (initialSubTab) setActiveSubTab(initialSubTab);
  }, [initialSubTab]);

  const loadRows = useCallback(async () => {
    if (activeSubTab === 'unmerged') return;
    setLoadingRows(true);
    try {
      if (activeSubTab === 'vb_catalog') {
        const res = await fetchVbExportSkus({ search: search || undefined, page });
        setVbData(res);
      } else if (activeSubTab === 'listings') {
        const res = await fetchSkuMaster(undefined, search || undefined, page);
        setSkuData(res);
      }
    } catch { /* ignore */ }
    setLoadingRows(false);
  }, [activeSubTab, search, page]);

  useEffect(() => {
    loadRows();
  }, [loadRows]);

  const handleFile = async (f) => {
    if (!f) return;
    setUploading(true); setUploadError(null); setUploadResult(null);
    try {
      const fd = new FormData(); fd.append('file', f);
      const r = await uploadSkuMasterFile(fd);
      setUploadResult(r);
      loadRows();
      if (onUpdated) onUpdated();
    } catch (e) { setUploadError(e?.response?.data?.error || e.message); }
    setUploading(false);
  };

  const handleAdd = async () => {
    if (!addForm.listing_sku.trim()) { setAddErr('Listing SKU required'); return; }
    setAddErr(null);
    try {
      await addSkuMasterRow(addForm);
      setAdding(false);
      setAddForm({ master_sku: '', marketplace: 'all', listing_sku: '', cogs: '', launch_date: '', product_name: '', weight_slab: '', category: '' });
      loadRows();
      if (onUpdated) onUpdated();
    } catch (e) { setAddErr(e?.response?.data?.error || e.message); }
  };

  const handleDelete = async (id) => {
    if (!window.confirm('Remove this SKU mapping?')) return;
    try {
      await deleteSkuMasterRow(id);
      loadRows();
      if (onUpdated) onUpdated();
    } catch (e) { alert(e?.response?.data?.error || e.message); }
  };

  const downloadTemplate = async () => {
    try {
      const blob = await downloadVbExportPrefilledTemplate();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'VB_Export_Product_Catalog_Prefilled.xlsx';
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);
    } catch (e) {
      console.error('Failed to download prefilled template:', e);
      alert('Failed to download template. Please try again.');
    }
  };

  const rows = activeSubTab === 'vb_catalog' ? (vbData?.data || []) : (skuData?.data || []);
  const total = activeSubTab === 'vb_catalog' ? (vbData?.total || 0) : (skuData?.total || 0);
  const totalPages = Math.ceil(total / 100);

  return (
    <div className="space-y-4">
      {/* Sub-header & Tabs */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
        <div className="flex items-center gap-2 p-1 bg-surface-container rounded-xl">
          <button
            onClick={() => { setActiveSubTab('vb_catalog'); setPage(1); }}
            className={`px-4 py-1.5 rounded-lg text-xs font-medium transition ${
              activeSubTab === 'vb_catalog' ? 'bg-surface text-ink shadow-sm' : 'text-secondary hover:text-ink'
            }`}
          >
            VB EXPORT SKUs (master catalog)
          </button>
          <button
            onClick={() => { setActiveSubTab('listings'); setPage(1); }}
            className={`px-4 py-1.5 rounded-lg text-xs font-medium transition ${
              activeSubTab === 'listings' ? 'bg-surface text-ink shadow-sm' : 'text-secondary hover:text-ink'
            }`}
          >
            Marketplace SKU mappings
          </button>
          <button
            onClick={() => { setActiveSubTab('unmerged'); setPage(1); }}
            className={`px-4 py-1.5 rounded-lg text-xs font-medium transition flex items-center gap-1.5 ${
              activeSubTab === 'unmerged' ? 'bg-surface text-ink shadow-sm' : 'text-secondary hover:text-ink'
            }`}
          >
            <span>Unmerged listings (trigger)</span>
            {unmergedCount > 0 && (
              <span className="px-1.5 py-0.5 rounded-full text-2xs font-medium tabular-nums bg-amber-700 text-white">
                {unmergedCount}
              </span>
            )}
          </button>
        </div>

        <div className="flex items-center gap-2">
          <button onClick={downloadTemplate}
            className="flex items-center gap-1.5 text-xs font-medium text-secondary hover:text-ink border border-border rounded-lg px-3 py-1.5 bg-surface hover:border-border transition-colors">
            <svg aria-hidden="true" className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" /></svg>
            Excel template
          </button>
        </div>
      </div>

      {/* Upload zone (only shown on catalog & listing tabs) */}
      {canEdit && activeSubTab !== 'unmerged' && (
        <>
          <div
            className={`border-2 border-dashed rounded-xl flex flex-col items-center justify-center gap-2 py-5 cursor-pointer transition-colors ${
              dragging ? 'border-primary bg-primary-container' : 'border-border hover:border-primary hover:bg-primary-container/20'
            }`}
            onDragOver={e => { e.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={e => { e.preventDefault(); setDragging(false); handleFile(e.dataTransfer.files[0]); }}
            onClick={() => fileRef.current?.click()}
          >
            <input ref={fileRef} type="file" accept=".xlsx,.xls,.csv" className="hidden"
              onChange={e => handleFile(e.target.files[0])} />
            {uploading ? (
              <><svg aria-hidden="true" className="w-6 h-6 text-primary animate-spin" viewBox="0 0 24 24" fill="none"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"/><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4l3-3-3-3v4a8 8 0 00-8 8h4z"/></svg>
              <p className="text-sm font-medium text-primary">Syncing VB Export catalog into database…</p></>
            ) : (
              <><svg aria-hidden="true" className="w-6 h-6 text-outline" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}><path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5m-13.5-9L12 3m0 0l4.5 4.5M12 3v13.5" /></svg>
              <div className="text-center">
                <p className="text-xs text-secondary font-medium">Drop <strong className="font-medium">VB EXPORT Product Category.xlsx</strong> or SKU master file here, or click to browse</p>
                <p className="text-2xs text-secondary mt-0.5">Auto-detects VB Export catalog columns, updates master catalog, and backfills order history.</p>
              </div></>
            )}
          </div>

          {uploadResult && (
            <div className="flex items-center gap-4 px-4 py-3 bg-emerald-50 border border-emerald-200 rounded-xl text-xs tabular-nums">
              <span className="text-emerald-600 text-lg">✓</span>
              <span><strong className="font-medium text-emerald-700">{uploadResult.uniqueVbSkus || uploadResult.inserted}</strong> VB SKUs</span>
              <span><strong className="font-medium text-primary">{uploadResult.uniqueListings || uploadResult.updated}</strong> listings synced</span>
              {uploadResult.ordersBackfilled > 0 && <span><strong className="font-medium text-primary">{uploadResult.ordersBackfilled.toLocaleString()}</strong> orders backfilled</span>}
            </div>
          )}
          {uploadError && <p className="text-xs text-rose-600 font-medium">✗ {uploadError}</p>}
        </>
      )}

      {/* ── Sub-tab 1: VB EXPORT SKUs Catalog ── */}
      {activeSubTab === 'vb_catalog' && (
        <div className="rounded-xl border border-border overflow-hidden">
          <div className="flex items-center justify-between px-4 py-3 bg-surface-container-low border-b border-border">
            <div className="flex items-center gap-3">
              <span className="text-xs font-medium text-ink tabular-nums">{total.toLocaleString()} master VB SKUs</span>
              <input
                type="text"
                value={search}
                onChange={e => { setSearch(e.target.value); setPage(1); }}
                placeholder="Search VB EXPORT SKU…"
                className="text-xs border border-border rounded-lg px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-primary w-48 bg-surface font-mono"
              />
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs tabular-nums">
              <thead>
                <tr className="bg-surface-container-low border-b border-border text-secondary">
                  <th className="text-left px-4 py-2.5 font-medium">VB EXPORT SKU</th>
                  <th className="text-left px-4 py-2.5 font-medium">Category</th>
                  <th className="text-left px-4 py-2.5 font-medium">Weight slab</th>
                  <th className="text-left px-4 py-2.5 font-medium">COGS (₹ / unit)</th>
                  <th className="text-left px-4 py-2.5 font-medium">Product name</th>
                  <th className="text-right px-4 py-2.5 font-medium">Mapped listings</th>
                  {canEdit && <th className="px-4 py-2.5 text-right font-medium">Action</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {loadingRows ? (
                  <tr><td colSpan={canEdit ? 7 : 6} className="px-4 py-8 text-center text-secondary">Loading…</td></tr>
                ) : rows.length === 0 ? (
                  <tr><td colSpan={canEdit ? 7 : 6} className="px-4 py-8 text-center text-secondary">No VB EXPORT SKUs found</td></tr>
                ) : rows.map(r => (
                  <tr key={r.vb_export_sku} className="hover:bg-surface-container-low transition-colors">
                    <td className="px-4 py-2.5 font-mono font-medium text-primary">{r.vb_export_sku}</td>
                    <td className="px-4 py-2.5 text-secondary">{r.category || '—'}</td>
                    <td className="px-4 py-2.5 text-2xs text-secondary">{fmtWeightSlab(r.weight_slab)}</td>
                    <td className="px-4 py-2.5 font-medium text-orange-700">
                      {+r.cogs > 0 ? `₹${(+r.cogs).toFixed(2)}` : <span className="text-amber-700 font-normal">Not set</span>}
                    </td>
                    <td className="px-4 py-2.5 text-secondary truncate max-w-[200px]">{r.product_name || '—'}</td>
                    <td className="px-4 py-2.5 text-right font-medium text-ink">{r.listings_count || 1}</td>
                    {canEdit && (
                      <td className="px-4 py-2.5 text-right">
                        <button
                          onClick={() => setEditingVbSku({
                            vbExportSku: r.vb_export_sku,
                            category: r.category,
                            weightSlab: r.weight_slab,
                            cogs: r.cogs,
                            productName: r.product_name,
                            listingCount: r.listings_count,
                          })}
                          className="px-2.5 py-1 text-xs text-primary hover:bg-primary-container rounded-lg font-medium"
                        >
                          Edit ⚙
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {totalPages > 1 && (
            <div className="flex items-center justify-between px-4 py-2.5 border-t border-border bg-surface-container-low/40">
              <span className="text-2xs text-secondary tabular-nums">{(page-1)*100+1}–{Math.min(page*100, total)} of {total.toLocaleString()}</span>
              <div className="flex gap-2">
                <button disabled={page <= 1} onClick={() => setPage(p => p-1)} className="text-xs px-2.5 py-1 border border-border rounded-lg disabled:opacity-40 hover:bg-surface-container">← Prev</button>
                <button disabled={page >= totalPages} onClick={() => setPage(p => p+1)} className="text-xs px-2.5 py-1 border border-border rounded-lg disabled:opacity-40 hover:bg-surface-container">Next</button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ── Sub-tab 2: Marketplace Listings Mappings ── */}
      {activeSubTab === 'listings' && (
        <div className="rounded-xl border border-border overflow-hidden">
          <div className="flex items-center justify-between px-4 py-3 bg-surface-container-low border-b border-border">
            <div className="flex items-center gap-3">
              <span className="text-xs font-medium text-ink tabular-nums">{total.toLocaleString()} mappings</span>
              <input
                type="text"
                value={search}
                onChange={e => { setSearch(e.target.value); setPage(1); }}
                placeholder="Search listing SKU or master SKU…"
                className="text-xs border border-border rounded-lg px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-primary w-52 bg-surface font-mono"
              />
            </div>
            {canEdit && (
              <button onClick={() => { setAdding(true); setAddErr(null); }}
                className="flex items-center gap-1.5 text-xs font-medium text-white bg-primary hover:bg-primary rounded-lg px-3 py-1.5 transition-colors">
                + Add mapping
              </button>
            )}
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs tabular-nums">
              <thead>
                <tr className="bg-surface-container-low border-b border-border text-secondary">
                  <th className="text-left px-4 py-2.5 font-medium">Listing SKU</th>
                  <th className="text-left px-4 py-2.5 font-medium">Master VB SKU</th>
                  <th className="text-left px-4 py-2.5 font-medium">Marketplace</th>
                  <th className="text-left px-4 py-2.5 font-medium">Category</th>
                  <th className="text-left px-4 py-2.5 font-medium">COGS (₹)</th>
                  <th className="text-left px-4 py-2.5 font-medium">Weight slab</th>
                  {canEdit && <th className="px-4 py-2.5 text-right font-medium">Action</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {canEdit && adding && (
                  <tr className="bg-primary-container/30">
                    <td className="px-3 py-2"><input autoFocus value={addForm.listing_sku} onChange={e => setAddForm(f => ({...f, listing_sku: e.target.value}))} placeholder="Listing SKU *" className="w-full text-xs border border-primary rounded-lg px-2 py-1 font-mono" /></td>
                    <td className="px-3 py-2"><input value={addForm.master_sku} onChange={e => setAddForm(f => ({...f, master_sku: e.target.value}))} placeholder="VB EXPORT SKU" className="w-full text-xs border border-border rounded-lg px-2 py-1 font-mono" /></td>
                    <td className="px-3 py-2">
                      <select value={addForm.marketplace} onChange={e => setAddForm(f => ({...f, marketplace: e.target.value}))} className="text-xs border border-border rounded-lg px-2 py-1 bg-surface">
                        {['all','flipkart','amazon','myntra','meesho'].map(m => <option key={m} value={m}>{m}</option>)}
                      </select>
                    </td>
                    <td className="px-3 py-2"><input value={addForm.category} onChange={e => setAddForm(f => ({...f, category: e.target.value}))} placeholder="Category" className="w-full text-xs border border-border rounded-lg px-2 py-1" /></td>
                    <td className="px-3 py-2"><input type="number" value={addForm.cogs} onChange={e => setAddForm(f => ({...f, cogs: e.target.value}))} placeholder="0" className="w-20 text-xs border border-border rounded-lg px-2 py-1 text-right" /></td>
                    <td className="px-3 py-2">
                      <select value={addForm.weight_slab} onChange={e => setAddForm(f => ({...f, weight_slab: e.target.value}))} className="text-xs border border-border rounded-lg px-2 py-1 bg-surface w-24">
                        <option value="">—</option>
                        {WEIGHT_SLABS.map(s => <option key={s.value} value={s.value}>{s.label}</option>)}
                      </select>
                    </td>
                    <td className="px-3 py-2 text-right">
                      <div className="flex gap-1.5 justify-end">
                        <button onClick={handleAdd} className="text-2xs font-medium text-white bg-primary hover:bg-primary px-2.5 py-1 rounded-lg">Save</button>
                        <button onClick={() => setAdding(false)} className="text-2xs font-medium text-secondary px-2.5 py-1 rounded-lg border border-border">Cancel</button>
                      </div>
                      {addErr && <p className="text-2xs text-rose-600 mt-0.5">{addErr}</p>}
                    </td>
                  </tr>
                )}
                {loadingRows ? (
                  <tr><td colSpan={canEdit ? 7 : 6} className="px-4 py-8 text-center text-secondary">Loading…</td></tr>
                ) : rows.length === 0 ? (
                  <tr><td colSpan={canEdit ? 7 : 6} className="px-4 py-8 text-center text-secondary">No mappings found</td></tr>
                ) : rows.map(r => (
                  <tr key={r.id} className="hover:bg-surface-container-low transition-colors">
                    <td className="px-4 py-2.5 font-mono text-ink font-medium">{r.listing_sku}</td>
                    <td className="px-4 py-2.5 font-mono text-primary font-medium">{r.master_sku}</td>
                    <td className="px-4 py-2.5"><span className={`px-2 py-0.5 rounded text-2xs font-medium capitalize ${mpCls(r.marketplace)}`}>{r.marketplace}</span></td>
                    <td className="px-4 py-2.5 text-secondary">{r.category || '—'}</td>
                    <td className="px-4 py-2.5 font-medium text-emerald-700">₹{(+r.cogs).toLocaleString('en-IN')}</td>
                    <td className="px-4 py-2.5 text-secondary text-2xs">{fmtWeightSlab(r.weight_slab)}</td>
                    {canEdit && (
                      <td className="px-4 py-2.5 text-right">
                        {canDelete && (
                          <button onClick={() => handleDelete(r.id)} className="text-outline hover:text-rose-600 p-1">
                            ✕
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {totalPages > 1 && (
            <div className="flex items-center justify-between px-4 py-2.5 border-t border-border bg-surface-container-low/40">
              <span className="text-2xs text-secondary tabular-nums">{(page-1)*100+1}–{Math.min(page*100, total)} of {total.toLocaleString()}</span>
              <div className="flex gap-2">
                <button disabled={page <= 1} onClick={() => setPage(p => p-1)} className="text-xs px-2.5 py-1 border border-border rounded-lg disabled:opacity-40 hover:bg-surface-container">← Prev</button>
                <button disabled={page >= totalPages} onClick={() => setPage(p => p+1)} className="text-xs px-2.5 py-1 border border-border rounded-lg disabled:opacity-40 hover:bg-surface-container">Next</button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ── Sub-tab 3: Unmerged Listings (Trigger) ── */}
      {activeSubTab === 'unmerged' && (
        <UnmergedListingsSection canEdit={canEdit} onMerged={() => {
          loadRows();
          if (onUpdated) onUpdated();
        }} />
      )}

      {/* Edit VB SKU Modal */}
      {editingVbSku && (
        <VbSkuEditModal
          skuItem={editingVbSku}
          onClose={() => setEditingVbSku(null)}
          onSaved={() => {
            loadRows();
            if (onUpdated) onUpdated();
          }}
        />
      )}
    </div>
  );
}

// ── MAIN PROFIT ANALYSIS PAGE ──────────────────────────────────────────────────
export default function ProfitAnalysisPage() {
  const { filters, refreshKey } = useFilters();
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  // /api/upload: POST/PUT need operator+, DELETE needs admin.
  const canEdit = hasRole(user?.role, OPS_ROLES);
  // ?queue=unmerged (from Rate Cards → Amazon) opens the unlinked listing SKUs.
  const openQueue = useSearchParams()[0].get('queue') === 'unmerged';
  const [tab,           setTab]           = useState(openQueue ? 'cogsconfig' : 'overview');
  const [skuViewMode,   setSkuViewMode]   = useState('vb_master'); // 'vb_master' | 'listing_sku'
  const [cogsSubTab,    setCogsSubTab]    = useState(openQueue ? 'unmerged' : 'vb_catalog'); // 'vb_catalog' | 'listings' | 'unmerged'
  // The link can also be followed, or revisited with Back/Forward, while this page is open.
  useEffect(() => {
    if (openQueue) { setTab('cogsconfig'); setCogsSubTab('unmerged'); }
  }, [openQueue]);
  const [sellerAccount, setSellerAccount] = useState('all');
  const [editingVbSku,  setEditingVbSku]  = useState(null);
  const tabIdPrefix = useId();

  const reportFilters = useMemo(
    () => ({ ...filters, _refresh: refreshKey || undefined }),
    [filters, refreshKey],
  );
  const reportDeps = [
    reportFilters.startDate, reportFilters.endDate, reportFilters.category,
    reportFilters.region, reportFilters.status, reportFilters.groupBy,
    reportFilters.marketplace, reportFilters.brand, sellerAccount, refreshKey,
  ];

  const { data, loading, error, refetch } = useFetch(
    () => fetchProfitAnalysis(reportFilters, sellerAccount === 'all' ? null : sellerAccount),
    reportDeps,
    { enabled: tab !== 'cogsconfig' },
  );

  const s = data?.summary;
  const hasCogs = s?.cogsConfigured;
  const unmergedCount = data?.unmergedSummary?.unmergedSkuCount || 0;
  // Charges settings adjust only the headline KPIs, flow and fee breakdown.
  const adjustment = s?.chargesAdjustment;
  const adjusted = adjustment?.applied ? adjustment : null;
  const returnBand = returnRiskBand(s?.returnRate);

  // Build account selector options from byAccount data
  const accounts = data?.byAccount?.map(r => r.sellerAccount) || [];
  const showAccountFilter = accounts.length > 1;

  const tabs = [
    { key: 'overview',   label: 'Overview' },
    { key: 'category',   label: 'By category' },
    { key: 'sku',        label: 'By SKU' },
    { key: 'account',    label: 'By account' },
    { key: 'zone',       label: 'By zone' },
    { key: 'cogsconfig', label: 'COGS & weight slabs', badge: unmergedCount > 0 ? unmergedCount : undefined },
  ];
  const tabId = key => `${tabIdPrefix}-${key}`;
  const panelId = `${tabIdPrefix}-panel`;

  // WAI-ARIA tabs keyboard pattern: arrows wrap, Home / End jump; selection follows focus.
  function handleTabKeyDown(event) {
    const index = tabs.findIndex(t => t.key === tab);
    const next = {
      ArrowRight: (index + 1) % tabs.length,
      ArrowLeft: (index - 1 + tabs.length) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setTab(tabs[next].key);
    document.getElementById(tabId(tabs[next].key))?.focus();
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Profit & Loss"
        subtitle="Settlement P&L and unit economics by VB EXPORT SKU, category, account and zone"
      >
        {showAccountFilter && (
          <label className="flex items-center gap-2">
            <span className="text-xs text-secondary font-medium">Account:</span>
            <select
              value={sellerAccount}
              onChange={e => setSellerAccount(e.target.value)}
              className="border border-border rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
            >
              <option value="all">All accounts</option>
              {accounts.map(a => <option key={a} value={a}>{a}</option>)}
            </select>
          </label>
        )}
        {isAdmin && (
          <Link
            to="/charges"
            className="rounded-lg border border-primary/25 px-3 py-2 text-xs font-medium text-primary transition-colors hover:bg-primary/5"
          >
            Configure charges
          </Link>
        )}
        <ExportButton label="Export P&L" buildExport={() => buildProfitAnalysisExport(data)} disabled={!data} />
      </PageHeader>

      {adjusted && (
        <div role="status" className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-800">
          <strong className="font-medium">Charges adjustment:</strong>{' '}
          {adjusted.hiddenFees.length} hidden fee type{adjusted.hiddenFees.length === 1 ? '' : 's'} ({fmtK(adjusted.hiddenAmount)}) added back
          {' · '}custom charges {fmtK(adjusted.customAmount)} deducted
          {' · '}adjusted net bank {fmtK(adjusted.netBank)}
          {' · '}adjusted gross profit {fmtK(adjusted.grossProfit)}.
          {' '}Adjusted figures appear only in the headline KPIs, flow and fee breakdown; tables and trend show settlement figures.
          {sellerAccount !== 'all' && ' Fixed monthly charges are not split per account.'}
        </div>
      )}
      {adjustment?.available === false && (
        <p role="status" className="text-xs text-secondary">Charges settings unavailable</p>
      )}

      {/* ── UNMERGED SKU TRIGGER ALERT BANNER ── */}
      {unmergedCount > 0 && (
        <div className="bg-gradient-to-r from-amber-500/10 via-orange-500/10 to-amber-500/10 border-2 border-amber-400/60 rounded-2xl p-4 shadow-sm flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 animate-in fade-in">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-amber-700 text-white flex items-center justify-center shadow-sm shrink-0" aria-hidden="true">
              <TriangleAlert className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-semibold text-ink">Marketplace listing SKUs not merged with VB EXPORT SKU</h3>
                <span className="px-2 py-0.5 rounded-full text-2xs font-medium bg-amber-200 text-amber-900 animate-pulse">Action required</span>
              </div>
              <p className="text-xs text-secondary mt-0.5 tabular-nums">
                <strong className="text-ink font-medium">{unmergedCount}</strong> marketplace listing SKUs ({data.unmergedSummary.unmergedOrderCount?.toLocaleString()} orders, {fmtK(data.unmergedSummary.unmergedRevenue)} revenue) are not yet merged with a VB EXPORT SKU.
              </p>
            </div>
          </div>
          <button
            onClick={() => {
              setTab('cogsconfig');
              setCogsSubTab('unmerged');
            }}
            type="button"
            className="px-4 py-2 text-xs font-medium tabular-nums text-white bg-amber-700 hover:bg-amber-800 rounded-xl shadow-sm transition-colors shrink-0"
          >
            Review & merge listings ({unmergedCount})
          </button>
        </div>
      )}

      {/* Error state */}
      {error && (
        <div className="flex items-center justify-between gap-3 bg-rose-50 border border-rose-200 rounded-2xl px-5 py-3 text-rose-700 text-sm">
          <span>{data ? `Showing the last verified profitability report. ${error}` : error}</span>
          <button onClick={refetch} className="shrink-0 rounded-lg border border-rose-200 bg-surface px-3 py-1.5 text-xs font-medium text-rose-700">Retry</button>
        </div>
      )}

      {loading && data && (
        <div className="rounded-xl border border-border bg-surface-container-low px-4 py-2 text-center text-xs font-medium text-secondary">
          Refreshing profitability report…
        </div>
      )}

      {/* KPI Cards */}
      {loading && !data ? (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          {Array(7).fill(0).map((_, i) => (
            <div key={i} className="rounded-xl border border-border px-5 py-4 animate-pulse bg-surface-container h-24" />
          ))}
        </div>
      ) : s && (
        <div className="space-y-4">
          <section aria-label="Settlement KPIs" className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <KpiCard label="Gross revenue" value={fmtK(s.grossRevenue)} sub={`${fmt(s.totalOrders)} orders`} color="indigo" icon={Package} />
            <KpiCard label="Bank received" value={fmtK(s.bankReceived)} sub="Settled to bank, as each marketplace reports it" color="slate" icon={Landmark} />
            <KpiCard
              label="Refund debited"
              value={fmtK(s.totalRefunds)}
              sub={(
                <>
                  {fmt(s.returnCount)} returns ·{' '}
                  <span className={`rounded px-1 font-medium ${returnBand.className}`}>
                    {pct(s.returnRate)} return rate · {returnBand.label}
                  </span>
                </>
              )}
              color="slate"
              icon={Undo2}
            />
            <KpiCard
              label="Net bank receipt"
              value={fmtK(s.netBank)}
              sub={(
                <>
                  {pct(s.netMarginPct)} net margin
                  <span className="block">{NET_BANK_NOTE}</span>
                </>
              )}
              adjusted={adjusted && `Adjusted: ${fmtK(adjusted.netBank)} (${pct(adjusted.netMarginPct)} net margin)`}
              color="emerald"
              icon={Banknote}
            />
          </section>
          <section aria-label="Profit KPIs" className="grid grid-cols-2 lg:grid-cols-3 gap-4">
            <KpiCard
              label="Marketplace fees"
              value={fmtK(s.fkTotalFees)}
              sub={`${s.grossRevenue > 0 ? `${((s.fkTotalFees / s.grossRevenue) * 100).toFixed(1)}% of revenue · ` : ''}franchise fee included`}
              adjusted={adjusted && `Adjusted: ${fmtK(adjusted.feeTotal)}`}
              color="amber"
              icon={Receipt}
            />
            <KpiCard label="Total COGS" value={hasCogs ? fmtK(s.totalCogs) : '—'} sub={hasCogs ? (s.grossRevenue > 0 ? `${((s.totalCogs/s.grossRevenue)*100).toFixed(1)}% of revenue` : '') : (canEdit ? 'Upload SKU master' : 'COGS not set')} color={hasCogs ? 'slate' : 'amber'} icon={Factory} />
            <KpiCard
              label="Gross profit"
              value={fmtK(s.grossProfit)}
              sub="Net bank receipt − COGS"
              adjusted={adjusted && `Adjusted: ${fmtK(adjusted.grossProfit)} (${pct(adjusted.profitMarginPct)} margin)`}
              color={s.grossProfit >= 0 ? 'emerald' : 'rose'}
              icon={IndianRupee}
              trend={s.profitMarginPct}
            />
          </section>
        </div>
      )}

      {/* Main Container with Tabs */}
      <div className="bg-surface rounded-xl border border-border shadow-sm">
        <div
          className="flex items-center gap-1 px-4 pt-4 pb-0 border-b border-border overflow-x-auto"
          role="tablist"
          aria-label="Profit & Loss views"
          onKeyDown={handleTabKeyDown}
        >
          {tabs.map(t => (
            <Tab
              key={t.key}
              id={tabId(t.key)}
              panelId={panelId}
              label={t.label}
              active={tab === t.key}
              onClick={() => setTab(t.key)}
              badge={t.badge}
            />
          ))}
        </div>

        <div className="p-6" role="tabpanel" id={panelId} aria-labelledby={tabId(tab)} tabIndex={0}>
          {loading && !data ? (
            <div className="flex items-center justify-center py-16">
              <div className="w-8 h-8 border-4 border-primary border-t-transparent rounded-full animate-spin" />
            </div>
          ) : (
            <>
              {/* ── 1. Overview ── */}
              {tab === 'overview' && (
                <div className="space-y-8">
                  <TrendChart data={data?.trend} />

                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
                    <div>
                      <p className="text-sm font-semibold text-ink mb-4">Profit flow</p>
                      <ProfitFlow s={s} adjustment={adjusted} />
                    </div>
                    <FeeBreakdown fees={s?.fees} adjustment={adjustment} isAdmin={isAdmin} />
                  </div>

                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                    <Link
                      to={outstandingHref(filters, { account: sellerAccount })}
                      className="inline-flex items-center rounded-full border border-border bg-surface-container-low px-3 py-1.5 font-medium text-secondary transition-colors hover:text-primary"
                    >
                      Unsettled orders &amp; ageing → Outstanding Payments
                    </Link>
                    <span className="text-secondary">
                      Outstanding Payments does not apply the date range, category, region, status and brand filters.
                    </span>
                  </div>
                </div>
              )}

              {/* ── 2. By Category (Consolidated by VB Export Category) ── */}
              {tab === 'category' && (
                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <div>
                      <h2 className="text-base font-semibold text-ink">Category-wise profit breakdown</h2>
                      <p className="text-xs text-secondary mt-0.5">
                        Consolidated by VB Export Product Category across all sales channels and marketplaces.
                      </p>
                      <p className="text-xs text-secondary mt-0.5">Net bank = bank recv. − Myntra refunds. {NET_BANK_NOTE}</p>
                    </div>
                  </div>
                  <CategoryTable data={data?.byCategory} />
                </div>
              )}

              {/* ── 3. By SKU (Defaults to Master VB EXPORT SKU with Listing SKU toggle) ── */}
              {tab === 'sku' && (
                <div className="space-y-4">
                  <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
                    <div>
                      <h2 className="text-base font-semibold text-ink">
                        {skuViewMode === 'vb_master' ? 'Master product profitability (VB EXPORT SKU)' : 'Top 30 marketplace listing SKUs by revenue'}
                      </h2>
                      <p className="text-xs text-secondary mt-0.5">
                        {skuViewMode === 'vb_master'
                          ? 'Consolidated revenue, fees, COGS, and gross profit by master VB EXPORT SKU. Click any row to expand merged marketplace listings.'
                          : 'Individual marketplace listing SKUs ranked by revenue with fees and unit economics.'}
                      </p>
                      <p className="text-xs text-secondary mt-0.5">Net bank = bank recv. − Myntra refunds. {NET_BANK_NOTE}</p>
                    </div>

                    <div className="flex items-center gap-1 p-1 bg-surface-container rounded-xl shrink-0">
                      <button
                        onClick={() => setSkuViewMode('vb_master')}
                        className={`px-3 py-1.5 rounded-lg text-xs font-medium transition flex items-center gap-1.5 ${
                          skuViewMode === 'vb_master' ? 'bg-surface text-ink shadow-sm' : 'text-secondary hover:text-ink'
                        }`}
                      >
                        <span>Master SKU (VB EXPORT)</span>
                      </button>
                      <button
                        onClick={() => setSkuViewMode('listing_sku')}
                        className={`px-3 py-1.5 rounded-lg text-xs font-medium transition flex items-center gap-1.5 ${
                          skuViewMode === 'listing_sku' ? 'bg-surface text-ink shadow-sm' : 'text-secondary hover:text-ink'
                        }`}
                      >
                        <span>Listing SKUs</span>
                      </button>
                    </div>
                  </div>

                  {skuViewMode === 'vb_master' ? (
                    <VbSkuTable
                      data={data?.byVbSku || []}
                      onEditSku={canEdit ? (skuItem) => setEditingVbSku(skuItem) : null}
                    />
                  ) : (
                    <SkuTable data={data?.bySkuTop} />
                  )}
                </div>
              )}

              {/* ── 4. By Account ── */}
              {tab === 'account' && (
                <div className="space-y-4">
                  <p className="text-sm font-semibold text-ink">Account / brand comparison</p>
                  <AccountTable data={data?.byAccount} />
                </div>
              )}

              {/* ── 5. By Zone ── */}
              {tab === 'zone' && (
                <div className="space-y-4">
                  <p className="text-sm font-semibold text-ink">Zone-wise profit breakdown</p>
                  <ZoneTable data={data?.byZone} />
                </div>
              )}

              {/* ── 6. COGS & Weight Slabs Master Config ── */}
              {tab === 'cogsconfig' && (
                <SkuMasterSection
                  onUpdated={refetch}
                  initialSubTab={cogsSubTab}
                  unmergedCount={unmergedCount}
                  canEdit={canEdit}
                  canDelete={isAdmin}
                />
              )}
            </>
          )}
        </div>
      </div>

      {/* Edit VB SKU Modal from VbSkuTable */}
      {editingVbSku && (
        <VbSkuEditModal
          skuItem={editingVbSku}
          onClose={() => setEditingVbSku(null)}
          onSaved={refetch}
        />
      )}
    </div>
  );
}

// ── Tables from previous version ───────────────────────────────────────────────
function ReturnRateCell({ value }) {
  const band = returnRiskBand(value);
  return (
    <Td right>
      <span className={`rounded px-1.5 py-0.5 font-medium ${band.className}`} title={band.label}>{pct(value)}</span>
    </Td>
  );
}

function CategoryTable({ data }) {
  if (!data?.length) return <div className="text-center text-secondary py-12 text-sm">No data</div>;
  const tot = data.reduce((a, r) => ({
    orders:      a.orders      + (+r.orders      || 0),
    returns:     a.returns     + (+r.returns      || 0),
    revenue:     a.revenue     + (+r.revenue      || 0),
    bankReceived:a.bankReceived+ (+r.bankReceived  || 0),
    fkTotalFees: a.fkTotalFees + (+r.fkTotalFees   || 0),
    refunds:     a.refunds     + (+r.refunds       || 0),
    netBank:     a.netBank     + (+r.netBank       || 0),
    cogs:        a.cogs        + (+r.cogs          || 0),
    grossProfit: a.grossProfit + (+r.grossProfit    || 0),
  }), { orders:0, returns:0, revenue:0, bankReceived:0, fkTotalFees:0, refunds:0, netBank:0, cogs:0, grossProfit:0 });
  const share = (part, whole) => (whole > 0 ? (part / whole) * 100 : 0);

  return (
    <div className="overflow-x-auto rounded-xl border border-border shadow-sm">
      <table className="w-full min-w-[1180px] text-left border-collapse">
        <thead className="bg-surface-container-low border-b border-border">
          <tr>
            <Th>Category</Th>
            <Th right>Orders</Th>
            <Th right>Returns</Th>
            <Th right>Return %</Th>
            <Th right>Revenue</Th>
            <Th right>Bank recv.</Th>
            <Th right>Fees</Th>
            <Th right title={NET_BANK_NOTE}>Refunds</Th>
            <Th right title={NET_BANK_NOTE}>Net bank</Th>
            <Th right>Net %</Th>
            <Th right>COGS</Th>
            <Th right>Gross profit</Th>
            <Th right>Margin %</Th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {data.map(r => (
            <tr key={r.category} className="group hover:bg-primary-container/30 transition-colors">
              <Td bold>
                <span className={`inline-flex items-center rounded-full border px-2 py-1 text-2xs font-medium ${categoryTone(r.category)}`}>
                  {r.category || 'Uncategorized'}
                </span>
              </Td>
              <Td right bold color="text-ink">{fmt(r.orders)}</Td>
              <Td right bold color="text-rose-700">{fmt(r.returns)}</Td>
              <ReturnRateCell value={r.returnRate} />
              <Td right bold color="text-primary">₹{fmt(r.revenue, 0)}</Td>
              <Td right bold color="text-emerald-700">₹{fmt(r.bankReceived, 0)}</Td>
              <Td right color="text-amber-700">₹{fmt(r.fkTotalFees, 0)}</Td>
              <Td right color="text-secondary">₹{fmt(r.refunds, 0)}</Td>
              <Td right bold>₹{fmt(r.netBank, 0)}</Td>
              <MarginCell value={share(+r.netBank, +r.revenue)} />
              <Td right color="text-orange-700">₹{fmt(r.cogs, 0)}</Td>
              <GpCell value={r.grossProfit} />
              <MarginCell value={share(+r.grossProfit, +r.revenue)} />
            </tr>
          ))}
        </tbody>
        <tfoot className="bg-surface-container border-t-2 border-border">
          <tr>
            <Td bold><span className="text-ink">Total</span></Td>
            <Td right bold color="text-ink">{fmt(tot.orders)}</Td>
            <Td right bold color="text-rose-700">{fmt(tot.returns)}</Td>
            {tot.orders > 0 ? <ReturnRateCell value={(tot.returns / tot.orders) * 100} /> : <Td right bold>—</Td>}
            <Td right bold color="text-primary">₹{fmt(tot.revenue, 0)}</Td>
            <Td right bold color="text-emerald-700">₹{fmt(tot.bankReceived, 0)}</Td>
            <Td right bold color="text-amber-700">₹{fmt(tot.fkTotalFees, 0)}</Td>
            <Td right bold color="text-secondary">₹{fmt(tot.refunds, 0)}</Td>
            <Td right bold>₹{fmt(tot.netBank, 0)}</Td>
            <MarginCell value={share(tot.netBank, tot.revenue)} />
            <Td right bold color="text-orange-700">₹{fmt(tot.cogs, 0)}</Td>
            <GpCell value={tot.grossProfit} />
            <MarginCell value={share(tot.grossProfit, tot.revenue)} />
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

function SkuTable({ data }) {
  const [search, setSearch] = useState('');
  if (!data?.length) return <div className="text-center text-secondary py-12 text-sm">No data</div>;

  const filtered = search
    ? data.filter(r => (r.sku + r.masterSku + r.category).toLowerCase().includes(search.toLowerCase()))
    : data;

  return (
    <div className="space-y-3">
      <input
        value={search}
        onChange={e => setSearch(e.target.value)}
        placeholder="Search SKU / master SKU / category…"
        className="w-full max-w-sm border border-border rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
      />
      <div className="overflow-x-auto rounded-xl border border-border">
        <table className="w-full text-left border-collapse">
          <thead className="bg-surface-container-low border-b border-border">
            <tr>
              <Th>Listing SKU</Th>
              <Th>Master VB SKU</Th>
              <Th>Category</Th>
              <Th right>Units</Th>
              <Th right>Revenue</Th>
              <Th right>Bank recv.</Th>
              <Th right>Fees</Th>
              <Th right title={NET_BANK_NOTE}>Refunds</Th>
              <Th right title={NET_BANK_NOTE}>Net bank</Th>
              <Th right>COGS / unit</Th>
              <Th right>Ret. %</Th>
              <Th right>Gross profit</Th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {filtered.map(r => (
              <tr key={r.sku} className={`hover:bg-surface-container-low transition-colors ${!r.hasCogs ? 'opacity-70' : ''}`}>
                <Td>
                  <span className="font-mono text-2xs">{r.sku}</span>
                  {!r.hasCogs && (
                    <span title="No COGS data" className="ml-1 inline-flex align-middle text-amber-500 cursor-help"><TriangleAlert className="w-3.5 h-3.5" aria-hidden="true" /></span>
                  )}
                </Td>
                <Td><span className="font-mono text-2xs text-primary font-medium">{r.masterSku === r.sku ? '—' : r.masterSku}</span></Td>
                <Td>{r.category}</Td>
                <Td right>{fmt(r.units)}</Td>
                <Td right>₹{fmt(r.revenue, 0)}</Td>
                <Td right>₹{fmt(r.bankReceived, 0)}</Td>
                <Td right color="text-amber-700">₹{fmt(r.fkTotalFees, 0)}</Td>
                <Td right color="text-secondary">₹{fmt(r.refunds, 0)}</Td>
                <Td right bold>₹{fmt(r.netBank, 0)}</Td>
                <Td right color="text-orange-700">{r.hasCogs ? `₹${fmt(r.cogsPerUnit, 0)}` : <span className="text-secondary">—</span>}</Td>
                <ReturnRateCell value={r.returnRate} />
                <GpCell value={r.grossProfit} />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function AccountTable({ data }) {
  if (!data?.length) return <div className="text-center text-secondary py-12 text-sm">No data</div>;
  const tot = data.reduce((a, r) => ({
    orders:      a.orders      + (+r.orders      || 0),
    returns:     a.returns     + (+r.returns      || 0),
    revenue:     a.revenue     + (+r.revenue      || 0),
    bankReceived:a.bankReceived+ (+r.bankReceived  || 0),
    cogs:        a.cogs        + (+r.cogs          || 0),
    fkTotalFees: a.fkTotalFees + (+r.fkTotalFees   || 0),
    grossProfit: a.grossProfit + (+r.grossProfit    || 0),
  }), { orders:0, returns:0, revenue:0, bankReceived:0, cogs:0, fkTotalFees:0, grossProfit:0 });

  return (
    <div className="overflow-x-auto rounded-xl border border-border">
      <table className="w-full text-left border-collapse">
        <thead className="bg-surface-container-low border-b border-border">
          <tr>
            <Th>Account / brand</Th>
            <Th right>Orders</Th>
            <Th right>Returns</Th>
            <Th right>Return %</Th>
            <Th right>Revenue</Th>
            <Th right>Bank recv.</Th>
            <Th right>Fees</Th>
            <Th right>COGS</Th>
            <Th right>Gross profit</Th>
            <Th right>Margin %</Th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {data.map(r => {
            const margin = +r.revenue > 0 ? ((+r.grossProfit / +r.revenue) * 100) : 0;
            return (
              <tr key={r.sellerAccount} className="hover:bg-surface-container-low transition-colors">
                <Td bold>{r.sellerAccount}</Td>
                <Td right>{fmt(r.orders)}</Td>
                <Td right>{fmt(r.returns)}</Td>
                <ReturnRateCell value={r.returnRate} />
                <Td right>₹{fmt(r.revenue, 0)}</Td>
                <Td right>₹{fmt(r.bankReceived, 0)}</Td>
                <Td right color="text-amber-700">₹{fmt(r.fkTotalFees, 0)}</Td>
                <Td right color="text-orange-700">₹{fmt(r.cogs, 0)}</Td>
                <GpCell value={r.grossProfit} />
                <MarginCell value={margin} />
              </tr>
            );
          })}
        </tbody>
        {data.length > 1 && (
          <tfoot className="bg-surface-container border-t-2 border-border">
            <tr>
              <Td bold>Total</Td>
              <Td right bold>{fmt(tot.orders)}</Td>
              <Td right bold>{fmt(tot.returns)}</Td>
              {tot.orders > 0 ? <ReturnRateCell value={(tot.returns / tot.orders) * 100} /> : <Td right bold>—</Td>}
              <Td right bold>₹{fmt(tot.revenue, 0)}</Td>
              <Td right bold>₹{fmt(tot.bankReceived, 0)}</Td>
              <Td right bold color="text-amber-700">₹{fmt(tot.fkTotalFees, 0)}</Td>
              <Td right bold color="text-orange-700">₹{fmt(tot.cogs, 0)}</Td>
              <GpCell value={tot.grossProfit} />
              <MarginCell value={tot.revenue > 0 ? (tot.grossProfit/tot.revenue)*100 : 0} />
            </tr>
          </tfoot>
        )}
      </table>
    </div>
  );
}

function ZoneTable({ data }) {
  if (!data?.length) return <div className="text-center text-secondary py-12 text-sm">No data</div>;
  const tot = data.reduce((a, r) => ({
    orders:      a.orders      + (+r.orders      || 0),
    returns:     a.returns     + (+r.returns      || 0),
    revenue:     a.revenue     + (+r.revenue      || 0),
    bankReceived:a.bankReceived+ (+r.bankReceived  || 0),
    cogs:        a.cogs        + (+r.cogs          || 0),
    fkTotalFees: a.fkTotalFees + (+r.fkTotalFees   || 0),
    grossProfit: a.grossProfit + (+r.grossProfit    || 0),
  }), { orders:0, returns:0, revenue:0, bankReceived:0, cogs:0, fkTotalFees:0, grossProfit:0 });
  const totMargin = tot.revenue > 0 ? ((tot.grossProfit / tot.revenue) * 100) : 0;

  return (
    <div className="overflow-x-auto rounded-xl border border-border">
      <table className="w-full text-left border-collapse">
        <thead className="bg-surface-container-low border-b border-border">
          <tr>
            <Th>Zone</Th>
            <Th right>Orders</Th>
            <Th right>Returns</Th>
            <Th right>Return %</Th>
            <Th right>Revenue</Th>
            <Th right>Bank recv.</Th>
            <Th right>Fees</Th>
            <Th right>COGS</Th>
            <Th right>Gross profit</Th>
            <Th right>Margin %</Th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {data.map(r => {
            const margin = +r.revenue > 0 ? ((+r.grossProfit / +r.revenue) * 100) : 0;
            return (
              <tr key={r.shippingZone} className="hover:bg-surface-container-low transition-colors">
                <Td bold>{r.shippingZone}</Td>
                <Td right>{fmt(r.orders)}</Td>
                <Td right>{fmt(r.returns)}</Td>
                <ReturnRateCell value={r.returnRate} />
                <Td right>₹{fmt(r.revenue, 0)}</Td>
                <Td right>₹{fmt(r.bankReceived, 0)}</Td>
                <Td right color="text-amber-700">₹{fmt(r.fkTotalFees, 0)}</Td>
                <Td right color="text-orange-700">₹{fmt(r.cogs, 0)}</Td>
                <GpCell value={r.grossProfit} />
                <MarginCell value={margin} />
              </tr>
            );
          })}
        </tbody>
        <tfoot className="bg-surface-container-low font-medium border-t border-border">
          <tr>
            <Td>Total</Td>
            <Td right>{fmt(tot.orders)}</Td>
            <Td right>{fmt(tot.returns)}</Td>
            {tot.orders > 0 ? <ReturnRateCell value={(tot.returns / tot.orders) * 100} /> : <Td right>—</Td>}
            <Td right>₹{fmt(tot.revenue, 0)}</Td>
            <Td right>₹{fmt(tot.bankReceived, 0)}</Td>
            <Td right color="text-amber-700">₹{fmt(tot.fkTotalFees, 0)}</Td>
            <Td right color="text-orange-700">₹{fmt(tot.cogs, 0)}</Td>
            <GpCell value={tot.grossProfit} />
            <MarginCell value={totMargin} />
          </tr>
        </tfoot>
      </table>
    </div>
  );
}
