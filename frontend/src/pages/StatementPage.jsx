import { useState, useMemo } from 'react';
import { Link } from 'react-router-dom';
import {
  fetchMonthlyStatement, fetchSaleStatement,
} from '../api/client';
import { hasFeeAudit, paymentCheckHref } from '../utils/paymentCheckLinks';
import ExportButton from '../components/ExportButton';
import { buildStatementExport } from '../utils/exportXlsx';
import useFetch from '../hooks/useFetch';
import { useFilters } from '../context/FilterContext';
import { currencyFull, currency, num } from '../utils/format';
import EmptyState from '../components/EmptyState';
import ReportRegion from '../components/ReportRegion';
import StatementPdfUpload from '../components/StatementPdfUpload';
import { useAuth } from '../context/AuthContext';
import { hasRole } from '../utils/roles';
import { OPS_ROLES } from '../navigation';
import KPICard from '../components/KPICard';
import {
  ResponsiveContainer, BarChart, Bar, XAxis, YAxis,
  CartesianGrid, Tooltip, Cell, ComposedChart, Line, Legend,
} from 'recharts';

const CAT_COLOR = {
  Revenue: '#902A4A', 'Return Cost': '#f43f5e',
  'Marketplace Fee': '#f59e0b', Tax: '#8b5cf6',
  Adjustment: '#0ea5e9', Total: '#10b981', Other: '#94a3b8',
};
const ttStyle = { borderRadius: 8, border: '1px solid #e2e8f0', fontSize: 12 };

const STATEMENT_TABS = [
  ['sale', 'Sale statement'],
  ['summary', 'Monthly summary'],
];

export default function StatementPage() {
  const [tab, setTab] = useState('sale');
  const { user } = useAuth();
  // POST /api/statement/* is limited to operators and admins.
  const canUploadStatement = hasRole(user?.role, ['operator', 'admin']);

  const { filters, refreshKey } = useFilters();
  const dep = [JSON.stringify(filters), refreshKey];
  const reportFilters = { ...filters, _refresh: refreshKey || undefined };

  // Fetch settlement statement tabs (P&L / Fee Leaks / SPF live on dedicated pages now)
  // Each report is expensive enough to defer until its tab is actually opened.
  // Once loaded, useFetch keeps the verified value visible during revalidation.
  const saleReport = useFetch(
    () => fetchSaleStatement(reportFilters), dep, { enabled: tab === 'sale' },
  );
  const summaryReport = useFetch(
    () => fetchMonthlyStatement(reportFilters), dep, { enabled: tab === 'summary' },
  );
  const saleData = saleReport.data;
  const statementData = summaryReport.data;

  const report = tab === 'sale' ? saleReport : summaryReport;
  const hasData = tab === 'sale'
    ? ((saleData?.saleData?.length || 0) > 0 || (saleData?.cashFlow?.length || 0) > 0)
    : (statementData?.months?.length || 0) > 0;

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className="font-display text-headline-lg font-semibold text-ink">Statements</h1>
          <p className="text-sm text-secondary mt-0.5">
            Sale-based P&amp;L, marketplace fee deductions, carry forward of pending orders
          </p>
        </div>
        <div className="flex items-center gap-3">
          {tab === 'summary' && statementData?.months?.length > 0 && (
            <ExportButton
              label="Export"
              buildExport={() => buildStatementExport(
                statementData.data, statementData.months,
                statementData.months[statementData.months.length - 1]
              )}
            />
          )}
          <div className="flex gap-1 bg-surface-container rounded-lg p-1" role="tablist">
            {STATEMENT_TABS.map(([v, l]) => (
              <button
                key={v}
                type="button"
                role="tab"
                aria-selected={tab === v}
                onClick={() => setTab(v)}
                className={`px-3 py-1.5 rounded-md text-sm font-medium transition-colors ${
                  tab === v
                    ? 'bg-surface text-primary shadow-sm ring-1 ring-primary/15'
                    : 'text-secondary hover:text-ink'
                }`}
              >
                {l}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Related tools — previously duplicated as Statement tabs */}
      <div className="flex flex-wrap gap-2 rounded-xl border border-border bg-surface px-4 py-3 text-xs text-secondary">
        <span className="font-medium text-secondary mr-1 self-center">Also see:</span>
        <Link to="/profit-analysis" className="rounded-lg border border-border bg-surface-container-low px-2.5 py-1.5 font-medium text-secondary transition-colors hover:text-primary">
          Profit &amp; Loss
        </Link>
        <Link to={paymentCheckHref(filters.marketplace || 'flipkart', { view: 'monthly' })} className="rounded-lg border border-border bg-surface-container-low px-2.5 py-1.5 font-medium text-secondary transition-colors hover:text-primary">
          Fee audit (Payment Check)
        </Link>
        <Link to="/cash-flow" className="rounded-lg border border-border bg-surface-container-low px-2.5 py-1.5 font-medium text-secondary transition-colors hover:text-primary">
          Cash Flow &amp; SPF
        </Link>
        {hasRole(user?.role, OPS_ROLES) && (
          <Link to="/return-tracking" className="rounded-lg border border-border bg-surface-container-low px-2.5 py-1.5 font-medium text-secondary transition-colors hover:text-primary">
            Return Tracking
          </Link>
        )}
      </div>

      {tab === 'summary' && canUploadStatement && <StatementPdfUpload />}

      {/* A failed request shows the error with Retry, never the upload hint; a failed
          refresh of the same filters keeps the verified statement under the error, and after
          a filter change the previous statement gives way to the skeleton. */}
      <ReportRegion label="Statement report" report={report}>
        {current => current == null ? (
          <div className="space-y-3 animate-pulse">
            {[1,2,3,4].map(i => <div key={i} className="h-14 bg-surface-container rounded-xl" />)}
          </div>
        ) : !hasData ? (
          <EmptyState
            title="No settlement data found"
            marketplace={filters.marketplace || 'flipkart'}
            message="Upload a marketplace settlement file in Uploads to build Statement & Reco."
          />
        ) : tab === 'sale' ? (
          <SaleStatementView data={saleData} marketplace={filters.marketplace} />
        ) : (
          <SummaryView data={statementData} />
        )}
      </ReportRegion>
    </div>
  );
}

// Account-level money that is neither ads nor storage (claims, deductions, Meesho referral and platform lines).
const otherCash = c => (c.other || 0) + (c.referral || 0) + (c.platform || 0);

// ─────────────────────────────────────────────────────────────────────────────
// TAB 1: Sale Statement — order-date based
// ─────────────────────────────────────────────────────────────────────────────
function SaleStatementView({ data, marketplace }) {
  const rows     = data?.saleData  || [];
  const cashFlow = data?.cashFlow  || [];
  const [showCash, setShowCash] = useState(false);
  // Charged vs expected fees live only in Payment Check (one fee-audit engine).
  const showFeeAudit = hasFeeAudit(marketplace);

  const totals = useMemo(() => rows.reduce((a, r) => ({
    grossSale:    a.grossSale    + r.grossSale,
    returnAmount: a.returnAmount + r.returnAmount,
    totalMpFees:  a.totalMpFees  + r.totalMpFees,
    bankReceived: a.bankReceived + r.bankReceived,
    pendingNet:   a.pendingNet   + r.pendingExpectedNet,
    orderCount:   a.orderCount   + r.orderCount,
    pendingCount: a.pendingCount + r.pendingCount,
  }), { grossSale:0, returnAmount:0, totalMpFees:0, bankReceived:0, pendingNet:0, orderCount:0, pendingCount:0 }), [rows]);

  const settlePct = totals.grossSale > 0 ? (totals.bankReceived / totals.grossSale * 100).toFixed(1) : 0;

  if (!rows.length && !cashFlow.length) return (
    <div className="bg-surface-container-low rounded-xl border border-border p-10 text-center">
      <p className="text-secondary">No sale or settlement data found</p>
    </div>
  );

  return (
    <div className="space-y-5">
      {/* KPIs */}
      <div className="grid grid-cols-2 xl:grid-cols-4 gap-4">
        <KPICard label="Total gross sale"   value={currency(totals.grossSale)}    color="indigo"  sub={`${num(totals.orderCount)} order items`} />
        <KPICard label="Bank received (MP)" value={currency(totals.bankReceived)} color="emerald" sub={`${settlePct}% of gross sale settled`} />
        <KPICard label="Carry forward"      value={currency(totals.pendingNet)}   color="amber"   sub={`${num(totals.pendingCount)} order items awaiting payment`} />
        <KPICard label="MP fees deducted"   value={currency(totals.totalMpFees)}  color="rose"    sub={totals.grossSale > 0 ? `${(totals.totalMpFees/totals.grossSale*100).toFixed(1)}% of gross` : '—'} />
      </div>

      {/* Info note */}
      <div className="flex items-start gap-2 bg-blue-50 border border-blue-200 rounded-lg px-4 py-3 text-xs text-blue-800">
        <svg aria-hidden="true" className="w-4 h-4 shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
        </svg>
        <span>
          This view starts from <strong className="font-medium">your sale data (order date)</strong>. Bank received is what the marketplace settlement reports show for those orders.
          <strong className="font-medium"> Carry forward</strong> is the sales with no settlement yet, leaving out orders cancelled, returned or still in transit
          (estimated net = invoice minus the fees in the order report).
        </span>
      </div>

      {/* Sale-month table */}
      <div className="bg-surface rounded-xl border border-border overflow-hidden">
        <div className="px-5 py-3 border-b border-border flex items-center justify-between">
          <h3 className="text-sm font-semibold text-ink">Sale statement — by order month</h3>
          <span className="text-xs text-secondary">MP fees = fees of settled orders · charged vs rate card is in Payment Check</span>
        </div>
        <div className="overflow-x-auto">
          <table className="finance-table [&_td]:px-3 [&_th]:px-3">
            <thead>
              <tr className="bg-surface-container-low border-b border-border">
                {['Sale month','Orders','Gross sale','Returns','MP fees','Bank received','Carry forward','Settled %'].map(h => (
                  <th key={h} className={`px-4 py-3 text-secondary font-medium whitespace-nowrap ${h==='Sale month'?'text-left':'text-right'}`}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.saleMonth} className="border-b border-border transition-colors hover:bg-surface-container-low/80">
                  <td className="px-4 py-3 font-semibold text-primary whitespace-nowrap">
                    {r.saleMonth}
                    {showFeeAudit && (
                      <Link to={paymentCheckHref(marketplace, { view: 'monthly', month: r.monthKey })} className="block text-2xs font-medium text-secondary hover:text-primary hover:underline">
                        Fee audit
                      </Link>
                    )}
                  </td>
                  <td className="px-4 py-3 text-right text-secondary">
                    {num(r.orderCount)}
                    {r.orderCount > r.settledCount + r.pendingCount && (
                      <div className="text-2xs whitespace-nowrap">{num(r.orderCount - r.settledCount - r.pendingCount)} not payable</div>
                    )}
                  </td>
                  <td className="px-4 py-3 text-right font-medium text-ink">{currencyFull(r.grossSale)}</td>
                  <td className="px-4 py-3 text-right text-rose-600">
                    {r.returnAmount > 0 ? <>−{currencyFull(r.returnAmount)}<div className="text-2xs text-secondary">{num(r.returnCount)} orders</div></> : <span className="text-secondary">—</span>}
                  </td>
                  <td className="px-4 py-3 text-right text-amber-700">
                    {r.totalMpFees > 0 ? <>−{currencyFull(r.totalMpFees)}<div className="text-2xs text-secondary">{r.grossSale>0?(r.totalMpFees/r.grossSale*100).toFixed(1):0}%</div></> : <span className="text-secondary">—</span>}
                  </td>
                  <td className="px-4 py-3 text-right">
                    <span className="font-medium text-emerald-700">{currencyFull(r.bankReceived)}</span>
                    <div className="text-2xs text-secondary">{num(r.settledCount)} orders</div>
                  </td>
                  <td className="px-4 py-3 text-right">
                    {r.pendingCount > 0 ? (
                      <><span className="font-medium text-amber-700">{currencyFull(r.pendingExpectedNet)}</span>
                      <div className="text-2xs text-secondary">{num(r.pendingCount)} orders pending · {currencyFull(r.pendingInvoice)} invoiced</div></>
                    ) : (
                      <span className="text-emerald-700 text-2xs font-medium whitespace-nowrap">✓ Nothing awaited</span>
                    )}
                  </td>
                  <td className="px-4 py-3"><SettlePctBar pct={r.settlementPct} /></td>
                </tr>
              ))}
              <tr className="bg-primary text-white font-medium border-t-2 border-primary">
                <td className="px-4 py-3 text-surface">Total</td>
                <td className="px-4 py-3 text-right text-primary-fixed-dim">{num(totals.orderCount)}</td>
                <td className="px-4 py-3 text-right">{currencyFull(totals.grossSale)}</td>
                <td className="px-4 py-3 text-right text-rose-200">−{currencyFull(totals.returnAmount)}</td>
                <td className="px-4 py-3 text-right text-amber-300">−{currencyFull(totals.totalMpFees)}</td>
                <td className="px-4 py-3 text-right text-emerald-300">{currencyFull(totals.bankReceived)}</td>
                <td className="px-4 py-3 text-right text-amber-300">{currencyFull(totals.pendingNet)}</td>
                <td className="px-4 py-3 text-right text-primary-fixed-dim">{settlePct}%</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      {/* Cash flow collapsible */}
      <div className="bg-surface rounded-xl border border-border overflow-hidden">
        <button
          type="button"
          aria-expanded={showCash}
          aria-controls="cash-receipts-panel"
          onClick={() => setShowCash(v => !v)}
          className="w-full px-5 pt-3.5 pb-1 flex items-center justify-between gap-3 hover:bg-surface-container-low transition-colors"
        >
          <span className="text-sm font-semibold text-ink text-left">Bank receipts by payment month</span>
          <svg aria-hidden="true" className={`w-4 h-4 shrink-0 text-outline transition-transform ${showCash?'rotate-180':''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
          </svg>
        </button>
        <p className="px-5 pb-3.5 text-xs text-secondary">Money received, by payment date (not sale date). Cash in is what order settlements paid after fees and refunds, including any SPF paid on them; ads, storage and other account lines are added to it.</p>
        <div id="cash-receipts-panel">
          {showCash && cashFlow.length > 0 && (
            <div className="border-t border-border overflow-x-auto">
              <table className="finance-table">
                <thead>
                  <tr className="bg-surface-container-low border-b border-border">
                    {['Payment month','Orders settled','Cash in','Ads','Storage','Other','Total received','Fees in cash in','SPF in cash in'].map(h => (
                      <th key={h} className={`px-4 py-2.5 text-secondary font-medium whitespace-nowrap ${h==='Payment month'?'text-left':'text-right'}`}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {cashFlow.map(c => (
                    <tr key={c.paymentMonth} className="hover:bg-surface-container-low/60">
                      <td className="px-4 py-2.5 font-medium text-ink whitespace-nowrap">{c.paymentMonth}</td>
                      <td className="px-4 py-2.5 text-right text-secondary">{c.settledCount}</td>
                      <td className="px-4 py-2.5 text-right text-emerald-700 font-medium">{currencyFull(c.cashIn)}</td>
                      {[c.ads, c.storage, otherCash(c)].map((v, i) => (
                        <td key={i} className="px-4 py-2.5 text-right">{v ? currencyFull(v) : <span className="text-secondary">—</span>}</td>
                      ))}
                      <td className="px-4 py-2.5 text-right font-semibold text-ink">{currencyFull(c.totalReceived)}</td>
                      {[c.cashOut, c.spf].map((v, i) => (
                        <td key={i} className="px-4 py-2.5 text-right text-secondary">{v ? currencyFull(v) : '—'}</td>
                      ))}
                    </tr>
                  ))}
                  <tr className="bg-emerald-50 border-t-2 border-emerald-200 font-medium">
                    <td className="px-4 py-3 text-emerald-800" colSpan={2}>Total cash received</td>
                    {[c => c.cashIn, c => c.ads, c => c.storage, otherCash, c => c.totalReceived, c => c.cashOut, c => c.spf].map((pick, i) => (
                      <td key={i} className="px-4 py-3 text-right text-emerald-800">{currencyFull(cashFlow.reduce((s, c) => s + pick(c), 0))}</td>
                    ))}
                  </tr>
                </tbody>
              </table>
            </div>
          )}
          {showCash && cashFlow.length === 0 && (
            <div className="border-t border-border p-6 text-center text-sm text-secondary">
              No payment date data in settlement sheet
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
// ─────────────────────────────────────────────────────────────────────────────
// TAB 3: Monthly Summary — existing payment-date grouped P&L
// ─────────────────────────────────────────────────────────────────────────────
function SummaryView({ data }) {
  const [selectedMonth, setSelectedMonth] = useState(null);
  const months  = data?.months || [];
  const allData = data?.data   || [];
  const activeMonth = selectedMonth || months[months.length - 1] || null;
  const monthItems  = allData.filter(d => d.month === activeMonth && d.description !== 'NET SETTLED');
  const totalRow    = allData.find(d => d.month === activeMonth && d.description === 'NET SETTLED');
  const saleItem    = monthItems.find(d => d.description.toLowerCase().includes('sale amount'));
  const saleAmt     = saleItem?.net || 0;
  const activeIdx   = months.indexOf(activeMonth);
  const prevMonth   = activeIdx > 0 ? months[activeIdx - 1] : null;
  const prevItems   = prevMonth ? allData.filter(d => d.month === prevMonth && d.description !== 'NET SETTLED') : [];
  const prevMap     = Object.fromEntries(prevItems.map(d => [d.description, d]));
  const deductionItems = monthItems
    .filter(d => d.category !== 'Revenue' && d.category !== 'Total' && d.net !== 0)
    .sort((a,b) => Math.abs(b.net) - Math.abs(a.net));
  const waterfallItems = [
    ...(saleItem ? [{ description: 'Sale Amount', pct: 100, net: saleItem.net, category: 'Revenue' }] : []),
    ...deductionItems.map(d => ({ ...d, pct: saleAmt > 0 ? +((d.net / saleAmt) * 100).toFixed(2) : 0 })),
    ...(totalRow ? [{ description: 'Net Settlement', pct: totalRow.pct, net: totalRow.net, category: 'Total' }] : []),
  ];
  const trendMap = {};
  allData.forEach(d => {
    if (!trendMap[d.month]) trendMap[d.month] = { month: d.month, saleAmt: 0, netSettled: 0, deductions: 0, refunds: 0 };
    if (d.description.toLowerCase().includes('sale amount')) trendMap[d.month].saleAmt = d.net;
    if (d.description === 'NET SETTLED') trendMap[d.month].netSettled = d.net;
    if (d.category === 'Return Cost') trendMap[d.month].refunds += Math.abs(d.net);
    if (['Marketplace Fee','Tax'].includes(d.category)) trendMap[d.month].deductions += Math.abs(d.net);
  });
  const trendData = Object.values(trendMap).sort((a,b) => a.month.localeCompare(b.month));

  return (
    <div className="space-y-6">
      <div className="flex gap-2 flex-wrap">
        {months.map(m => (
          <button key={m} onClick={() => setSelectedMonth(m)}
            className={`px-4 py-2 rounded-lg text-sm font-medium tabular-nums transition-colors ${m===activeMonth?'bg-primary text-white shadow-sm':'bg-surface border border-border text-secondary hover:bg-surface-container-low'}`}
          >{m}</button>
        ))}
      </div>
      {activeMonth && (
        <>
          <div className="text-xs text-secondary tabular-nums">Period: <span className="font-medium text-secondary">{allData.find(d=>d.month===activeMonth)?.period}</span></div>
          <div className="grid grid-cols-2 xl:grid-cols-4 gap-4">
            <KPICard label="Sale amount (MP)"   value={currency(saleAmt)} color="indigo" sub="100%" />
            <KPICard label="Total deductions" value={currency(monthItems.filter(d=>['Marketplace Fee','Tax'].includes(d.category)).reduce((s,d)=>s+Math.abs(d.net),0))} color="rose" sub="—" />
            <KPICard label="Refunds / returns" value={currency(monthItems.filter(d=>d.category==='Return Cost').reduce((s,d)=>s+Math.abs(d.net),0))} color="amber" sub="—" />
            <KPICard label="Net settlement"    value={currency(totalRow?.net||0)} color="emerald" sub={totalRow?`${(+totalRow.pct||0).toFixed(1)}% of sale`:'—'} />
          </div>

          <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
            <div className="bg-surface rounded-xl border border-border p-5">
              <h3 className="text-sm font-semibold text-ink mb-3">% allocation of sale amount</h3>
              <div className="space-y-2.5 max-h-96 overflow-y-auto pr-1">
                {waterfallItems.map((item,i) => {
                  const w   = Math.min(Math.abs(item.pct||0), 100);
                  const pos = (item.net||0) >= 0;
                  const col = CAT_COLOR[item.category] || '#94a3b8';
                  return (
                    <div key={i}>
                      <div className="flex justify-between text-2xs mb-1">
                        <span className="text-secondary font-medium truncate max-w-[200px]">{item.description}</span>
                        <div className="flex items-center gap-3 ml-2 shrink-0">
                          <span className={`font-medium tabular-nums ${pos?'text-emerald-700':'text-rose-600'}`}>{pos?'+':''}{(item.pct||0).toFixed(1)}%</span>
                          <span className="text-secondary w-28 text-right tabular-nums">{currencyFull(item.net||0)}</span>
                        </div>
                      </div>
                      <div className="h-5 bg-surface-container rounded-full overflow-hidden">
                        <div className="h-full rounded-full" style={{width:`${Math.max(w,1)}%`,backgroundColor:col,opacity:pos?0.9:0.7}} />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="bg-surface rounded-xl border border-border p-5">
              <h3 className="text-sm font-semibold text-ink mb-3">Deduction by category</h3>
              {deductionItems.length === 0
                ? <div className="h-72 flex items-center justify-center text-secondary text-sm">No data</div>
                : <ResponsiveContainer width="100%" height={280}>
                    <BarChart data={deductionItems.slice(0,12)} layout="vertical" margin={{top:4,right:16,bottom:4,left:0}}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" horizontal={false} />
                      <XAxis type="number" tickFormatter={v=>currency(Math.abs(v))} tick={{fontSize:10,fill:'#94a3b8'}} axisLine={false} tickLine={false} />
                      <YAxis type="category" dataKey="description" tick={{fontSize:10,fill:'#64748b'}} axisLine={false} tickLine={false} width={140} />
                      <Tooltip formatter={v=>[currencyFull(Math.abs(v)),'Amount']} contentStyle={ttStyle} />
                      <Bar dataKey="net" radius={[0,4,4,0]}>
                        {deductionItems.slice(0,12).map((d,i) => <Cell key={i} fill={CAT_COLOR[d.category]||'#94a3b8'} opacity={0.85} />)}
                      </Bar>
                    </BarChart>
                  </ResponsiveContainer>
              }
            </div>
          </div>

          <div className="bg-surface rounded-xl border border-border overflow-hidden">
            <div className="px-5 py-4 border-b border-border">
              <h3 className="text-sm font-semibold text-ink">Line-wise statement — {activeMonth}</h3>
              <p className="text-xs text-secondary mt-0.5">Grouped by MP payment date</p>
            </div>
            <div className="overflow-x-auto">
              <table className="finance-table">
                <thead>
                  <tr className="bg-surface-container-low border-b border-border">
                    {['Description','Category','Credits','Debits','Net','% of sale'].map(h => (
                      <th key={h} className="text-left px-4 py-3 text-secondary font-medium whitespace-nowrap">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {monthItems.map((item,i) => {
                    const prev    = prevMap[item.description];
                    const pctDiff = prev !== undefined ? item.pct - prev.pct : null;
                    const isHot   = pctDiff !== null && Math.abs(pctDiff) > 1;
                    const isUp    = pctDiff > 0;
                    return (
                      <tr key={i} className={`hover:bg-surface-container-low/60 ${isHot?(isUp?'bg-emerald-50/50':'bg-rose-50/50'):item.description==='Sale Amount'?'bg-primary-container/30':''}`}>
                        <td className="px-4 py-2.5 font-medium text-ink">{item.description}</td>
                        <td className="px-4 py-2.5">
                          <span className="px-2 py-0.5 rounded-full text-2xs font-medium" style={{backgroundColor:CAT_COLOR[item.category]?CAT_COLOR[item.category]+'20':'var(--chart-chip-bg)',color:CAT_COLOR[item.category]||'var(--chart-muted)'}}>
                            {item.category}
                          </span>
                        </td>
                        <td className="px-4 py-2.5 text-emerald-700 font-medium">{item.credits>0?currencyFull(item.credits):<span className="text-secondary">—</span>}</td>
                        <td className="px-4 py-2.5 text-rose-600 font-medium">{item.debits>0?currencyFull(item.debits):<span className="text-secondary">—</span>}</td>
                        <td className="px-4 py-2.5"><span className={`font-semibold ${item.net>=0?'text-emerald-700':'text-rose-600'}`}>{item.net>=0?'+':''}{currencyFull(item.net)}</span></td>
                        <td className="px-4 py-2.5"><PctBar value={item.pct} net={item.net} /></td>
                      </tr>
                    );
                  })}
                  {totalRow && (
                    <tr className="bg-emerald-50 border-t-2 border-emerald-200">
                      <td className="px-4 py-3 font-medium text-emerald-800" colSpan={4}>Net settlement</td>
                      <td className="px-4 py-3 font-semibold text-emerald-800 text-sm">{currencyFull(totalRow.net)}</td>
                      <td className="px-4 py-3 font-medium text-emerald-700">{(+totalRow.pct||0).toFixed(1)}%</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
      {trendData.length > 1 && (
        <div className="bg-surface rounded-xl border border-border p-5">
          <h3 className="text-sm font-semibold text-ink mb-1">Month-over-month trend</h3>
          <ResponsiveContainer width="100%" height={280}>
            <ComposedChart data={trendData} margin={{top:4,right:8,bottom:4,left:0}}>
              <CartesianGrid strokeDasharray="3 3" stroke="#f8fafc" />
              <XAxis dataKey="month" tick={{fontSize:11,fill:'#94a3b8'}} axisLine={false} tickLine={false} />
              <YAxis tickFormatter={v=>currency(v)} tick={{fontSize:10,fill:'#94a3b8'}} axisLine={false} tickLine={false} width={68} />
              <Tooltip formatter={(v,n)=>[currencyFull(v),n]} contentStyle={ttStyle} />
              <Legend wrapperStyle={{fontSize:11,paddingTop:8}} />
              <Bar dataKey="saleAmt"    name="Sale amount"   fill="#902A4A" opacity={0.25} radius={[3,3,0,0]} maxBarSize={40} />
              {/* deductions = Marketplace Fee + Tax rows (TCS, TDS, GST on fees), the same sum as the Total deductions KPI */}
              <Bar dataKey="deductions" name="Fees & taxes"  fill="#f59e0b" opacity={0.8}  radius={[3,3,0,0]} maxBarSize={40} />
              <Bar dataKey="refunds"    name="Refunds"       fill="#f43f5e" opacity={0.75} radius={[3,3,0,0]} maxBarSize={40} />
              <Line type="monotone" dataKey="netSettled" name="Net settlement" stroke="#10b981" strokeWidth={2.5} dot={{r:4,fill:'#10b981'}} />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared helpers
// ─────────────────────────────────────────────────────────────────────────────
function SettlePctBar({ pct }) {
  const p = Math.min(+pct || 0, 100);
  const color = p >= 95 ? '#10b981' : p >= 60 ? '#f59e0b' : '#f43f5e';
  return (
    <div className="w-20">
      <div className="text-2xs font-medium tabular-nums mb-0.5" style={{ color }}>{p}%</div>
      <div className="h-1.5 bg-surface-container-high rounded-full overflow-hidden">
        <div className="h-full rounded-full" style={{ width:`${p}%`, backgroundColor:color }} />
      </div>
    </div>
  );
}

function PctBar({ value, net }) {
  const w = Math.min(Math.abs(value||0), 100);
  const pos = net >= 0;
  return (
    <div className="flex items-center gap-2 min-w-[90px]">
      <div className="flex-1 bg-surface-container rounded-full h-1.5 overflow-hidden">
        <div className="h-full rounded-full" style={{width:`${Math.max(w,1)}%`,backgroundColor:pos?'var(--positive-soft)':'var(--negative-soft)'}} />
      </div>
      <span className={`text-2xs font-medium tabular-nums w-10 text-right ${pos?'text-emerald-700':'text-rose-600'}`}>{pos?'+':''}{(value||0).toFixed(1)}%</span>
    </div>
  );
}
