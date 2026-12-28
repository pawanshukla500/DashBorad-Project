import { Fragment, useState } from 'react';
import useFetch from '../hooks/useFetch';
import useResettingPage from '../hooks/useResettingPage';
import { fetchRateCardReconcile } from '../api/client';
import { num } from '../utils/format';
import ExportButton from '../components/ExportButton';
import ReportRegion from '../components/ReportRegion';
import { SkeletonTable } from '../components/Skeleton';
import { OrderIdCell } from '../components/OrderDetailDrawer';
// One sign and colour rule with the order drawer: money in +, deductions −.
import { moneyTone, signedMoney } from '../components/OrderStatement';

// Flipkart expected vs actual settlement (backend/services/flipkartReco.js).
// The summary and the order rows come from one response, so they always agree.

const PAGE_SIZE = 50;
const STATUSES = {
  matched: ['Matched', 'bg-emerald-50 text-emerald-700 border-emerald-200'],
  short_paid: ['Short paid', 'bg-rose-50 text-rose-700 border-rose-200'],
  excess_paid: ['Excess received', 'bg-amber-50 text-amber-800 border-amber-200'],
  line_mismatch: ['Line mismatch', 'bg-amber-50 text-amber-800 border-amber-200'],
  partial: ['Partially settled', 'bg-amber-50 text-amber-800 border-amber-200'],
  pending: ['Pending settlement', 'bg-surface-container text-secondary border-border'],
  no_rate_card: ['Rate card missing', 'bg-surface-container text-secondary border-border'],
};
const FILTERS = [
  ['settled', 'All settled'],
  ['mismatch', 'Mismatched'],
  ...Object.entries(STATUSES).map(([id, [label]]) => [id, label]),
];
const COUNTED = {
  settled: id => id !== 'pending',
  mismatch: id => ['short_paid', 'excess_paid', 'line_mismatch', 'partial'].includes(id),
};

const pad = value => String(value).padStart(2, '0');
const isoDay = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
/** A whole history is too heavy to reconcile at once: with no dates picked, show last month. */
export function lastMonth(today = new Date()) {
  return {
    startDate: isoDay(new Date(today.getFullYear(), today.getMonth() - 1, 1)),
    endDate: isoDay(new Date(today.getFullYear(), today.getMonth(), 0)),
  };
}

const TOTAL_ROWS = new Set(['net_sales', 'net_settlement']);

function ParticularsTable({ rows, caption }) {
  return (
    <table className="w-full text-xs tabular-nums">
      <caption className="sr-only">{caption}</caption>
      <thead className="bg-surface-container-low text-secondary">
        <tr>
          {['Particulars', 'Expected', 'Actual', 'Difference'].map((label, index) => (
            <th key={label} scope="col" className={`px-4 py-2 font-medium ${index ? 'text-right' : 'text-left'}`}>{label}</th>
          ))}
        </tr>
      </thead>
      <tbody className="divide-y divide-border">
        {rows.map(row => (
          <tr key={row.key} className={TOTAL_ROWS.has(row.key) ? 'bg-surface-container-low/60 font-semibold' : ''}>
            <th scope="row" className={`px-4 py-2 text-left text-ink ${TOTAL_ROWS.has(row.key) ? 'font-semibold' : 'font-medium'}`}>{row.label}</th>
            <td className={`whitespace-nowrap px-4 py-2 text-right ${moneyTone(row.expected)}`}>{signedMoney(row.expected)}</td>
            <td className={`whitespace-nowrap px-4 py-2 text-right ${moneyTone(row.actual)}`}>{signedMoney(row.actual)}</td>
            <td className={`whitespace-nowrap px-4 py-2 text-right ${moneyTone(row.difference)}`}>{signedMoney(row.difference)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** One order's lines in the summary's order and labels. */
const orderParticulars = (order, particulars) => particulars.map(({ key, label }) => {
  const line = order.lines[key];
  return { key, label, expected: line.expected, actual: line.actual, difference: Math.round((line.actual - line.expected) * 100) / 100 };
});

const feesOf = (order, column) => Math.round(Object.entries(order.lines)
  .filter(([key]) => !['gross_sales', 'sales_returns', 'net_sales', 'claims', 'net_settlement'].includes(key))
  .reduce((total, [, line]) => total + line[column], 0) * 100) / 100;

export function buildReconciliationExport(data, fileLabel, status) {
  const { particulars, orders } = data;
  return {
    filename: `${fileLabel}_Reconciliation_${status}_${isoDay(new Date())}`,
    sheets: [
      {
        sheetName: 'Summary',
        headers: ['Particulars', 'Expected (Rs)', 'Actual (Rs)', 'Difference (Rs)'],
        rows: particulars.map(row => [row.label, row.expected, row.actual, row.difference]),
        colWidths: [34, 16, 16, 16],
      },
      {
        sheetName: 'Orders',
        headers: ['Order ID', 'Order item ID', 'SKU', 'Order date', 'Order status', 'Reconciliation status', 'Reason',
          ...particulars.flatMap(({ label }) => [`${label} expected`, `${label} actual`, `${label} difference`])],
        rows: orders.rows.map(order => [
          order.orderId, order.orderItemId, order.sku || '', order.orderDate, order.orderStatus,
          STATUSES[order.status]?.[0] || order.status, order.reason,
          ...orderParticulars(order, particulars).flatMap(row => [row.expected, row.actual, row.difference]),
        ]),
        colWidths: [22, 20, 26, 12, 18, 18, 60],
      },
    ],
  };
}

export default function ReconciliationView({ scope, fileLabel, canExport, onOpen }) {
  const [status, setStatus] = useState('settled');
  const [draft, setDraft] = useState('');
  const [orderId, setOrderId] = useState('');
  const [openId, setOpenId] = useState(null);
  const dated = scope.startDate || scope.endDate;
  const period = dated ? { startDate: scope.startDate, endDate: scope.endDate } : lastMonth();
  const request = {
    ...scope,
    ...period,
    view: 'reconciliation',
    // A searched order shows whatever its status is.
    recoStatus: orderId ? 'all' : status,
    orderId,
  };
  const requestKey = JSON.stringify(request);
  const [page, setPage] = useResettingPage(requestKey);
  const report = useFetch(
    () => fetchRateCardReconcile({ ...request, issuesPage: page, issuesPageSize: PAGE_SIZE }),
    [requestKey, page],
  );
  const { data, stale } = report;

  const search = event => {
    event.preventDefault();
    setOrderId(draft.trim());
    setOpenId(null);
  };
  const counts = data?.counts || {};
  const countFor = id => Object.entries(counts)
    .reduce((total, [key, count]) => total + ((COUNTED[id] ? COUNTED[id](key) : key === id) ? count : 0), 0);
  const orders = data?.orders || { rows: [], total: 0 };
  const pages = Math.max(1, Math.ceil(orders.total / PAGE_SIZE));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <p className="text-xs text-secondary">
          {orderId ? `Order ${orderId}, any date.` : `Orders dated ${period.startDate || 'the start'} to ${period.endDate || 'today'}${dated ? '' : ' (last month; pick dates in the filter bar to change)'}.`}
          {' '}Deductions are negative. Difference is actual − expected: negative means short paid.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <form onSubmit={search} role="search" className="flex items-center gap-2">
            <label className="sr-only" htmlFor="reco-order-search">Order ID or order item ID</label>
            <input
              id="reco-order-search"
              type="search"
              value={draft}
              onChange={event => { setDraft(event.target.value); if (!event.target.value) setOrderId(''); }}
              placeholder="Order ID or item ID"
              className="w-60 rounded-lg border border-border bg-surface px-3 py-1.5 text-xs text-ink focus:border-primary"
            />
            <button type="submit" className="rounded-lg border border-border bg-surface px-3 py-1.5 text-xs font-medium text-secondary hover:bg-surface-container-low">Find</button>
          </form>
          {canExport && (
            <ExportButton
              label="Export reconciliation"
              disabled={!orders.total}
              buildExport={async () => buildReconciliationExport(
                await fetchRateCardReconcile({ ...request, exportAll: true }), fileLabel, request.recoStatus)}
            />
          )}
        </div>
      </div>

      {!orderId && (
        <div className="flex flex-wrap gap-2" role="group" aria-label="Reconciliation status">
          {FILTERS.map(([id, label]) => (
            <button
              key={id}
              type="button"
              aria-pressed={status === id}
              onClick={() => { setStatus(id); setOpenId(null); }}
              className={`rounded-lg border px-3 py-1.5 text-xs font-medium tabular-nums transition-colors ${status === id ? 'border-primary bg-primary text-on-primary' : 'border-border bg-surface text-secondary hover:bg-surface-container-low'}`}
            >
              {label}{data && !stale ? ` (${num(countFor(id))})` : ''}
            </button>
          ))}
        </div>
      )}

      <ReportRegion label="Reconciliation report" report={report} className="space-y-4">{current => (
        !current ? <SkeletonTable rows={10} />
        : !orders.total ? (
          <p className="rounded-xl border border-border bg-surface p-10 text-center text-sm text-secondary">
            {orderId ? `No order matches ${orderId}.` : 'No orders with this status in these dates.'}
          </p>
        ) : (
          <>
            <div className="max-w-3xl overflow-x-auto rounded-xl border border-border bg-surface">
              <div className="border-b border-border px-4 py-3">
                <h3 className="text-sm font-semibold text-ink">Reconciliation summary</h3>
                <p className="text-xs text-secondary">Total of all {num(orders.total)} matching order items, across every page</p>
              </div>
              <ParticularsTable rows={data.particulars} caption="Reconciliation summary" />
            </div>

            <div className="overflow-hidden rounded-xl border border-border bg-surface">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
                <h3 className="text-sm font-semibold text-ink">Order-wise reconciliation <span className="font-medium text-secondary">· largest difference first</span></h3>
                <div className="flex items-center gap-2">
                  <button type="button" onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page <= 1} className="rounded-lg border border-border px-3 py-1.5 text-xs text-secondary hover:bg-surface-container-low disabled:opacity-40">Previous</button>
                  <span className="text-xs tabular-nums text-secondary">Page {page} of {pages}</span>
                  <button type="button" onClick={() => setPage(p => p + 1)} disabled={page >= pages} className="rounded-lg border border-border px-3 py-1.5 text-xs text-secondary hover:bg-surface-container-low disabled:opacity-40">Next</button>
                </div>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[1200px] text-xs tabular-nums">
                  <thead className="bg-surface-container-low text-secondary">
                    <tr>
                      {['Order ID / item ID', 'SKU', 'Order status', 'Sale', 'Return', 'Fees & taxes', 'Expected', 'Actual', 'Difference', 'Status', 'Reason for mismatch'].map(label => (
                        <th key={label} scope="col" className={`whitespace-nowrap px-3 py-2.5 font-medium ${['Sale', 'Return', 'Fees & taxes', 'Expected', 'Actual', 'Difference'].includes(label) ? 'text-right' : 'text-left'}`}>{label}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {orders.rows.map(order => {
                      const open = openId === order.orderItemId || Boolean(orderId);
                      const [label, style] = STATUSES[order.status] || [order.status, STATUSES.pending[1]];
                      return (
                        <Fragment key={order.orderItemId}>
                          <tr className="align-top">
                            <td className="px-3 py-2">
                              <OrderIdCell id={order.orderItemId} onOpen={onOpen} />
                              <span className="block font-mono text-2xs text-secondary">{order.orderId}</span>
                              {!orderId && (
                                <button type="button" aria-expanded={open} onClick={() => setOpenId(open ? null : order.orderItemId)} className="text-2xs font-medium text-primary hover:underline">
                                  {open ? 'Hide breakdown' : 'Fee breakdown'}
                                </button>
                              )}
                            </td>
                            <td className="px-3 py-2 text-ink">{order.sku || '—'}</td>
                            <td className="whitespace-nowrap px-3 py-2 text-ink">{order.orderStatus}</td>
                            <td className={`whitespace-nowrap px-3 py-2 text-right ${moneyTone(order.lines.gross_sales.actual || order.lines.gross_sales.expected)}`}>{signedMoney(order.lines.gross_sales.actual || order.lines.gross_sales.expected)}</td>
                            <td className={`whitespace-nowrap px-3 py-2 text-right ${moneyTone(order.lines.sales_returns.actual)}`}>{signedMoney(order.lines.sales_returns.actual)}</td>
                            <td className={`whitespace-nowrap px-3 py-2 text-right ${moneyTone(feesOf(order, 'actual'))}`}>{signedMoney(feesOf(order, 'actual'))}</td>
                            <td className={`whitespace-nowrap px-3 py-2 text-right ${moneyTone(order.expectedNet)}`}>{signedMoney(order.expectedNet)}</td>
                            <td className={`whitespace-nowrap px-3 py-2 text-right ${moneyTone(order.actualNet)}`}>{signedMoney(order.actualNet)}</td>
                            <td className={`whitespace-nowrap px-3 py-2 text-right font-semibold ${moneyTone(order.difference)}`}>{signedMoney(order.difference)}</td>
                            <td className="px-3 py-2"><span className={`whitespace-nowrap rounded-full border px-2 py-0.5 text-2xs font-medium ${style}`}>{label}</span></td>
                            <td className="min-w-64 px-3 py-2 text-secondary">{order.reason || '—'}</td>
                          </tr>
                          {open && (
                            <tr>
                              <td colSpan={11} className="bg-surface-container-low/40 px-3 py-3">
                                <div className="max-w-3xl overflow-hidden rounded-lg border border-border bg-surface">
                                  <ParticularsTable rows={orderParticulars(order, data.particulars)} caption={`Breakdown of order item ${order.orderItemId}`} />
                                </div>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </>
        )
      )}</ReportRegion>
    </div>
  );
}
