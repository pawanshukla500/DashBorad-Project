import { useState, useEffect, useRef } from 'react';
import { Link } from 'react-router-dom';
import { useFilters } from '../context/FilterContext';
import { paymentCheckHref } from '../utils/paymentCheckLinks';
import useFetch from '../hooks/useFetch';
import useResettingPage from '../hooks/useResettingPage';
import { fetchSummary, fetchSalesTrend, fetchTopProducts, fetchOrders, fetchAllOrders, fetchBrandSales, fetchBrandTopSkus } from '../api/client';
import ExportButton from '../components/ExportButton';
import PageHeader from '../components/PageHeader';
import { buildSalesExport } from '../utils/exportXlsx';
import KPICard from '../components/KPICard';
import ReportError from '../components/ReportError';
import { SkeletonKpiCard } from '../components/Skeleton';
import SalesTrendChart from '../components/charts/SalesTrendChart';
import TopProductsChart from '../components/charts/TopProductsChart';
import OrderDetailDrawer, { OrderIdCell } from '../components/OrderDetailDrawer';
import { currency, pct, num, toNum } from '../utils/format';
import { marketplaceLabel } from '../utils/marketplaceLabels';

export default function SalesPage() {
  const { filters, refreshKey } = useFilters();
  const dep = [JSON.stringify(filters), refreshKey];
  const reportFilters = { ...filters, _refresh: refreshKey || undefined };
  const [page, setPage] = useResettingPage(dep[0]);
  const [selectedId, setSelectedId] = useState(null);
  const [showRc, setShowRc] = useState(false);

  const { data: summary, loading: summaryFirstLoad, stale: summaryStale, error: summaryError, errorStatus: summaryErrorStatus, refetch: refetchSummary } = useFetch(() => fetchSummary(reportFilters), dep);
  // After a filter change the old KPIs belong to the previous selection.
  const summaryLoading = summaryFirstLoad || summaryStale;
  const { data: trend }      = useFetch(() => fetchSalesTrend(reportFilters), dep);
  const { data: products }   = useFetch(() => fetchTopProducts(reportFilters, 10), dep);
  const brandSalesReport = useFetch(() => fetchBrandSales(reportFilters), dep);
  const brandSkusReport  = useFetch(() => fetchBrandTopSkus(reportFilters), dep);
  const { data: orders, loading: lo } = useFetch(() => fetchOrders(reportFilters, page), [...dep, page]);
  const kpiRegionRef = useRef(null);

  return (
    <>
    <div className="space-y-6 max-w-[1600px]">
      <PageHeader title="Sales Analysis" subtitle={marketplaceLabel(filters.marketplace)} />

      {/* KPIs: a skeleton or the error, never zeros, until /summary answers.
          The region stays mounted so ReportError's Retry can keep focus here. */}
      <section ref={kpiRegionRef} tabIndex={-1} aria-label="Sales KPIs">
        {summaryError ? (
          <ReportError msg={summaryError} status={summaryErrorStatus} onRetry={refetchSummary} focusRef={kpiRegionRef} />
        ) : (
          <div className="grid grid-cols-2 xl:grid-cols-4 gap-4" aria-busy={summaryLoading || undefined}>
            {summaryLoading ? (
              Array.from({ length: 4 }).map((_, i) => <SkeletonKpiCard key={i} />)
            ) : (
              <>
                <KPICard title="Total orders"    value={num(summary?.totalOrders)} sub={`Avg ₹${toNum(summary?.avgOrderValue).toFixed(0)} / order`} color="indigo" icon={<OrderIcon />} />
                <KPICard title="Gross revenue"   value={currency(summary?.totalRevenue)}  sub="Customer invoice total" color="sky"    icon={<RevIcon />} />
                <KPICard title="Bank received"   value={currency(summary?.bankReceived ?? summary?.myShare)} sub="Net settlement to bank"  color="emerald" icon={<ShareIcon />} />
                <KPICard title="Return rate"     value={pct(summary?.returnRate)}          sub={`${num(summary?.returnCount)} of ${num(summary?.totalOrders)} orders`} color="rose" icon={<RetIcon />} />
              </>
            )}
          </div>
        )}
      </section>

      {/* Charts */}
      <SalesTrendChart data={trend || []} />
      <TopProductsChart data={products || []} />

      {/* Brand sections */}
      <ReportRegion label="Brand performance" report={brandSalesReport}>{data => <BrandSalesSection data={data} />}</ReportRegion>
      <ReportRegion label="Top 25 SKUs by brand" report={brandSkusReport}>{data => <BrandTopSkusSection data={data} />}</ReportRegion>

      {/* Orders Table */}
      <div className="bg-surface rounded-xl border border-border overflow-hidden">
        <div className="px-5 py-4 border-b border-border flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-ink">Orders</h3>
            <p className="text-xs text-secondary mt-0.5 tabular-nums">{num(orders?.total)} total records</p>
          </div>
          <div className="flex items-center gap-3 flex-wrap">
            <ExportButton
              label="Export XLSX"
              buildExport={async () => { const all = await fetchAllOrders(filters); return buildSalesExport(all, filters); }}
            />
            <button
              onClick={() => setShowRc(v => !v)}
              className={`px-3 py-1.5 text-xs rounded-lg border font-medium transition ${showRc ? 'bg-primary border-primary text-white' : 'border-border text-secondary hover:bg-surface-container-low'}`}
              title="Rate-card estimate"
            >
              {showRc ? '✓ ' : ''}RC fees
            </button>
            {/* Charged vs expected fees are audited only in Payment Check. */}
            <Link to={paymentCheckHref(filters.marketplace, { view: 'issues' })} className="px-3 py-1.5 text-xs rounded-lg border border-border font-medium text-secondary transition-colors hover:bg-surface-container-low hover:text-primary">
              Audit fees
            </Link>
            <button onClick={() => setPage(p => Math.max(1, p-1))} disabled={page === 1} className="px-3 py-1.5 text-xs rounded-lg border border-border text-secondary disabled:opacity-40 hover:bg-surface-container-low">← Prev</button>
            <span className="text-xs text-secondary tabular-nums">Page {page}</span>
            <button onClick={() => setPage(p => p+1)} disabled={!orders || orders.data.length < 50} className="px-3 py-1.5 text-xs rounded-lg border border-border text-secondary disabled:opacity-40 hover:bg-surface-container-low">Next</button>
          </div>
        </div>
        <div className="overflow-x-auto">
          {lo ? <TableSkeleton /> : (
            <table className="finance-table">
              <thead>
                <tr className="bg-surface-container-low border-b border-border">
                  {['Order date','Order item ID','Category','Fulfilment','State','Zone','Qty','Invoice amt','Offer amt','Sale amt','My share','Commission','Settlement','Status','Return type'].map(h => (
                    <th key={h} className="text-left px-4 py-2.5 text-secondary font-medium whitespace-nowrap">{h}</th>
                  ))}
                  {showRc && ['RC commission','RC fixed','RC collection','RC pick&pack','RC GST','RC total fees','RC net','COGS','RC profit','Margin%'].map(h => (
                    <th key={h} className="text-right px-3 py-2.5 text-indigo-dark font-medium whitespace-nowrap bg-primary-container/70 text-2xs">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {(orders?.data || []).map((o, i) => {
                  const hasRc = o.rcTotalFees != null;
                  // Myntra stores its seller price in total_share_amount (myntraUpload.js), not an offer amount.
                  const offerAmount = o.marketplace === 'myntra' ? null : o.totalShareAmount;
                  return (
                  <tr key={i} className="hover:bg-surface-container-low/60 transition-colors">
                    <td className="px-4 py-2.5 text-secondary whitespace-nowrap tabular-nums text-xs">{o.orderDate || '—'}</td>
                    <td className="px-4 py-2.5"><OrderIdCell id={o.orderItemId} onOpen={setSelectedId} /></td>
                    <td className="px-4 py-2.5"><CategoryBadge cat={o.category} /></td>
                    <td className="px-4 py-2.5 text-secondary">{o.fulfilmentType}</td>
                    <td className="px-4 py-2.5 text-secondary">{o.deliveryState}</td>
                    <td className="px-4 py-2.5">
                      {o.shippingZone ? (
                        <span className={`inline-flex items-center px-2 py-0.5 rounded text-2xs font-medium ${
                          o.shippingZone === 'Local' ? 'bg-emerald-50 text-emerald-700' :
                          o.shippingZone === 'Regional' ? 'bg-blue-50 text-blue-700' :
                          'bg-surface-container text-secondary'
                        }`}>
                          {o.shippingZone}
                        </span>
                      ) : <span className="text-secondary">—</span>}
                    </td>
                    <td className="px-4 py-2.5 text-ink font-medium text-center tabular-nums">{o.qty}</td>
                    <td className="px-4 py-2.5 text-ink font-medium tabular-nums">₹{toNum(o.finalInvoiceAmount).toFixed(0)}</td>
                    <td className="px-4 py-2.5 text-secondary tabular-nums">{offerAmount != null ? `₹${toNum(offerAmount).toFixed(0)}` : '—'}</td>
                    {/* /orders sends the paid-row sale amount (settledSaleAmount); an unsettled order shows its invoice. */}
                    <td className="px-4 py-2.5 text-blue-700 font-semibold tabular-nums">₹{toNum(+o.settledSaleAmount > 0 ? o.settledSaleAmount : o.finalInvoiceAmount).toFixed(0)}</td>
                    <td className="px-4 py-2.5 text-emerald-700 font-medium tabular-nums">₹{toNum(o.myShare).toFixed(0)}</td>
                    <td className="px-4 py-2.5 text-rose-600 tabular-nums">₹{toNum(o.commission).toFixed(0)}</td>
                    <td className="px-4 py-2.5 text-primary font-medium tabular-nums">₹{toNum(o.settlementAmount).toFixed(0)}</td>
                    <td className="px-4 py-2.5"><StatusBadge status={o.ordersStatus} /></td>
                    <td className="px-4 py-2.5"><ReturnTypeBadge type={o.returnType} /></td>
                    {showRc && !hasRc && (
                      <td colSpan={10} className="px-4 py-2.5 text-center text-secondary text-2xs bg-primary-container/20">RC not configured</td>
                    )}
                    {showRc && hasRc && (
                      <>
                        <td className="px-3 py-2.5 text-right text-2xs tabular-nums bg-primary-container/20 whitespace-nowrap">
                          <span className="text-primary font-medium">₹{toNum(o.rcCommission).toFixed(0)}</span>
                          {o.rcCommissionRate != null && <span className="text-secondary ml-1 text-2xs">({(+o.rcCommissionRate).toFixed(1)}%)</span>}
                        </td>
                        <td className="px-3 py-2.5 text-right text-2xs tabular-nums text-primary bg-primary-container/20 whitespace-nowrap">₹{toNum(o.rcFixedFee).toFixed(0)}</td>
                        <td className="px-3 py-2.5 text-right text-2xs tabular-nums text-primary bg-primary-container/20 whitespace-nowrap">₹{toNum(o.rcCollectionFee).toFixed(0)}</td>
                        <td className="px-3 py-2.5 text-right text-2xs tabular-nums text-primary bg-primary-container/20 whitespace-nowrap">{o.rcPickPack != null ? `₹${toNum(o.rcPickPack).toFixed(0)}` : '—'}</td>
                        <td className="px-3 py-2.5 text-right text-2xs tabular-nums text-primary bg-primary-container/20 whitespace-nowrap">₹{toNum(o.rcGstOnFees).toFixed(0)}</td>
                        <td className="px-3 py-2.5 text-right text-2xs font-medium tabular-nums text-primary bg-primary-container/20 whitespace-nowrap">₹{toNum(o.rcTotalFees).toFixed(0)}</td>
                        <td className="px-3 py-2.5 text-right text-2xs font-medium tabular-nums text-emerald-700 bg-primary-container/20 whitespace-nowrap">₹{toNum(o.rcNetToSeller).toFixed(0)}</td>
                        <td className="px-3 py-2.5 text-right text-2xs tabular-nums text-orange-600 bg-primary-container/20 whitespace-nowrap">{+o.cogs > 0 ? `₹${toNum(o.cogs).toFixed(0)}` : <span className="text-secondary">—</span>}</td>
                        <td className={`px-3 py-2.5 text-right text-2xs font-medium tabular-nums bg-primary-container/20 whitespace-nowrap ${+o.rcProfit >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>
                          {+o.rcProfit < 0 ? '−' : ''}₹{Math.abs(toNum(o.rcProfit)).toFixed(0)}
                        </td>
                        <td className={`px-3 py-2.5 text-right text-2xs font-medium tabular-nums bg-primary-container/20 whitespace-nowrap ${+o.rcMarginPct >= 20 ? 'text-emerald-600' : +o.rcMarginPct >= 0 ? 'text-amber-600' : 'text-rose-600'}`}>
                          {toNum(o.rcMarginPct).toFixed(1)}%
                        </td>
                      </>
                    )}
                  </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>

    <OrderDetailDrawer orderItemId={selectedId} onClose={() => setSelectedId(null)} />
    </>
  );
}

// ── Brand helpers ─────────────────────────────────────────────────────────────
const BRAND_PALETTE = {
  'Youthnic':        { bg: 'bg-primary-container/50', text: 'text-primary', dot: 'bg-primary', bar: 'bg-primary' },
  'Ethnic Junction': { bg: 'bg-emerald-100', text: 'text-emerald-700', dot: 'bg-emerald-500', bar: 'bg-emerald-400' },
  'Sangria':         { bg: 'bg-rose-100',    text: 'text-rose-700',    dot: 'bg-rose-500',    bar: 'bg-rose-400' },
  'Divastri':        { bg: 'bg-purple-100',  text: 'text-purple-700',  dot: 'bg-purple-500',  bar: 'bg-purple-400' },
  'Anmi':            { bg: 'bg-amber-100',   text: 'text-amber-700',   dot: 'bg-amber-500',   bar: 'bg-amber-400' },
  'HERE&NOW':        { bg: 'bg-orange-100',  text: 'text-orange-700',  dot: 'bg-orange-500',  bar: 'bg-orange-400' },
};
const BRAND_DEFAULT = { bg: 'bg-surface-container', text: 'text-secondary', dot: 'bg-surface-container-highest', bar: 'bg-surface-container-highest' };
// Brands group by canonical key server-side (services/brandSql.js), so any
// stored spelling (DIVASTRI, Divastri) must take the same colour.
const BRAND_PALETTE_BY_KEY = Object.fromEntries(
  Object.entries(BRAND_PALETTE).map(([k, v]) => [k.toUpperCase(), v]),
);
function brandPalette(name) {
  const key = String(name || '').trim().replace(/\s+/g, ' ').toUpperCase();
  return BRAND_PALETTE_BY_KEY[key] || BRAND_DEFAULT;
}

const MP_BADGE = {
  flipkart: 'bg-primary-container text-primary border border-primary/20',
  amazon:   'bg-amber-50  text-amber-700',
  myntra:   'bg-pink-50   text-pink-700',
  meesho:   'bg-purple-50 text-purple-700',
  ajio:     'bg-orange-50 text-orange-700',
};
function fmtInr(v) { return toNum(v).toLocaleString('en-IN', { maximumFractionDigits: 0 }); }

// ── BrandSalesSection ─────────────────────────────────────────────────────────
function BrandSalesSection({ data }) {
  const [view, setView] = useState('combined');
  const combined = data?.combined || [];
  const byMp     = data?.byMarketplace || [];
  if (!data) return <SectionSkeleton title="Brand performance" />;
  if (combined.length === 0) return null;

  const maxRev = Math.max(...combined.map(r => +r.revenue), 1);

  return (
    <div className="bg-surface rounded-xl border border-border overflow-hidden">
      <div className="px-5 py-4 border-b border-border flex items-center justify-between flex-wrap gap-3">
        <div>
          <h3 className="text-sm font-semibold text-ink">Brand performance</h3>
          <p className="text-xs text-secondary mt-0.5 tabular-nums">{combined.length} brand{combined.length !== 1 ? 's' : ''} · sales &amp; return breakdown</p>
        </div>
        <div className="flex gap-1.5">
          {['combined', 'by-mp'].map(v => (
            <button key={v} onClick={() => setView(v)}
              className={`px-3 py-1.5 text-xs rounded-lg border font-medium transition ${view === v ? 'bg-primary border-primary text-white' : 'border-border text-secondary hover:bg-surface-container-low'}`}>
              {v === 'combined' ? 'Combined' : 'By marketplace'}
            </button>
          ))}
        </div>
      </div>
      <div className="overflow-x-auto">
        {view === 'combined' ? (
          <table className="finance-table">
            <thead>
              <tr className="bg-surface-container-low border-b border-border">
                {['Brand','Orders','Revenue','My share','Returns','Return rate','Revenue share'].map(h => (
                  <th key={h} className="text-left px-4 py-2.5 text-secondary font-medium whitespace-nowrap">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {combined.map(r => {
                const bc = brandPalette(r.brand);
                const barPct = (+r.revenue / maxRev) * 100;
                return (
                  <tr key={r.brand} className="hover:bg-surface-container-low/60 transition-colors">
                    <td className="px-4 py-3">
                      <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-2xs font-medium ${bc.bg} ${bc.text}`}>
                        <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${bc.dot}`} />
                        {r.brand}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-ink font-medium tabular-nums">{num(r.orders)}</td>
                    <td className="px-4 py-3 text-ink font-semibold tabular-nums">&#8377;{fmtInr(r.revenue)}</td>
                    <td className="px-4 py-3 text-emerald-700 font-medium tabular-nums">&#8377;{fmtInr(r.myShare)}</td>
                    <td className="px-4 py-3 text-rose-600 tabular-nums">{num(r.returns)}</td>
                    <td className="px-4 py-3">
                      <span className={`font-medium tabular-nums ${+r.returnRate > 20 ? 'text-rose-600' : +r.returnRate > 10 ? 'text-amber-600' : 'text-emerald-600'}`}>
                        {(+r.returnRate).toFixed(1)}%
                      </span>
                    </td>
                    <td className="px-4 py-3 w-40">
                      <div className="flex items-center gap-2">
                        <div className="flex-1 h-2 bg-surface-container rounded-full overflow-hidden">
                          <div className={`h-full rounded-full ${bc.bar}`} style={{ width: `${barPct}%` }} />
                        </div>
                        <span className="text-secondary text-2xs tabular-nums w-8 text-right">{barPct.toFixed(0)}%</span>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : (
          <table className="finance-table">
            <thead>
              <tr className="bg-surface-container-low border-b border-border">
                {['Marketplace','Brand','Orders','Revenue','My share','Returns','Return rate'].map(h => (
                  <th key={h} className="text-left px-4 py-2.5 text-secondary font-medium whitespace-nowrap">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {byMp.map((r, idx) => {
                const bc = brandPalette(r.brand);
                return (
                  <tr key={`${r.brand}-${r.marketplace}`}
                    className="hover:bg-surface-container-low/60 transition-colors">
                    <td className="px-4 py-3">
                      <span className={`inline-block px-2 py-0.5 rounded-full text-2xs font-medium capitalize ${MP_BADGE[r.marketplace?.toLowerCase()] || 'bg-surface-container text-secondary'}`}>
                        {r.marketplace}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-2xs font-medium ${bc.bg} ${bc.text}`}>
                        <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${bc.dot}`} />
                        {r.brand}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-ink tabular-nums">{num(r.orders)}</td>
                    <td className="px-4 py-3 text-ink font-semibold tabular-nums">&#8377;{fmtInr(r.revenue)}</td>
                    <td className="px-4 py-3 text-emerald-700 tabular-nums">&#8377;{fmtInr(r.myShare)}</td>
                    <td className="px-4 py-3 text-rose-600 tabular-nums">{num(r.returns)}</td>
                    <td className="px-4 py-3">
                      <span className={`font-medium tabular-nums ${+r.returnRate > 20 ? 'text-rose-600' : +r.returnRate > 10 ? 'text-amber-600' : 'text-emerald-600'}`}>
                        {(+r.returnRate).toFixed(1)}%
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

// ── BrandTopSkusSection ───────────────────────────────────────────────────────
function BrandTopSkusSection({ data }) {
  const brands = Object.keys(data || {});
  const [activeBrand, setActiveBrand] = useState(null);

  useEffect(() => {
    if (brands.length > 0 && (!activeBrand || !brands.includes(activeBrand))) {
      setActiveBrand(brands[0]);
    }
  }, [brands.join(',')]); // eslint-disable-line

  if (!data) return <SectionSkeleton title="Top 25 SKUs by brand" />;
  if (brands.length === 0) return null;

  const rows   = (activeBrand && data[activeBrand]) || [];
  const bc     = brandPalette(activeBrand || '');
  const maxRev = Math.max(...rows.map(r => +r.revenue), 1);

  return (
    <div className="bg-surface rounded-xl border border-border overflow-hidden">
      <div className="px-5 py-4 border-b border-border flex items-center justify-between flex-wrap gap-3">
        <div>
          <h3 className="text-sm font-semibold text-ink">Top 25 SKUs by brand</h3>
          <p className="text-xs text-secondary mt-0.5">Best-selling listing SKUs ranked by gross revenue</p>
        </div>
        <div className="flex gap-1.5 flex-wrap">
          {brands.map(brand => {
            const p = brandPalette(brand);
            const isActive = activeBrand === brand;
            return (
              <button key={brand} onClick={() => setActiveBrand(brand)}
                className={`px-3 py-1.5 text-xs rounded-lg border font-medium transition ${
                  isActive ? `${p.bg} ${p.text} border-transparent shadow-sm` : 'border-border text-secondary hover:bg-surface-container-low'
                }`}>
                {brand}
                <span className={`ml-1.5 text-2xs tabular-nums ${isActive ? 'opacity-70' : 'text-secondary'}`}>
                  ({data[brand]?.length ?? 0})
                </span>
              </button>
            );
          })}
        </div>
      </div>
      {rows.length === 0 ? (
        <div className="p-8 text-center text-sm text-secondary">No SKU data for {activeBrand}</div>
      ) : (
        <div className="overflow-x-auto">
          <table className="finance-table">
            <thead>
              <tr className="bg-surface-container-low border-b border-border">
                {['#','SKU','Product title','Orders','Revenue','My share','Returns','Ret%','Bar'].map(h => (
                  <th key={h} className={`text-left px-4 py-2.5 text-secondary font-medium whitespace-nowrap ${h === 'Bar' ? 'w-28' : ''}`}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rows.map((r, i) => {
                const barPct = (+r.revenue / maxRev) * 100;
                const hasTitle = r.title && r.title !== r.sku && r.title !== 'Unknown';
                return (
                  <tr key={r.sku} className="hover:bg-surface-container-low/60 transition-colors">
                    <td className="px-4 py-2.5 text-secondary tabular-nums text-2xs">{i + 1}</td>
                    <td className="px-4 py-2.5 font-mono text-ink text-2xs whitespace-nowrap">{r.sku}</td>
                    <td className="px-4 py-2.5 text-secondary max-w-xs">
                      {hasTitle
                        ? <span className="block truncate" title={r.title}>{r.title}</span>
                        : <span className="text-secondary">—</span>}
                    </td>
                    <td className="px-4 py-2.5 text-ink font-medium tabular-nums">{num(r.orders)}</td>
                    <td className="px-4 py-2.5 text-ink font-semibold tabular-nums whitespace-nowrap">&#8377;{fmtInr(r.revenue)}</td>
                    <td className="px-4 py-2.5 text-emerald-700 tabular-nums whitespace-nowrap">&#8377;{fmtInr(r.myShare)}</td>
                    <td className="px-4 py-2.5 text-rose-600 tabular-nums">{num(r.returnCount)}</td>
                    <td className="px-4 py-2.5">
                      <span className={`font-medium tabular-nums ${r.returnRate > 20 ? 'text-rose-600' : r.returnRate > 10 ? 'text-amber-600' : 'text-emerald-600'}`}>
                        {(+r.returnRate).toFixed(1)}%
                      </span>
                    </td>
                    <td className="px-4 py-2.5 w-28">
                      <div className="h-1.5 bg-surface-container rounded-full overflow-hidden">
                        <div className={`h-full rounded-full ${bc.bar}`} style={{ width: `${barPct}%` }} />
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// A failed report shows ReportError, never an endless skeleton. children(data) gets the
// report only for the current filters: data fetched for other filters (stale) becomes
// null, so the section shows its skeleton while the new selection loads, like the KPIs.
// A failed refresh of the same filters keeps the verified report under the error
// (useFetch keeps its data). Error, skeleton and report share one focusable region so
// Retry keeps focus off <body>; empty:hidden keeps a report with no rows out of the
// page spacing.
function ReportRegion({ label, report, children }) {
  const regionRef = useRef(null);
  const data = report.stale ? null : report.data;
  return (
    <section ref={regionRef} tabIndex={-1} aria-label={label} className="empty:hidden">
      {report.error && <ReportError msg={report.error} status={report.errorStatus} onRetry={report.refetch} focusRef={regionRef} className="mb-4" />}
      {(!report.error || data != null) && children(data)}
    </section>
  );
}

function SectionSkeleton({ title }) {
  return (
    <div className="bg-surface rounded-xl border border-border overflow-hidden">
      <div className="px-5 py-4 border-b border-border">
        <div className="h-4 w-40 bg-surface-container rounded animate-pulse" />
        <div className="h-3 w-28 bg-surface-container rounded animate-pulse mt-1.5" />
      </div>
      <div className="p-6 space-y-3">
        {Array.from({ length: 5 }).map((_, i) => (
          <div key={i} className="h-8 bg-surface-container rounded animate-pulse" style={{ width: `${75 + Math.random() * 25}%` }} />
        ))}
      </div>
    </div>
  );
}

function CategoryBadge({ cat }) {
  if (!cat) return null;
  return (
    <span className="inline-block bg-primary-container/40 text-primary border border-primary/20 px-2 py-0.5 rounded-full text-2xs font-medium capitalize whitespace-nowrap">
      {cat.replace(/_/g, ' ')}
    </span>
  );
}

function StatusBadge({ status }) {
  if (!status) return <span className="text-secondary">—</span>;
  const colors = { completed: 'bg-emerald-50 text-emerald-700', cancelled: 'bg-rose-50 text-rose-700', init: 'bg-amber-50 text-amber-700' };
  const cls = colors[status?.toLowerCase()] || 'bg-surface-container text-secondary';
  return <span className={`inline-block px-2 py-0.5 rounded-full text-2xs font-medium ${cls}`}>{status}</span>;
}

function ReturnTypeBadge({ type }) {
  if (!type) return <span className="text-secondary">—</span>;
  const isCust = type.toLowerCase().includes('customer') || type === 'Return';
  const isRto = type.toLowerCase().includes('courier') || type.toUpperCase().includes('RTO');
  const cls = isCust ? 'bg-orange-50 text-orange-700' : isRto ? 'bg-purple-50 text-purple-700' : 'bg-surface-container text-secondary';
  return <span className={`inline-block px-2 py-0.5 rounded-full text-2xs font-medium ${cls}`}>{type.replace(/_/g, ' ')}</span>;
}

function TableSkeleton() {
  return (
    <div className="p-6 space-y-3">
      {Array.from({ length: 8 }).map((_, i) => (
        <div key={i} className="h-8 bg-surface-container rounded animate-pulse" style={{ width: `${85 + Math.random()*15}%` }} />
      ))}
    </div>
  );
}

function OrderIcon() { return <svg aria-hidden="true" className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" /></svg>; }
function RevIcon()   { return <svg aria-hidden="true" className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 7h8m0 0v8m0-8l-8 8-4-4-6 6" /></svg>; }
function ShareIcon() { return <svg aria-hidden="true" className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>; }
function RetIcon()   { return <svg aria-hidden="true" className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 10h10a8 8 0 018 8v2M3 10l6 6m-6-6l6-6" /></svg>; }
