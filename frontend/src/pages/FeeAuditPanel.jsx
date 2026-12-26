import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useFilters } from '../context/FilterContext';
import { useAuth } from '../context/AuthContext';
import useFetch from '../hooks/useFetch';
import useResettingPage from '../hooks/useResettingPage';
import { fetchMonthlyDetailedReport, fetchRateCardReconcile, updateDisputeStatus } from '../api/client';
import { currencyFull, num } from '../utils/format';
import { hasRole } from '../utils/roles';
import { EXPORT_ROLES, OPS_ROLES } from '../navigation';
import { buildDetailedReportExport } from '../utils/exportXlsx';
import { outstandingHref } from '../utils/outstandingLinks';
import { rateCardConfigHref } from '../utils/rateCardLinks';
import ExportButton from '../components/ExportButton';
import KPICard from '../components/KPICard';
import TabGroup from '../components/TabGroup';
import ReportError from '../components/ReportError';
import { SkeletonKpiGrid, SkeletonTable } from '../components/Skeleton';
import OrderDetailDrawer, { OrderIdCell } from '../components/OrderDetailDrawer';
import ReconciliationView from './ReconciliationView';

// Payment Check's order-grain fee audit (backend/services/feeAudit.js behind
// GET /api/rate-card/reconcile). One request serves the three fee views; the
// parent owns view, month and the issue status filter in the URL
// (?view=&month=&status=).

const PAGE_SIZE = 50;
const RECONCILIATION_TAB = { id: 'reconciliation', label: 'Reconciliation' };
const VIEWS = [
  { id: 'breakdown', label: 'Fee breakdown' },
  { id: 'monthly', label: 'By month' },
  { id: 'issues', label: 'Order issues' },
];
const STATUS_FILTERS = [
  { id: 'issues', label: 'All issues', count: s => s.issueCount },
  { id: 'overcharged', label: 'Overcharged', count: s => s.overchargedCount },
  { id: 'undercharged', label: 'Undercharged', count: s => s.underchargedCount },
  { id: 'no_rule', label: 'No rule', count: s => s.noRuleOrders },
];
const STATUS_STYLES = {
  ok: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  overcharged: 'bg-rose-50 text-rose-700 border-rose-200',
  undercharged: 'bg-amber-50 text-amber-800 border-amber-200',
  no_rule: 'bg-surface-container text-secondary border-border',
};
const STATUS_LABELS = { ok: 'Match', overcharged: 'Overcharged', undercharged: 'Undercharged', no_rule: 'No rule' };
const DISPUTE_STATUSES = ['open', 'raised', 'submitted', 'in_review', 'accepted', 'rejected', 'resolved', 'closed'];
// Brand burgundy first, then its tints; taxes in amber.
const PALETTE = {
  mp: ['#902A4A', '#B8577A', '#6E1F38', '#D98BA6', '#4A1426', '#C46A8C', '#E8B4C6'],
  tax: ['#B45309', '#D97706', '#F59E0B'],
};
const MARKETPLACE_NAMES = { flipkart: 'Flipkart', shopsy: 'Flipkart (Shopsy)', myntra: 'Myntra', meesho: 'Meesho' };
const ACCOUNT_NAMES = { myntra_vb: 'VB', myntra_ej: 'EJ' };
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const monthLabel = key => {
  const [year, month] = String(key || '').split('-').map(Number);
  return MONTH_NAMES[month - 1] ? `${MONTH_NAMES[month - 1]} ${year}` : String(key || '—');
};
const pct = value => `${Number(value || 0).toFixed(1)}%`;
const signed = value => `${value > 0 ? '+' : value < 0 ? '−' : ''}${currencyFull(Math.abs(value || 0))}`;
const sumBy = (rows, key) => rows.reduce((total, row) => total + Number(row[key] || 0), 0);

export function FeeAuditPanel({ marketplace, account = 'all', view: requestedView = 'breakdown', onViewChange, month = '', onMonthChange, status = 'issues', onStatusChange }) {
  const { filters, refreshKey } = useFilters();
  const { user } = useAuth();
  const canDispute = hasRole(user?.role, OPS_ROLES);
  const canExport = hasRole(user?.role, EXPORT_ROLES);
  // The settlement reconciliation is Flipkart's (Shopsy settles through it); it loads itself.
  const hasReconciliation = marketplace === 'flipkart' || marketplace === 'shopsy';
  // Only Flipkart and Shopsy have the tab; elsewhere a ?view=reconciliation link shows the breakdown.
  const view = requestedView === 'reconciliation' && !hasReconciliation ? 'breakdown' : requestedView;
  const reconciling = hasReconciliation && view === 'reconciliation';
  const scope = {
    marketplace,
    sellerAccount: account,
    startDate: filters?.startDate || '',
    endDate: filters?.endDate || '',
    refreshToken: refreshKey || undefined,
  };
  const scopeKey = JSON.stringify({ ...scope, status });
  const [page, setPage] = useResettingPage(scopeKey);
  const [selectedId, setSelectedId] = useState(null);
  const [disputes, setDisputes] = useState({});
  const [disputeError, setDisputeError] = useState('');
  const headingRef = useRef(null);
  const disputeSeq = useRef(new Map());
  const disputeConfirmed = useRef(new Map());
  const disputeConfirmedSeq = useRef(new Map());
  const disputePending = useRef(new Map());

  const { data, loading, stale, error, refetch } = useFetch(
    () => (reconciling ? Promise.resolve(null)
      : fetchRateCardReconcile({ ...scope, status, issuesPage: page, issuesPageSize: PAGE_SIZE })),
    [scopeKey, page, reconciling],
  );

  const name = MARKETPLACE_NAMES[marketplace] || marketplace;
  const scopeLabel = account && account !== 'all' ? `${name} (${ACCOUNT_NAMES[account] || account})` : name;
  const fileLabel = scopeLabel.replace(/[^A-Za-z0-9]+/g, '_').replace(/_+$/, '');
  const summary = data?.summary || {};
  const byMonth = data?.byMonth || [];
  const byFee = data?.byFee || [];

  const setDispute = async (row, issue, value) => {
    if (!value) return;
    const key = `${row.orderItemId}|${issue.key}`;
    const seq = (disputeSeq.current.get(key) || 0) + 1;
    disputeSeq.current.set(key, seq);
    setDisputes(current => ({ ...current, [key]: { value, base: issue.disputeStatus } }));
    setDisputeError('');
    // Saves for one row are serialized: a slow earlier request can never
    // reach the server after (and overwrite) a newer optimistic choice.
    const runSave = async () => {
    try {
      await updateDisputeStatus({
        order_item_id: row.orderItemId,
        fee_type: issue.key,
        expected_amount: issue.expected,
        actual_amount: issue.actual,
        dispute_status: value,
      });
      // The confirmed value only moves forward: an outdated save's late
      // success must not overwrite a newer confirmed status, but an in-order
      // success still counts even while a newer save is in flight.
      if (seq > (disputeConfirmedSeq.current.get(key) || 0)) {
        disputeConfirmedSeq.current.set(key, seq);
        disputeConfirmed.current.set(key, value);
      }
    } catch (err) {
      // A newer save for the same row already landed; its failure is stale
      // and must not roll the newer status back to the old one. The latest
      // save rolls back to the last server-confirmed value, never to an
      // earlier optimistic value the server may not have saved either.
      if (disputeSeq.current.get(key) !== seq) return;
      const confirmed = disputeConfirmed.current.has(key) ? disputeConfirmed.current.get(key) : issue.disputeStatus;
      setDisputes(current => ({ ...current, [key]: { value: confirmed, base: issue.disputeStatus } }));
      setDisputeError(err?.response?.data?.error || err?.message || 'The dispute status could not be saved.');
    }
    };
    const pending = disputePending.current.get(key);
    const task = pending ? pending.then(runSave, runSave) : runSave();
    disputePending.current.set(key, task);
    try { await task; } finally {
      if (disputePending.current.get(key) === task) disputePending.current.delete(key);
    }
  };

  const exportIssues = async () => {
    const full = await fetchRateCardReconcile({ ...scope, status, exportAll: true });
    return buildIssuesExport(full?.issues?.rows || [], full?.summary || summary, fileLabel, status);
  };

  return (
    <section className="space-y-5" aria-labelledby="fee-audit-heading">
      <div className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-border bg-surface-container-low px-4 py-3">
        <div>
          <h2 id="fee-audit-heading" ref={headingRef} tabIndex={-1} className="text-base font-semibold text-ink">
            {scopeLabel} rate card check
          </h2>
          <p className="mt-0.5 text-xs text-secondary">
            {hasReconciliation
              ? 'All of each order’s settlement rows against the rate card, within ±₹2. Fee base: the settled sale price plus offer adjustments.'
              : <>Charged fees on each order&apos;s paid settlement row against the rate card, within ±₹2. Fee base: {marketplace === 'myntra' ? 'the Myntra share amount.' : 'the settled sale price.'}</>}
          </p>
        </div>
        <TabGroup tabs={hasReconciliation ? [RECONCILIATION_TAB, ...VIEWS] : VIEWS} value={view} onChange={onViewChange} label="Fee audit view" />
      </div>

      {!stale && data && data.rulesConfigured === false && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <span><b className="font-medium">Rate card not configured.</b> No {scopeLabel} rule is set up, so every settled order is listed under No rule and nothing is called an overcharge.</span>
          {user?.role === 'admin' && rateCardConfigHref(marketplace, account !== 'all' ? account : '') && (
            <Link to={rateCardConfigHref(marketplace, account !== 'all' ? account : '')} className="rounded-lg border border-amber-300 bg-surface px-3 py-1.5 text-xs font-medium text-amber-900 hover:bg-amber-100">
              Configure rate card
            </Link>
          )}
        </div>
      )}

      {!stale && error && data && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          <span>Showing the last verified report. Refresh failed: {error}</span>
          <button type="button" onClick={refetch} className="rounded-md border border-amber-300 bg-surface px-2.5 py-1 font-medium text-amber-900 hover:bg-amber-100">Retry</button>
        </div>
      )}

      {reconciling ? (
        <ReconciliationView scope={scope} fileLabel={fileLabel} canExport={canExport} onOpen={setSelectedId} />
      ) : error && (!data || stale) ? <ReportError msg={error} onRetry={refetch} focusRef={headingRef} />
        : loading || stale ? <div className="space-y-4"><SkeletonKpiGrid count={4} /><SkeletonTable rows={6} /></div>
        : view === 'monthly' ? (
          <MonthlyView
            byMonth={byMonth}
            byFee={byFee}
            month={month}
            onMonthChange={onMonthChange}
            marketplace={marketplace}
            account={account}
            startDate={scope.startDate}
            endDate={scope.endDate}
            scopeLabel={scopeLabel}
            fileLabel={fileLabel}
            canExport={canExport}
          />
        ) : view === 'issues' ? (
          <IssuesView
            data={data}
            summary={summary}
            status={status}
            onStatusChange={onStatusChange}
            page={page}
            setPage={setPage}
            onOpen={setSelectedId}
            canDispute={canDispute}
            disputes={disputes}
            onDispute={setDispute}
            disputeError={disputeError}
            exportIssues={exportIssues}
          />
        ) : (
          <BreakdownView summary={summary} byFee={byFee} statutoryGst={data?.statutoryGst} />
        )}

      <OrderDetailDrawer orderItemId={selectedId} onClose={() => setSelectedId(null)} />
    </section>
  );
}

function BreakdownView({ summary, byFee, statutoryGst }) {
  const mp = byFee.filter(line => line.group === 'mp');
  const tax = byFee.filter(line => line.group === 'tax');
  const mpCharged = sumBy(mp, 'charged');
  const taxCharged = sumBy(tax, 'charged');
  const composition = byFee.filter(line => line.charged > 0);
  return (
    <div className="space-y-5">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <KPICard label="Settled sale (fee base)" value={currencyFull(summary.saleValue)} sub={`${num(summary.ordersWithSettlement)} orders with a settlement`} />
        <KPICard label="Total deducted" value={currencyFull(summary.totalDeducted)} sub={`${pct(summary.deductionPct)} of fee base`} />
        <KPICard label="MP fees" value={currencyFull(mpCharged)} sub={`${pct(summary.saleValue > 0 ? (mpCharged / summary.saleValue) * 100 : 0)} of fee base`} />
        <KPICard label="Taxes" value={currencyFull(taxCharged)} sub="GST, TCS and TDS" />
        <KPICard label="Net settlement" value={currencyFull(summary.netSettlement)} sub={`${num(summary.returnOrders)} return orders`} />
        <KPICard label="Fee variance" value={signed(summary.feeVariance)} sub={`Expected net ${currencyFull(summary.expectedNet)}`} color={summary.feeVariance > 2 ? 'rose' : 'primary'} />
      </div>

      {composition.length > 0 && (
        <div className="rounded-xl border border-border bg-surface p-5">
          <h3 className="text-sm font-semibold text-ink">Deduction composition</h3>
          <p className="mb-4 text-xs text-secondary">Share of everything deducted from these orders&apos; settlements</p>
          <div className="flex h-6 gap-px overflow-hidden rounded-lg" role="img" aria-label="Deduction composition by fee">
            {composition.map((line, index) => {
              const width = summary.totalDeducted > 0 ? (line.charged / summary.totalDeducted) * 100 : 0;
              if (width < 0.5) return null;
              const colors = PALETTE[line.group] || PALETTE.mp;
              return <div key={line.key} title={`${line.label}: ${currencyFull(line.charged)}`} className="h-full" style={{ width: `${width}%`, backgroundColor: colors[index % colors.length] }} />;
            })}
          </div>
          <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-2">
            {composition.map((line, index) => {
              const colors = PALETTE[line.group] || PALETTE.mp;
              return (
                <li key={line.key} className="flex items-center gap-1.5 text-2xs text-secondary">
                  <span className="inline-block h-2.5 w-2.5 shrink-0 rounded-sm" style={{ backgroundColor: colors[index % colors.length] }} aria-hidden="true" />
                  {line.label}
                  <span className="tabular-nums text-secondary">{pct(line.pctOfTotal)}</span>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <FeeLineTable title="Marketplace fees" lines={mp} />
      <FeeLineTable title="Taxes and statutory deductions" lines={tax} statutoryGst={statutoryGst} />
    </div>
  );
}

function FeeLineTable({ title, lines, statutoryGst }) {
  if (!lines.length) return null;
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-surface">
      <div className="border-b border-border px-5 py-3">
        <h3 className="text-sm font-semibold text-ink">{title}</h3>
        <p className="text-xs text-secondary">Charged covers every order with a settlement; expected and variance cover orders the rate card could check.</p>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-xs tabular-nums">
          <thead className="bg-surface-container-low text-secondary">
            <tr>
              {['Fee', 'Charged', '% of fee base', 'Expected', 'Charged on checked orders', 'Variance', 'Coverage'].map(label => (
                <th key={label} scope="col" className={`px-4 py-2.5 font-medium ${label === 'Fee' ? 'text-left' : 'text-right'}`}>{label}</th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {lines.map(line => (
              <tr key={line.key}>
                <th scope="row" className="px-4 py-2.5 text-left font-medium text-ink">{line.label}</th>
                <td className="px-4 py-2.5 text-right text-ink">{currencyFull(line.charged)}</td>
                <td className="px-4 py-2.5 text-right text-secondary">{pct(line.pctOfSales)}</td>
                {line.compared ? (
                  <>
                    <td className="px-4 py-2.5 text-right text-secondary">{currencyFull(line.expected)}</td>
                    <td className="px-4 py-2.5 text-right text-secondary">{currencyFull(line.chargedCompared)}</td>
                    <td className={`px-4 py-2.5 text-right font-semibold ${line.variance > 2 ? 'text-rose-700' : line.variance < -2 ? 'text-amber-800' : 'text-secondary'}`}>{signed(line.variance)}</td>
                    <td className="px-4 py-2.5 text-right text-secondary">{pct(line.coveragePct)}</td>
                  </>
                ) : (
                  <td colSpan={4} className="px-4 py-2.5 text-right text-secondary">Charged only: no comparable rate-card rule</td>
                )}
              </tr>
            ))}
            {statutoryGst && (
              <tr className="bg-surface-container-low/60">
                <th scope="row" className="px-4 py-2.5 text-left font-medium text-ink">{statutoryGst.label}</th>
                <td className="px-4 py-2.5 text-right text-ink">{currencyFull(statutoryGst.charged)}</td>
                <td className="px-4 py-2.5" />
                <td className="px-4 py-2.5 text-right text-secondary">{currencyFull(statutoryGst.expected)}</td>
                <td className="px-4 py-2.5" />
                <td className="px-4 py-2.5 text-right font-semibold text-secondary">{signed(statutoryGst.variance)}</td>
                <td className="px-4 py-2.5" />
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function MonthlyView({ byMonth, byFee, month, onMonthChange, marketplace, account, startDate, endDate, scopeLabel, fileLabel, canExport }) {
  const selected = month ? byMonth.find(row => row.month === month) : null;
  // A ?month= deep link (Statements ignore the date filter) can name a month
  // outside the selected dates: say so rather than show every month's totals.
  const missingMonth = Boolean(month) && !selected;
  const rows = selected ? [selected] : missingMonth ? [] : byMonth;
  const totals = {
    saleValue: sumBy(rows, 'saleValue'),
    invoiceValue: sumBy(rows, 'invoiceValue'),
    netSettled: sumBy(rows, 'netSettled'),
    totalDeducted: sumBy(rows, 'totalDeducted'),
    feeVariance: sumBy(rows, 'feeVariance'),
    returnAmount: sumBy(rows, 'returnAmount'),
    returnOrders: sumBy(rows, 'returnOrders'),
    settledOrders: sumBy(rows, 'settledOrders'),
  };
  const outstanding = marketplace === 'myntra' && account !== 'all'
    ? outstandingHref({ marketplace: account })
    : outstandingHref({ marketplace }, { account });
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2" role="group" aria-label="Order month">
          <MonthChip pressed={!month} onClick={() => onMonthChange('')}>All months</MonthChip>
          {byMonth.map(row => (
            <MonthChip key={row.month} pressed={row.month === month} onClick={() => onMonthChange(row.month)}>{monthLabel(row.month)}</MonthChip>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ExportButton label="Export month" disabled={!rows.length} buildExport={() => buildMonthExport(rows, byFee, fileLabel, month)} />
          {canExport && (
            <ExportButton
              label="Detailed monthly report"
              disabled={!selected}
              buildExport={async () => {
                const res = await fetchMonthlyDetailedReport(month, marketplace, account, { startDate, endDate });
                return buildDetailedReportExport(res.data || [], month, fileLabel);
              }}
            />
          )}
        </div>
      </div>

      {missingMonth ? (
        <p role="status" className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          No {scopeLabel} orders in {monthLabel(month)} within the selected dates. Choose a listed month or widen the date range.
        </p>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <KPICard label="Settled sale (fee base)" value={currencyFull(totals.saleValue)} sub={`Gross invoice ${currencyFull(totals.invoiceValue)}`} />
          <KPICard label="Net settled" value={currencyFull(totals.netSettled)} sub={`${num(totals.settledOrders)} settled orders`} />
          <KPICard label="Deductions" value={currencyFull(totals.totalDeducted)} sub={`Effective rate ${pct(totals.saleValue > 0 ? (totals.totalDeducted / totals.saleValue) * 100 : 0)}`} />
          <KPICard label="Fee variance" value={signed(totals.feeVariance)} sub={`Returns ${currencyFull(totals.returnAmount)} on ${num(totals.returnOrders)} orders`} color={totals.feeVariance > 2 ? 'rose' : 'primary'} />
        </div>
      )}

      <div className="overflow-hidden rounded-xl border border-border bg-surface">
        <div className="border-b border-border px-5 py-3">
          <h3 className="text-sm font-semibold text-ink">{scopeLabel} by order month</h3>
          <p className="text-xs text-secondary">Expected net = net settled + fee variance (overcharges the marketplace would refund).</p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[1100px] text-xs tabular-nums">
            <thead className="bg-surface-container-low text-secondary">
              <tr>
                {['Month', 'Orders', 'Settled', 'Checked', 'Issues', 'Returns', 'Return amount', 'Settled sale (fee base)', 'Gross invoice', 'Net settled', 'Deducted', 'Fee variance', 'Expected net', 'Effective rate'].map(label => (
                  <th key={label} scope="col" className={`px-3 py-2.5 font-medium ${label === 'Month' ? 'text-left' : 'text-right'}`}>{label}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rows.map(row => (
                <tr key={row.month} className={row.month === month ? 'bg-primary-container/30' : ''}>
                  <th scope="row" className="px-3 py-2 text-left font-medium text-ink">{monthLabel(row.month)}</th>
                  <td className="px-3 py-2 text-right">{num(row.orders)}</td>
                  <td className="px-3 py-2 text-right">{num(row.settledOrders)}</td>
                  <td className="px-3 py-2 text-right">{num(row.checkedOrders)}</td>
                  <td className="px-3 py-2 text-right">{num(row.issueCount)}</td>
                  <td className="px-3 py-2 text-right">{num(row.returnOrders)}</td>
                  <td className="px-3 py-2 text-right">{currencyFull(row.returnAmount)}</td>
                  <td className="px-3 py-2 text-right">{currencyFull(row.saleValue)}</td>
                  <td className="px-3 py-2 text-right text-secondary">{currencyFull(row.invoiceValue)}</td>
                  <td className="px-3 py-2 text-right">{currencyFull(row.netSettled)}</td>
                  <td className="px-3 py-2 text-right">{currencyFull(row.totalDeducted)}</td>
                  <td className={`px-3 py-2 text-right font-semibold ${row.feeVariance > 2 ? 'text-rose-700' : 'text-secondary'}`}>{signed(row.feeVariance)}</td>
                  <td className="px-3 py-2 text-right">{currencyFull(row.expectedNet)}</td>
                  <td className="px-3 py-2 text-right">{pct(row.effectiveRatePct)}</td>
                </tr>
              ))}
            </tbody>
            {rows.length > 0 && (
              <tfoot className="border-t border-border bg-surface-container-low font-medium text-ink">
                <tr>
                  <th scope="row" className="px-3 py-2 text-left">Total</th>
                  <td className="px-3 py-2 text-right">{num(sumBy(rows, 'orders'))}</td>
                  <td className="px-3 py-2 text-right">{num(sumBy(rows, 'settledOrders'))}</td>
                  <td className="px-3 py-2 text-right">{num(sumBy(rows, 'checkedOrders'))}</td>
                  <td className="px-3 py-2 text-right">{num(sumBy(rows, 'issueCount'))}</td>
                  <td className="px-3 py-2 text-right">{num(sumBy(rows, 'returnOrders'))}</td>
                  <td className="px-3 py-2 text-right">{currencyFull(sumBy(rows, 'returnAmount'))}</td>
                  <td className="px-3 py-2 text-right">{currencyFull(sumBy(rows, 'saleValue'))}</td>
                  <td className="px-3 py-2 text-right">{currencyFull(sumBy(rows, 'invoiceValue'))}</td>
                  <td className="px-3 py-2 text-right">{currencyFull(sumBy(rows, 'netSettled'))}</td>
                  <td className="px-3 py-2 text-right" data-testid="monthly-total-deducted">{currencyFull(sumBy(rows, 'totalDeducted'))}</td>
                  <td className="px-3 py-2 text-right">{signed(sumBy(rows, 'feeVariance'))}</td>
                  <td className="px-3 py-2 text-right">{currencyFull(sumBy(rows, 'expectedNet'))}</td>
                  <td className="px-3 py-2" />
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </div>

      <p className="text-xs text-secondary">
        Payments still due carry forward in{' '}
        <Link to={outstanding} className="font-medium text-primary hover:underline">Outstanding Payments</Link>.
        SPF claims, storage and ads are not order fees: SPF is in{' '}
        <Link to="/cash-flow" className="font-medium text-primary hover:underline">Cash Flow</Link>, storage and ads in{' '}
        <Link to="/statement" className="font-medium text-primary hover:underline">Statements</Link> (Bank receipts by payment month).
      </p>
    </div>
  );
}

function MonthChip({ pressed, onClick, children }) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={`rounded-full border px-3 py-1 text-xs font-medium tabular-nums transition-colors focus-visible:ring-2 focus-visible:ring-primary/40 ${pressed ? 'border-primary bg-primary text-on-primary' : 'border-border bg-surface text-secondary hover:text-ink'}`}
    >
      {children}
    </button>
  );
}

// A local dispute choice overrides the API value only while the API still
// reports the status the choice was made against; once fresh data carries
// a different status (another operator saved meanwhile), the server wins.
function disputeDisplayValue(disputes, row, issue) {
  const local = disputes[`${row.orderItemId}|${issue.key}`];
  return local && local.value && local.base === issue.disputeStatus ? local.value : issue.disputeStatus;
}

function IssuesView({ data, summary, status, onStatusChange, page, setPage, onOpen, canDispute, disputes, onDispute, disputeError, exportIssues }) {
  const issues = data?.issues || { rows: [], total: 0 };
  const pages = Math.max(1, Math.ceil((issues.total || 0) / PAGE_SIZE));
  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <KPICard label="Orders checked" value={num(summary.checkedOrders)} sub={`of ${num(summary.settledOrders)} settled · ${num(summary.noRuleOrders)} without a rule`} />
        <KPICard label="Discrepancies" value={num(summary.issueCount)} sub={`${pct(summary.issuePct)} of checked`} color={summary.issueCount > 0 ? 'rose' : 'emerald'} />
        <KPICard label="Total overcharged" value={currencyFull(summary.totalOvercharged)} sub={`${num(summary.overchargedCount)} orders`} color="rose" />
        <KPICard label="Total undercharged" value={currencyFull(summary.totalUndercharged)} sub={`${num(summary.underchargedCount)} orders`} color="amber" />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2" role="group" aria-label="Issue status">
          {STATUS_FILTERS.map(filter => (
            <button
              key={filter.id}
              type="button"
              aria-pressed={status === filter.id}
              onClick={() => onStatusChange(filter.id)}
              className={`rounded-lg border px-3 py-1.5 text-xs font-medium tabular-nums transition-colors ${status === filter.id ? 'border-primary bg-primary text-on-primary' : 'border-border bg-surface text-secondary hover:bg-surface-container-low'}`}
            >
              {filter.label} ({num(filter.count(summary))})
            </button>
          ))}
        </div>
        <ExportButton label="Export issues" disabled={!issues.total} buildExport={exportIssues} />
      </div>

      {disputeError && <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">{disputeError}</p>}

      <div className="overflow-hidden rounded-xl border border-border bg-surface">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3">
          <p className="text-xs text-secondary tabular-nums">{num(issues.total)} orders · largest discrepancy first</p>
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page <= 1} className="rounded-lg border border-border px-3 py-1.5 text-xs text-secondary hover:bg-surface-container-low disabled:opacity-40">Previous</button>
            <span className="text-xs tabular-nums text-secondary">Page {page} of {pages}</span>
            <button type="button" onClick={() => setPage(p => p + 1)} disabled={page >= pages} className="rounded-lg border border-border px-3 py-1.5 text-xs text-secondary hover:bg-surface-container-low disabled:opacity-40">Next</button>
          </div>
        </div>
        {!issues.rows?.length ? (
          <div className="p-10 text-center text-sm text-secondary">
            {data?.rulesConfigured === false
              ? 'No rate card rules, so no order can be checked yet.'
              : status === 'no_rule'
                ? 'Every settled order matched a rate-card rule.'
                : status === 'overcharged'
                  ? `No overcharged orders among ${num(summary.checkedOrders)} checked orders.`
                  : status === 'undercharged'
                    ? `No undercharged orders among ${num(summary.checkedOrders)} checked orders.`
                    : `No discrepancies above ±₹2 among ${num(summary.checkedOrders)} checked orders.`}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1150px] text-xs tabular-nums">
              <thead className="bg-surface-container-low text-secondary">
                <tr>
                  {['Order ID', 'Date', 'Category', 'Invoice amount', 'Sale price (fee base)', 'Status', 'Fee', 'Expected', 'Charged', 'Difference', 'Dispute'].map(label => (
                    <th key={label} scope="col" className={`whitespace-nowrap px-3 py-2.5 font-medium ${['Invoice amount', 'Sale price (fee base)', 'Expected', 'Charged', 'Difference'].includes(label) ? 'text-right' : 'text-left'}`}>{label}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {issues.rows.map(row => {
                  const lines = row.issues?.length ? row.issues : [null];
                  return lines.map((issue, index) => (
                    <tr key={`${row.orderItemId}-${issue?.key || 'none'}`} className="align-top">
                      {index === 0 && (
                        <>
                          <td className="px-3 py-2" rowSpan={lines.length}><OrderIdCell id={row.orderItemId} onOpen={onOpen} /></td>
                          <td className="whitespace-nowrap px-3 py-2 text-secondary" rowSpan={lines.length}>{row.orderDate || '—'}</td>
                          <td className="px-3 py-2" rowSpan={lines.length}>
                            <span className="text-ink">{row.masterCategory || 'Uncategorized'}</span>
                            <span className="block text-2xs text-secondary">Rate card: {row.rateCategoryKey || 'none'}</span>
                          </td>
                          <td className="px-3 py-2 text-right text-secondary" rowSpan={lines.length}>{currencyFull(row.invoiceAmount)}</td>
                          <td className="px-3 py-2 text-right text-ink" rowSpan={lines.length}>
                            {currencyFull(row.feeBase)}
                            {row.quantity > 1 && <span className="block text-2xs text-secondary">{row.quantity} units</span>}
                          </td>
                          <td className="px-3 py-2" rowSpan={lines.length}>
                            <span className={`rounded-full border px-2 py-0.5 text-2xs font-medium ${STATUS_STYLES[row.status] || STATUS_STYLES.no_rule}`}>{STATUS_LABELS[row.status] || row.status}</span>
                          </td>
                        </>
                      )}
                      {issue ? (
                        <>
                          <td className="px-3 py-2 font-medium text-ink">{issue.fee}</td>
                          <td className="px-3 py-2 text-right text-secondary">{currencyFull(issue.expected)}</td>
                          <td className="px-3 py-2 text-right text-secondary">{currencyFull(issue.actual)}</td>
                          <td className={`px-3 py-2 text-right font-semibold ${issue.overcharged ? 'text-rose-700' : 'text-amber-800'}`}>{signed(issue.diff)}</td>
                          <td className="px-3 py-2">
                            <DisputeCell row={row} issue={issue} canDispute={canDispute} value={disputeDisplayValue(disputes, row, issue)} onDispute={onDispute} />
                          </td>
                        </>
                      ) : (
                        <td colSpan={5} className="px-3 py-2 text-secondary">No rate-card rule matched this order&apos;s category and price.</td>
                      )}
                    </tr>
                  ));
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

function DisputeCell({ row, issue, canDispute, value, onDispute }) {
  const label = value ? value.replace(/_/g, ' ') : 'Not disputed';
  if (!canDispute) {
    return <span className="rounded-full border border-border bg-surface-container px-2 py-0.5 text-2xs font-medium capitalize text-secondary">{label}</span>;
  }
  return (
    <select
      aria-label={`Dispute status for ${issue.fee} on ${row.orderItemId}`}
      value={value || ''}
      onChange={event => onDispute(row, issue, event.target.value)}
      className="rounded-md border border-border bg-surface px-2 py-1 text-xs capitalize text-ink focus:border-primary"
    >
      <option value="" disabled>Not disputed</option>
      {DISPUTE_STATUSES.map(option => <option key={option} value={option}>{option.replace(/_/g, ' ')}</option>)}
    </select>
  );
}

function buildIssuesExport(rows, summary, fileLabel, status) {
  const headers = ['Order ID', 'Date', 'Master category', 'Rate-card category', 'Invoice amount (Rs)', 'Sale price / fee base (Rs)', 'Quantity', 'Status', 'Fee', 'Expected (Rs)', 'Charged (Rs)', 'Difference (Rs)', 'Dispute'];
  const lines = rows.flatMap(row => (row.issues?.length ? row.issues : [null]).map(issue => [
    row.orderItemId, row.orderDate, row.masterCategory || '', row.rateCategoryKey || '', row.invoiceAmount, row.feeBase,
    row.quantity, STATUS_LABELS[row.status] || row.status,
    issue?.fee || 'No rule', issue?.expected ?? '', issue?.actual ?? '', issue?.diff ?? '', issue?.disputeStatus || '',
  ]));
  return {
    filename: `${fileLabel}_Fee_Audit_${status}_${new Date().toISOString().slice(0, 10)}`,
    sheets: [
      {
        sheetName: 'Summary',
        headers: ['Metric', 'Value'],
        rows: [
          ['Orders checked', summary.checkedOrders || 0],
          ['Orders without a rule', summary.noRuleOrders || 0],
          ['Discrepancies', summary.issueCount || 0],
          ['Overcharged orders', summary.overchargedCount || 0],
          ['Total overcharged (Rs)', summary.totalOvercharged || 0],
          ['Undercharged orders', summary.underchargedCount || 0],
          ['Total undercharged (Rs)', summary.totalUndercharged || 0],
        ],
        colWidths: [28, 18],
      },
      { sheetName: 'Order issues', headers, rows: lines, colWidths: [22, 12, 22, 22, 16, 18, 9, 14, 16, 14, 14, 14, 14] },
    ],
  };
}

function buildMonthExport(rows, byFee, fileLabel, month) {
  return {
    filename: `${fileLabel}_Fee_Audit_${month || 'all_months'}_${new Date().toISOString().slice(0, 10)}`,
    sheets: [
      {
        sheetName: 'By month',
        headers: ['Month', 'Orders', 'Settled orders', 'Checked orders', 'Issues', 'Return orders', 'Return amount (Rs)', 'Settled sale / fee base (Rs)', 'Gross invoice (Rs)', 'Net settled (Rs)', 'Deducted (Rs)', 'Fee variance (Rs)', 'Expected net (Rs)', 'Effective rate %'],
        rows: rows.map(row => [row.month, row.orders, row.settledOrders, row.checkedOrders, row.issueCount, row.returnOrders, row.returnAmount, row.saleValue, row.invoiceValue, row.netSettled, row.totalDeducted, row.feeVariance, row.expectedNet, row.effectiveRatePct]),
        colWidths: [10, 9, 14, 14, 9, 13, 16, 22, 16, 16, 14, 16, 16, 14],
      },
      {
        sheetName: 'Fee lines (date range)',
        headers: ['Fee', 'Charged (Rs)', 'Expected (Rs)', 'Variance (Rs)', 'Coverage %'],
        rows: byFee.map(line => [line.label, line.charged, line.expected ?? '', line.variance ?? '', line.coveragePct ?? '']),
        colWidths: [44, 16, 16, 16, 12],
      },
    ],
  };
}
