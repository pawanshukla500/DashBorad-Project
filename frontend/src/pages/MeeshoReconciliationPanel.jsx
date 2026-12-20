import { useMemo, useState } from 'react';
import {
  downloadMeeshoExport,
  fetchMeeshoLinkage,
  fetchMeeshoNonOrder,
  fetchMeeshoSuborder,
  fetchMeeshoSuborders,
  fetchMeeshoSummary,
} from '../api/client';
import ReportRegion from '../components/ReportRegion';
import UploadLink from '../components/UploadLink';
import useFetch from '../hooks/useFetch';
import { FeeAuditPanel } from './FeeAuditPanel';

const SUB_TABS = ['orders', 'claims', 'linkage', 'rate'];
const MONEY = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 });
const money = value => (value == null || value === '' ? '—' : MONEY.format(Number(value)));
const accountOf = account => (!account || account === 'all' ? 'default' : account);

function saveBlob(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.click();
  URL.revokeObjectURL(url);
}

export function MeeshoReconciliationPanel({ market, embedded = false, account = 'default', sub, onSubChange, feeAudit }) {
  const sellerAccount = accountOf(account);
  const [ownTab, setOwnTab] = useState('orders');
  const tab = sub === undefined ? ownTab : (SUB_TABS.includes(sub) ? sub : 'orders');
  const setTab = id => {
    if (sub === undefined) setOwnTab(id);
    onSubChange?.(id);
  };
  const [page, setPage] = useState(1);
  const [openSuborder, setOpenSuborder] = useState(null);
  const pageSize = 50;
  const scope = useMemo(() => ({ seller_account: sellerAccount }), [sellerAccount]);

  const summary = useFetch(() => fetchMeeshoSummary(scope), [sellerAccount], { enabled: tab !== 'rate' });
  const suborders = useFetch(
    () => fetchMeeshoSuborders({ ...scope, page, pageSize }),
    [sellerAccount, page],
    { enabled: tab === 'orders' },
  );
  const nonOrder = useFetch(() => fetchMeeshoNonOrder(scope), [sellerAccount], { enabled: tab === 'claims' });
  const linkage = useFetch(() => fetchMeeshoLinkage(scope), [sellerAccount], { enabled: tab === 'linkage' });
  const detail = useFetch(
    () => fetchMeeshoSuborder(openSuborder, scope),
    [sellerAccount, openSuborder],
    { enabled: Boolean(openSuborder) },
  );

  const [exportError, setExportError] = useState(null);
  const handleExport = async () => {
    setExportError(null);
    try {
      const blob = await downloadMeeshoExport({ ...scope, sheet: 'suborders' });
      saveBlob(blob, `Meesho_Reconciliation_${sellerAccount}_${new Date().toISOString().slice(0, 10)}.xlsx`);
    } catch (error) {
      setExportError(error?.response?.data?.error || error.message || 'The Meesho export could not be produced.');
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-border bg-surface p-4">
        <div>
          <h2 className="text-base font-semibold text-ink">Meesho payment reconciliation</h2>
          <p className="mt-1 text-xs text-secondary">
            One row per sub-order from the native order, return and payment imports. Seller account {sellerAccount}.
            Settlement figures are signed as exported; claims already sit inside the settled amount.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <UploadLink
            marketplace="meesho"
            dataset="meesho-settlement"
            className="rounded-lg border border-border bg-surface px-3 py-1.5 text-xs font-medium text-ink hover:bg-surface-container-low transition-colors"
          >
            Upload payment file
          </UploadLink>
          <button
            type="button"
            onClick={handleExport}
            className="rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-on-primary hover:bg-indigo-dark transition-colors"
          >
            Export report
          </button>
        </div>
      </div>
      {exportError && <p role="alert" className="text-sm text-rose-700">{exportError}</p>}

      {tab !== 'rate' && (
        <ReportRegion label="Meesho payment summary" report={summary}>
          {data => (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
              {!data ? Array.from({ length: 6 }, (_, i) => (
                <div key={i} className="h-20 animate-pulse rounded-xl border border-border bg-surface-container-low" />
              )) : (
                <>
                  <Kpi label="Gross sales" value={money(data.payments?.grossSale)} hint={`${data.payments?.suborders || 0} paid sub-orders`} />
                  <Kpi label="Bank settlement" value={money(data.payments?.reportedSettlement)} hint="Final payout" />
                  <Kpi label="Return sale" value={money(data.payments?.refundSigned)} hint="Signed sale return" />
                  <Kpi label="Returned sub-orders" value={data.returns?.returnedSuborders || 0} hint="Customer + courier" />
                  <Kpi label="Claims" value={money(data.payments?.adjustments?.claims)} hint="Already in settlement" />
                  <Kpi label="Provisional bridge" value={money(data.bridge?.total)} hint="Not bank-matched" />
                </>
              )}
            </div>
          )}
        </ReportRegion>
      )}

      <div className="flex flex-wrap gap-2 border-b border-border pb-2" role="group" aria-label="Meesho payment views">
        {[
          ['orders', `Sub-orders (${suborders.data?.total ?? '—'})`],
          ['claims', 'Ads, referral and platform'],
          ['linkage', 'Linkage'],
          ['rate', 'Rate card check'],
        ].map(([id, label]) => (
          <button
            key={id}
            type="button"
            aria-pressed={tab === id}
            onClick={() => setTab(id)}
            className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
              tab === id ? 'bg-primary text-on-primary' : 'text-secondary hover:bg-surface-container-low'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === 'rate' ? (
        <FeeAuditPanel marketplace="meesho" {...feeAudit} />
      ) : tab === 'orders' ? (
        <ReportRegion label="Meesho sub-orders" report={suborders}>
          {data => (
            <div className="overflow-x-auto rounded-xl border border-border bg-surface">
              <table className="w-full min-w-[1050px] text-left text-xs tabular-nums">
                <thead className="bg-surface-container-low text-secondary border-b border-border">
                  <tr>
                    <th className="px-3 py-2.5 font-medium">Sub order no</th>
                    <th className="px-3 py-2.5 font-medium">SKU</th>
                    <th className="px-3 py-2.5 font-medium">Lifecycle</th>
                    <th className="px-3 py-2.5 font-medium">Payment date</th>
                    <th className="px-3 py-2.5 font-medium text-right">Sale</th>
                    <th className="px-3 py-2.5 font-medium text-right">Return sale</th>
                    <th className="px-3 py-2.5 font-medium text-right">Settlement</th>
                    <th className="px-3 py-2.5 font-medium">Linkage</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {!data ? (
                    <tr><td colSpan={8} className="px-4 py-8 text-center text-secondary">Loading Meesho sub-orders…</td></tr>
                  ) : data.data.length === 0 ? (
                    <tr><td colSpan={8} className="px-4 py-8 text-center text-secondary">No Meesho sub-orders stored for this account. Upload the order, return or payment file in Uploads.</td></tr>
                  ) : data.data.map(row => (
                    <tr key={row.suborder_no} className="hover:bg-surface-container-low/50">
                      <td className="px-3 py-2.5 font-mono font-medium text-ink">
                        <button type="button" className="text-left text-primary hover:underline" onClick={() => setOpenSuborder(row.suborder_no)}>
                          {row.suborder_no}
                        </button>
                      </td>
                      <td className="px-3 py-2.5 text-ink">{row.sku || '—'}</td>
                      <td className="px-3 py-2.5 text-secondary">{row.lifecycle_status || '—'}</td>
                      <td className="px-3 py-2.5 text-secondary whitespace-nowrap">{row.last_payment_date || '—'}</td>
                      <td className="px-3 py-2.5 text-right">{money(row.gross_credited_sale)}</td>
                      <td className="px-3 py-2.5 text-right">{money(row.signed_return_sale)}</td>
                      <td className="px-3 py-2.5 text-right font-medium text-ink">{money(row.final_settlement)}</td>
                      <td className="px-3 py-2.5 text-secondary">{row.linkage_status || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {data && data.total > pageSize && (
                <div className="flex items-center justify-between border-t border-border px-4 py-3 text-xs">
                  <span className="text-secondary tabular-nums">
                    Showing {((page - 1) * pageSize) + 1} to {Math.min(page * pageSize, data.total)} of {data.total} sub-orders
                  </span>
                  <div className="flex gap-2">
                    <button type="button" disabled={page <= 1} onClick={() => setPage(p => Math.max(1, p - 1))} className="rounded-lg border border-border px-3 py-1 font-medium text-ink hover:bg-surface-container-low disabled:opacity-40">Previous</button>
                    <button type="button" disabled={page * pageSize >= data.total} onClick={() => setPage(p => p + 1)} className="rounded-lg border border-border px-3 py-1 font-medium text-ink hover:bg-surface-container-low disabled:opacity-40">Next</button>
                  </div>
                </div>
              )}
            </div>
          )}
        </ReportRegion>
      ) : tab === 'claims' ? (
        <ReportRegion label="Meesho non-order lines" report={nonOrder}>
          {data => <NonOrderTables data={data} />}
        </ReportRegion>
      ) : (
        <ReportRegion label="Meesho linkage" report={linkage}>
          {data => <LinkageView data={data} />}
        </ReportRegion>
      )}

      {openSuborder && (
        <div className="rounded-xl border border-border bg-surface p-4" role="dialog" aria-label={`Sub-order ${openSuborder}`}>
          <div className="mb-3 flex items-center justify-between gap-3">
            <h3 className="text-sm font-semibold text-ink font-mono">{openSuborder}</h3>
            <button type="button" onClick={() => setOpenSuborder(null)} className="text-xs font-medium text-secondary hover:text-ink">Close</button>
          </div>
          <ReportRegion label="Meesho sub-order detail" report={detail}>
            {data => !data ? <p className="text-xs text-secondary">Loading sub-order…</p> : (
              <div className="space-y-3 text-xs">
                <p className="text-secondary">Lifecycle {data.rollup?.lifecycle_status || '—'} · {data.postings?.length || 0} posting(s) · {data.returnEvents?.length || 0} return event(s)</p>
                <DetailTable
                  headers={['Transaction', 'Payment date', 'Sale', 'Return sale', 'Settlement']}
                  rows={(data.postings || []).map(row => [row.transaction_id, row.payment_date, money(row.sale_amount), money(row.sale_return_amount), money(row.final_settlement_amount)])}
                  empty="No payment postings for this sub-order."
                />
              </div>
            )}
          </ReportRegion>
        </div>
      )}
      {embedded ? null : <p className="sr-only">{market?.display_name || 'Meesho'}</p>}
    </div>
  );
}

function Kpi({ label, value, hint }) {
  return (
    <div className="rounded-xl border border-border bg-surface p-3.5">
      <div className="text-2xs font-medium text-secondary">{label}</div>
      <div className="mt-1 text-financial-md font-semibold text-ink tabular-nums whitespace-nowrap">{value}</div>
      <div className="mt-0.5 text-2xs text-secondary">{hint}</div>
    </div>
  );
}

function NonOrderTables({ data }) {
  if (!data) return <p className="text-xs text-secondary">Loading account-level lines…</p>;
  return (
    <div className="space-y-4">
      <p className="text-xs text-secondary">
        Ads {money(data.totals?.ads?.totalAdsCost)} · referral {money(data.totals?.referral?.netReferralAmount)} · platform {money(data.totals?.platform?.net)}.
        Bridge {money(data.bridge?.total)} (provisional, not matched to a bank statement).
      </p>
      <DetailTable
        title="Ads cost"
        headers={['Date', 'Campaign', 'Duration', 'Total ads cost']}
        rows={(data.ads || []).map(row => [row.deduction_date, row.campaign_id, row.deduction_duration, money(row.total_ads_cost)])}
        empty="No ads-cost rows."
      />
      <DetailTable
        title="Referral payments"
        headers={['Date', 'Reward', 'Net amount']}
        rows={(data.referral || []).map(row => [row.payment_date, row.reward_id, money(row.net_referral_amount)])}
        empty="No referral payments."
      />
      <DetailTable
        title="Compensation and recovery"
        headers={['Date', 'Program', 'Amount']}
        rows={(data.platform || []).map(row => [row.entry_date, row.program_name, money(row.amount_incl_gst)])}
        empty="No platform compensation or recovery rows."
      />
    </div>
  );
}

function LinkageView({ data }) {
  if (!data) return <p className="text-xs text-secondary">Loading linkage…</p>;
  const sets = data.sets || {};
  const pending = data.pending || {};
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
      <Kpi label="Order sub-orders" value={sets.orders ?? 0} hint={`${sets.union ?? 0} identities`} />
      <Kpi label="Return sub-orders" value={sets.returns ?? 0} hint={`${pending.returnsAwaitingOrder ?? 0} without an order`} />
      <Kpi label="Paid sub-orders" value={sets.payment ?? 0} hint={`${pending.ordersAwaitingPayment ?? 0} orders awaiting payment`} />
      <Kpi label="All three files" value={data.intersections?.allThree ?? 0} hint="Order, return and payment" />
    </div>
  );
}

function DetailTable({ title, headers, rows, empty }) {
  return (
    <div className="overflow-x-auto rounded-xl border border-border bg-surface">
      {title && <h3 className="border-b border-border px-3 py-2 text-xs font-medium text-ink">{title}</h3>}
      <table className="w-full text-left text-xs tabular-nums">
        <thead className="bg-surface-container-low text-secondary">
          <tr>{headers.map(header => <th key={header} className="px-3 py-2 font-medium">{header}</th>)}</tr>
        </thead>
        <tbody className="divide-y divide-border">
          {!rows.length ? (
            <tr><td colSpan={headers.length} className="px-3 py-6 text-center text-secondary">{empty}</td></tr>
          ) : rows.map((row, index) => (
            <tr key={index}>{row.map((cell, cellIndex) => <td key={cellIndex} className="px-3 py-2 text-ink">{cell || '—'}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
