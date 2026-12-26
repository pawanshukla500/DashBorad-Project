import { useMemo, useState } from 'react';
import ExportButton from '../components/ExportButton';
import OrderDetailDrawer from '../components/OrderDetailDrawer';
import { waiverPays } from '../utils/format';
import { useAnimatedDisplayValue } from '../hooks/useAnimatedDisplayValue';
import useFetch from '../hooks/useFetch';
import { fetchAmazonReconciliation, fetchMarketplaceAccounts, invalidateApiReadCache } from '../api/client';
import { buildAmazonPaymentExport, buildAmazonWeightDisputeExport } from '../utils/exportXlsx';

// Payment Check's Amazon tab. Amazon keeps its own engine
// (amazon_rate_card_rules); its rules are edited on Rate Cards → Amazon.

const money = new Intl.NumberFormat('en-IN', {
  style: 'currency', currency: 'INR', maximumFractionDigits: 2,
});

function amount(value) { return money.format(Number(value || 0)); }
const count = value => Number(value || 0).toLocaleString('en-IN');

// Why the rest of a fee's lines have no comparison.
const notChecked = row => [
  [row.returnReviewLines, 'on returns'], [row.sharedShipmentLines, 'in shared shipments'], [row.unconfiguredLines, 'need a rate'],
].filter(([lines]) => lines > 0).map(([lines, reason]) => `${count(lines)} ${reason}`);

function SummaryCard({ label, value, detail, tone = 'slate' }) {
  const tones = {
    slate: 'border-border bg-surface text-ink',
    amber: 'border-amber-200 bg-amber-50 text-amber-900',
    emerald: 'border-emerald-200 bg-emerald-50 text-emerald-900',
    rose: 'border-rose-200 bg-rose-50 text-rose-900',
  };
  const animatedValue = useAnimatedDisplayValue(value);
  return (
    <div className={`rounded-xl border p-4 ${tones[tone] || tones.slate}`}>
      <p className="text-2xs font-medium">{label}</p>
      <p className="mt-1 text-financial-lg tabular-nums">{animatedValue}</p>
      {detail && <p className="mt-1 text-xs tabular-nums">{detail}</p>}
    </div>
  );
}

function statusStyle(status) {
  const styles = {
    matched: 'bg-emerald-100 text-emerald-700',
    overcharged: 'bg-rose-100 text-rose-700',
    undercharged: 'bg-sky-100 text-sky-700',
    not_configured: 'bg-amber-100 text-amber-700',
    return_review: 'bg-violet-100 text-violet-700',
    not_applicable: 'bg-surface-container text-secondary',
    shared_shipment: 'bg-surface-container text-secondary',
  };
  return styles[status] || styles.not_applicable;
}

function StatusPill({ status }) {
  const label = {
    matched: 'Matched', overcharged: 'Potential overcharge', undercharged: 'Below rate',
    not_configured: 'Rate needed', return_review: 'Return review', shared_shipment: 'Split shipment', not_applicable: '—',
  }[status] || status;
  return <span className={`inline-flex rounded-full px-2 py-0.5 text-2xs font-medium ${statusStyle(status)}`}>{label}</span>;
}

function FeeSummary({ rows }) {
  return (
    <div className="overflow-x-auto rounded-xl border border-border bg-surface">
      <table className="w-full min-w-[880px] text-xs tabular-nums [&_td]:whitespace-nowrap">
        <thead className="border-b border-border bg-surface-container-low text-left text-secondary">
          <tr>
            <th className="px-3 py-3 font-medium">Fee parameter</th>
            <th className="px-3 py-3 text-right font-medium">Actual base</th>
            <th className="px-3 py-3 text-right font-medium">GST</th>
            <th className="px-3 py-3 text-right font-medium">Credits</th>
            <th className="px-3 py-3 text-right font-medium">Net charged</th>
            <th className="px-3 py-3 text-right font-medium">Charged, checked lines</th>
            <th className="px-3 py-3 text-right font-medium">Expected</th>
            <th className="px-3 py-3 text-right font-medium">Variance</th>
            <th className="px-3 py-3 text-right font-medium">Lines checked</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rows.map(row => (
            <tr key={row.code} className="hover:bg-surface-container-low/70">
              <td className="px-3 py-3 font-medium text-ink">{row.label}</td>
              <td className="px-3 py-3 text-right text-secondary">{amount(row.actualBase)}</td>
              <td className="px-3 py-3 text-right text-secondary">{amount(row.actualTax)}</td>
              <td className="px-3 py-3 text-right text-emerald-700">{amount(row.credits)}</td>
              <td className="px-3 py-3 text-right font-medium text-ink">{amount(row.actualTotal)}</td>
              <td className="px-3 py-3 text-right text-secondary">{row.configuredLines ? amount(row.comparedTotal) : '—'}</td>
              <td className="px-3 py-3 text-right text-secondary">{row.configuredLines ? amount(row.expectedTotal) : 'Not checked'}</td>
              <td className={`px-3 py-3 text-right font-semibold ${row.variance > 0.01 ? 'text-rose-600' : row.variance < -0.01 ? 'text-sky-700' : 'text-secondary'}`}>
                {row.configuredLines ? amount(row.variance) : '—'}
              </td>
              <td className="px-3 py-3 text-right text-secondary">
                {count(row.configuredLines)} of {count(row.eligibleLines)}
                {notChecked(row).map(reason => <span key={reason} className="block text-2xs">{reason}</span>)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function AmazonReconciliationPanel({ account = 'all', onAccountChange }) {
  const [month, setMonth] = useState('latest');
  const [page, setPage] = useState(1);
  const [openOrder, setOpenOrder] = useState(null);
  const { data: accountsData } = useFetch(() => fetchMarketplaceAccounts('amazon'), []);
  const accounts = accountsData?.accounts || [];

  const request = useMemo(() => ({
    ...(month && month !== 'latest' ? { month } : {}),
    ...(month === 'latest' ? { latest: true } : {}),
    ...(account ? { seller_account: account } : {}),
    page,
    pageSize: 100,
  }), [month, page, account]);
  const selection = `${account}|${month}`;
  const { data, loading, stale, error, refetch } = useFetch(
    () => fetchAmazonReconciliation(request).then(report => ({ ...report, selection })),
    [month, page, account],
  );
  const renderedPage = data?.pagination?.page || page;
  // Figures of another month or account never stand under this selection: they give way to the loading note or the error.
  // A page that is loading or failed, or a failed refresh, of the same selection keeps its report.
  const reportShown = data?.selection === selection;
  const busy = loading || (stale && !error);
  // After a failed page the same page number asks again.
  const goToPage = next => (next === page ? refetch() : setPage(next));
  const refreshReport = () => {
    // Always invalidate first: at page > 1 the setPage(1) refetch would
    // otherwise serve the cached page-1 response.
    invalidateApiReadCache();
    if (page === 1) refetch();
    else setPage(1);
  };
  const selectMonth = value => {
    setPage(1);
    setMonth(value);
  };

  const currentRows = data?.rows || [];
  const totalPages = Math.max(1, Math.ceil((data?.pagination?.total || 0) / (data?.pagination?.pageSize || 100)));
  const nonZeroFeeCodes = useMemo(() => new Set((data?.feeBreakdown || []).filter(row => row.actualTotal > 0 || row.credits > 0 || row.expectedTotal > 0 || row.variance !== 0).map(row => row.code)), [data]);

  return (
    <div className="space-y-5">
      <div className="rounded-xl border border-blue-200 bg-blue-50 px-4 py-3 text-xs leading-relaxed text-blue-900">
        <b className="font-medium">How it works:</b> Principal + Product Tax is the sale value. Shipping and shipping tax are shown against their discount lines. FBA uses Pick & Pack; Flex uses Technology Fee. Weight handling, closing fee, GST, TCS/TDS, returns, and fulfilment-fee credits stay separate. Return rows are marked for review instead of being falsely compared to a full-sale rate; only the refund fee is checked on them, per returned unit. Event waivers apply by order date and never to exchange orders. Amazon splits weight handling across the items of one order, so those lines are not judged. Expected charges come from the Payment Check rules on Rate Cards → Amazon.
      </div>
      <div className="flex flex-wrap items-end justify-between gap-3 rounded-xl border border-border bg-surface p-4">
        <label className="block text-xs font-medium text-secondary">Seller account
          <select value={account} onChange={event => { setPage(1); onAccountChange?.(event.target.value); }} className="input mt-1 w-44">
            <option value="all">All accounts</option>
            {accounts.map(item => <option key={item.account_id} value={item.account_id}>{item.display_name || item.account_id}</option>)}
            {account !== 'all' && !accounts.some(item => item.account_id === account) && <option value={account}>{account}</option>}
          </select>
        </label>
        <label className="block text-xs font-medium text-secondary">Settlement month
          <input type="month" value={month === 'latest' ? '' : month} onChange={event => selectMonth(event.target.value || '')} className="input mt-1 w-44" />
          <span className="mt-1 block text-2xs font-normal text-secondary">{month === 'latest' ? 'Latest uploaded month' : month ? 'Selected month' : 'All uploaded data'}</span>
        </label>
        <div className="flex flex-wrap gap-2"><ExportButton label="Download visible payment check" disabled={busy || !reportShown || !data?.rows?.length} buildExport={() => buildAmazonPaymentExport(data, month === 'latest' ? 'latest-settlement-month' : month)} /><ExportButton label="Download weight disputes" disabled={busy || !reportShown || !data?.rows?.length} buildExport={async () => buildAmazonWeightDisputeExport((await fetchAmazonReconciliation({ ...request, disputes: 'weight' })).disputes, month === 'latest' ? 'latest-settlement-month' : month || 'all-data')} /><button type="button" onClick={() => selectMonth('latest')} className="rounded-lg border border-border px-3 py-2 text-xs font-medium text-secondary hover:bg-surface-container-low">Latest month</button><button type="button" onClick={() => selectMonth('')} className="rounded-lg border border-border px-3 py-2 text-xs font-medium text-secondary hover:bg-surface-container-low">All data</button><button type="button" onClick={refreshReport} disabled={busy} className="rounded-lg bg-primary px-3 py-2 text-xs font-medium text-on-primary disabled:opacity-60">{busy ? 'Refreshing…' : 'Refresh'}</button></div>
      </div>
      {reportShown && busy && <p className="text-xs font-medium text-secondary">Loading the page…</p>}
      {error && <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900"><span>{reportShown ? `Showing the last verified payment report. Refresh failed: ${error}` : error}</span><button type="button" onClick={refetch} className="rounded-md border border-amber-300 bg-surface px-3 py-1.5 text-xs font-medium text-amber-900 hover:bg-amber-100">Retry</button></div>}
      {!reportShown && !error ? <div role="status" className="rounded-xl border border-border bg-surface p-10 text-center text-sm text-secondary">Loading Amazon settlement ledger…</div> : reportShown && <>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-5">
          <SummaryCard label="Sale value" value={amount(data.summary.grossSales)} detail={`${data.summary.saleLines.toLocaleString()} sale lines`} />
          <SummaryCard label="Actual fee charges" value={amount(data.summary.actualFees)} detail="After fee credits" tone="amber" />
          <SummaryCard label="Expected charges" value={amount(data.summary.expectedFees)} detail={`${amount(data.summary.comparedFees)} charged on the same ${count(data.summary.configuredComparisons)} checks`} tone="emerald" />
          <SummaryCard label="Potential overcharge" value={amount(data.summary.potentialOvercharge)} detail="Only verified configured rules" tone="rose" />
          <SummaryCard label="Needs a rate" value={count(data.summary.unconfiguredCharges)} detail={`Not checked: ${count(data.summary.returnReviewCharges)} charges on returns, ${count(data.summary.sharedShipmentCharges)} in shared shipments`} />
        </div>

        <section className="space-y-3"><div><h2 className="font-display text-headline-sm font-semibold text-ink">Fee parameter analysis</h2><p className="mt-1 text-xs text-secondary">Actual amounts include GST. Credits are kept separate so refund behaviour stays auditable.</p></div><FeeSummary rows={data.feeBreakdown.filter(row => nonZeroFeeCodes.has(row.code))} /></section>

        <section className="space-y-3"><div><h2 className="text-base font-semibold text-ink">Order-line payment check</h2><p className="mt-1 text-xs text-secondary">This is the auditable output for a marketplace case: it shows raw payment logic by order and SKU.</p></div>
          <div className="overflow-x-auto rounded-xl border border-border bg-surface"><table className="w-full min-w-[1100px] text-xs tabular-nums"><thead className="border-b border-border bg-surface-container-low text-left text-secondary"><tr className="[&>th]:font-medium"><th className="px-3 py-2.5">Order / SKU</th><th className="px-3 py-2.5">Program</th><th className="px-3 py-2.5 text-right">Sale value</th><th className="px-3 py-2.5 text-right">Net settled</th><th className="px-3 py-2.5">Fee details</th></tr></thead><tbody className="divide-y divide-border">
            {currentRows.map(row => <tr key={`${row.order_id}-${row.sku || 'no-sku'}`} className="align-top hover:bg-surface-container-low/70"><td className="px-3 py-3">{row.order_item_id
              ? <button type="button" onClick={() => setOpenOrder(row.order_item_id)} className="text-left font-medium text-primary underline" aria-label={`Open order ${row.order_id}`}>{row.order_id}</button>
              : <p className="font-medium text-ink">{row.order_id}</p>}<p className="mt-0.5 text-secondary">{row.sku || 'No SKU on payment line'} · Qty {row.quantity || 1}{row.has_refund ? ' · Refund' : ''}{row.has_fee_refund ? ' · Fee credit' : ''}{row.is_exchange ? ' · Exchange' : ''}</p></td><td className="px-3 py-3"><span className={`rounded-full px-2 py-0.5 text-2xs font-medium ${row.program === 'FBA' ? 'bg-orange-100 text-orange-700' : row.program === 'FLEX' ? 'bg-cyan-100 text-cyan-700' : 'bg-violet-100 text-violet-700'}`}>{row.program}</span></td><td className="px-3 py-3 text-right text-ink">{amount(row.sale_amount)}</td><td className="px-3 py-3 text-right font-semibold text-ink">{amount(row.net_settlement)}</td><td className="px-3 py-3"><div className="flex max-w-xl flex-wrap gap-1.5">{Object.values(row.fees || {}).filter(fee => fee.actualTotal > 0 || fee.credits > 0).map(fee => <div key={fee.code} className="rounded-lg border border-border bg-surface px-2 py-1"><div className="flex items-center gap-1.5"><span className="font-medium text-ink">{fee.label}</span><StatusPill status={fee.status} /></div><p className="mt-0.5 text-secondary">Actual {amount(fee.actualTotal)}{fee.expectedTotal != null ? ` · Expected ${amount(fee.expectedTotal)} · Δ ${amount(fee.variance)}` : fee.credits ? ` · Credit ${amount(fee.credits)}` : ''}</p>{fee.waiver && <p className="mt-0.5 text-emerald-700">Waiver {waiverPays(fee.code, fee.waiver.rate)}, till {String(fee.waiver.end_date).slice(0, 10)}</p>}</div>)}</div></td></tr>)}
          </tbody></table></div>
          <div className="flex items-center justify-between"><p className="text-xs text-secondary tabular-nums">Showing {currentRows.length ? (renderedPage - 1) * 100 + 1 : 0}–{Math.min(renderedPage * 100, data.pagination.total)} of {data.pagination.total.toLocaleString()} order lines</p><div className="flex gap-2"><button type="button" onClick={() => goToPage(renderedPage - 1)} disabled={renderedPage <= 1 || busy} className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-secondary disabled:opacity-40">Previous</button><button type="button" onClick={() => goToPage(renderedPage + 1)} disabled={renderedPage >= totalPages || busy} className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-secondary disabled:opacity-40">Next</button></div></div>
        </section>
      </>}
      {openOrder && <OrderDetailDrawer orderItemId={openOrder} onClose={() => setOpenOrder(null)} />}
    </div>
  );
}
