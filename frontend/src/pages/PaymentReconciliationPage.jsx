import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Check, Settings, Siren, TriangleAlert } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useFilters } from '../context/FilterContext';
import PageHeader from '../components/PageHeader';
import ExportButton from '../components/ExportButton';
import UploadLink from '../components/UploadLink';
import { useAnimatedDisplayValue } from '../hooks/useAnimatedDisplayValue';
import useFetch from '../hooks/useFetch';
import useResettingPage from '../hooks/useResettingPage';
import {
  fetchAllMpInvoices,
  fetchMarketplaceAccounts,
  fetchMpConfig,
  fetchMpInvoices,
  fetchMpLedger,
  fetchMpLedgerSummary,
  fetchSkuSettlementBenchmark,
  sendSkuSettlementBenchmarkNotification,
} from '../api/client';
import { AmazonReconciliationPanel } from './AmazonReconciliationPanel';
import { FeeAuditPanel } from './FeeAuditPanel';
import { MyntraReconciliationPanel } from './MyntraReconciliationPanel';
import { MeeshoReconciliationPanel } from './MeeshoReconciliationPanel';
import { rateCardConfigHref } from '../utils/rateCardLinks';
import { FEE_AUDIT_STATUSES, FEE_AUDIT_VIEWS } from '../utils/paymentCheckLinks';
import { hasRole } from '../utils/roles';
import { OPS_ROLES } from '../navigation';

// Rate Cards is an admin-only route; for anyone else the link would bounce to
// the Dashboard, so it is not shown.
function RateCardLink({ to, className, children }) {
  const { user } = useAuth();
  // `to` is null for a marketplace that has no Rate Cards page.
  if (user?.role !== 'admin' || !to) return null;
  return <Link to={to} className={className}>{children}</Link>;
}

const MONEY = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 });
const money = value => MONEY.format(Number(value || 0));
// Shopsy is a selling framework of Flipkart, not a marketplace: it is a filter inside the Flipkart tab.
const PRESET_MARKETS = [
  { marketplace: 'flipkart', display_name: 'Flipkart', reco_type: 'order', color: 'indigo' },
  { marketplace: 'amazon', display_name: 'Amazon', reco_type: 'order', color: 'amber' },
  { marketplace: 'myntra', display_name: 'Myntra', reco_type: 'order', color: 'rose' },
  { marketplace: 'meesho', display_name: 'Meesho', reco_type: 'order', color: 'emerald' },
];
const BENCHMARK_MARKETS = [
  { key: 'flipkart', label: 'Flipkart' },
  { key: 'amazon', label: 'Amazon' },
  { key: 'meesho', label: 'Meesho' },
  { key: 'myntra', label: 'Myntra' },
];
// Invoice portals reconciled in the SOR workspace: no tab here, but an existing ?mp= link still opens their invoices.
const SOR_MARKETS = new Set(['cocoblu', 'cocoblue', 'zepto']);
const MYNTRA_ACCOUNTS = ['myntra_vb', 'myntra_ej'];
const SUB_TAB_MARKETS = ['myntra', 'meesho'];
const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

function downloadInvoiceExceptions(marketplace, summary, rows) {
  return {
    filename: `${marketplace}_Payment_Exceptions_${new Date().toISOString().slice(0, 10)}`,
    sheets: [
      {
        sheetName: 'Payment Summary',
        headers: ['Metric', 'Value'],
        rows: [
          ['Marketplace', marketplace], ['Invoices', summary.invoice_count || 0],
          ['Expected payment (Rs)', Number(summary.total_net_payable || 0)], ['Received (Rs)', Number(summary.total_received || 0)],
          ['Outstanding (Rs)', Number(summary.total_pending || 0)], ['Pending invoices', summary.pending_count || 0],
          ['Partial invoices', summary.partial_count || 0], ['Disputed invoices', summary.disputed_count || 0],
        ], colWidths: [30, 22],
      },
      {
        sheetName: 'Payment Exceptions',
        headers: ['Status', 'Invoice number', 'Invoice date', 'Seller account', 'SKU', 'Quantity', 'Invoice amount (Rs)', 'Expected payment (Rs)', 'Received (Rs)', 'Outstanding (Rs)', 'Rate status', 'Expected commission %', 'Expected commission (Rs)', 'Charged commission (Rs)', 'Variance (Rs)', 'Payment reference', 'Notes'],
        rows: (rows || []).map(row => [
          row.status, row.invoice_number || '', row.invoice_date || '', row.seller_account || 'default', row.sku || '', row.quantity || 1,
          Number(row.invoice_amount || 0), Number(row.net_payable || 0), Number(row.amount_received || 0), Math.max(0, Number(row.net_payable || 0) - Number(row.amount_received || 0)),
          row.rate_card_status || '', row.expected_commission_pct ?? '', row.expected_commission_amount ?? '', row.commission_amount ?? '', row.commission_variance ?? '',
          row.payment_reference || '', row.notes || '',
        ]), colWidths: [14, 22, 14, 18, 22, 10, 18, 20, 16, 18, 14, 16, 20, 20, 16, 22, 32],
      },
    ],
  };
}

function downloadLedgerExceptions(marketplace, summary, rows) {
  return {
    filename: `${marketplace}_Unreconciled_Ledger_${new Date().toISOString().slice(0, 10)}`,
    sheets: [
      {
        sheetName: 'Ledger Summary',
        headers: ['Metric', 'Value'],
        rows: [
          ['Marketplace', marketplace], ['Ledger entries', summary.entry_count || 0],
          ['Total credits (Rs)', Number(summary.total_credits || 0)], ['Total debits (Rs)', Number(summary.total_debits || 0)],
          ['Net balance (Rs)', Number(summary.net_balance || 0)], ['Unreconciled entries', summary.unreconciled_count || 0],
        ], colWidths: [30, 22],
      },
      {
        sheetName: 'Unreconciled Entries',
        headers: ['Date', 'Reference', 'Order ID', 'Entry type', 'Description', 'Debit (Rs)', 'Credit (Rs)', 'Running balance (Rs)', 'Notes'],
        rows: (rows || []).map(row => [row.entry_date || '', row.reference_number || '', row.order_id || '', row.entry_type || '', row.description || '', Number(row.debit || 0), Number(row.credit || 0), Number(row.running_balance || 0), row.notes || '']),
        colWidths: [14, 22, 22, 16, 44, 16, 16, 20, 32],
      },
    ],
  };
}

function downloadSkuSettlementBenchmark(report) {
  const rows = report?.rows || [];
  const reportName = `${report?.marketplace || 'marketplace'}_SKU_Median_Price_${report?.month || 'report'}`;
  return {
    filename: reportName,
    sheets: [
      {
        sheetName: 'SKU Median Price',
        headers: ['Marketplace', 'Order month', 'Seller account', 'SKU', 'Median price per unit (Rs)'],
        rows: rows.map(row => [
          report.marketplace, report.month, row.seller_account || 'default', row.sku || '',
          Number(row.representative_settlement || 0),
        ]),
        colWidths: [15, 16, 18, 28, 28],
      },
    ],
  };
}

function LoadingPanel({ label }) {
  return <div className="rounded-xl border border-border bg-surface p-10 text-center text-sm text-secondary">Loading {label} payment data…</div>;
}

const INVOICE_PAGE_SIZE = 50;
// Payment Exceptions are the unpaid statuses the invoice importer writes.
const INVOICE_VIEWS = [
  { id: 'exceptions', label: 'Payment exceptions', status: 'Pending,Partial,Disputed', rateStatus: '' },
  { id: 'rate_audit', label: 'Rate discrepancies', status: '', rateStatus: 'discrepancy' },
  { id: 'all', label: 'All invoices', status: '', rateStatus: '' },
];

function InvoicePaymentPanel({ market }) {
  const mp = market.marketplace;
  const [viewTab, setViewTab] = useState('exceptions');
  const view = INVOICE_VIEWS.find(item => item.id === viewTab);
  const [page, setPage] = useResettingPage(`${mp}|${viewTab}`);
  // The overview request carries the payment summary and the rate check
  // (rate_audit) over every invoice, not only the rows on screen.
  const { refreshKey } = useFilters();
  const { data, loading, error } = useFetch(() => fetchMpInvoices(mp, '', 1, 1, '', refreshKey || undefined, { includeRateAudit: true }), [mp, refreshKey]);
  const { data: list, stale: listStale, error: listError } = useFetch(
    () => fetchMpInvoices(mp, view.status, page, INVOICE_PAGE_SIZE, '', refreshKey || undefined, { rateStatus: view.rateStatus }),
    [mp, viewTab, page, refreshKey],
  );

  const summary = data?.summary?.[0] || {};
  const audit = data?.rate_audit || {};
  const counts = {
    exceptions: ['pending_count', 'partial_count', 'disputed_count'].reduce((sum, key) => sum + Number(summary[key] || 0), 0),
    rate_audit: Number(audit.discrepancy || 0),
    all: Number(data?.total || 0),
  };
  // The invoice check applies commission rules only, so a fixed or shipping
  // rule alone is not presented as an active commission audit.
  const commissionRuleCount = Number(audit.rulesCount || 0);
  const rateCardConfigured = Boolean(audit.configured);
  const overchargedCount = Number(audit.overcharged || 0);
  const listTotal = Number(list?.total || 0);
  const pages = Math.max(1, Math.ceil(listTotal / INVOICE_PAGE_SIZE));
  const buildExport = async () => downloadInvoiceExceptions(
    market.display_name,
    summary,
    await fetchAllMpInvoices(mp, { status: view.status, rateStatus: view.rateStatus }),
  );

  if (loading) return <LoadingPanel label={market.display_name} />;
  if (error) return <ProblemPanel message={error} />;

  return <section className="space-y-4">
    {/* Rate Card Integration Status Banner */}
    <div className={`rounded-xl border p-4 transition ${rateCardConfigured ? 'border-primary/20 bg-primary-container/40' : 'border-amber-200 bg-amber-50/70'}`}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-lg ${rateCardConfigured ? 'bg-primary text-on-primary shadow-sm' : 'bg-amber-700 text-white'}`}>
            {rateCardConfigured ? <Check className="w-5 h-5" aria-hidden="true" /> : <TriangleAlert className="w-5 h-5" aria-hidden="true" />}

          </div>
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold text-ink">
                Rate card integration: {rateCardConfigured ? `${commissionRuleCount} active commission rule${commissionRuleCount > 1 ? 's' : ''}` : 'No commission rules configured'}
              </h3>
              <span className={`inline-flex rounded-full px-2 py-0.5 text-2xs font-medium ${rateCardConfigured ? 'bg-primary-container text-primary' : 'bg-amber-100 text-amber-800'}`}>
                {rateCardConfigured ? 'Active audit' : 'Action needed'}
              </span>
            </div>
            <p className="mt-0.5 text-xs text-secondary">
              {rateCardConfigured
                ? `Auditing invoice commission deductions against verified commercial rate card for ${market.display_name}.`
                : 'Add commission percentage slabs in Rate Card Config to automatically detect and flag overcharged invoices.'}
            </p>
          </div>
        </div>
        <RateCardLink
          to={rateCardConfigHref(market.marketplace)}
          className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3.5 py-2 text-xs font-medium text-white shadow-sm hover:bg-primary transition"
        >
          <Settings className="w-4 h-4" aria-hidden="true" />
          <span>Configure {market.display_name} rate card</span>
        </RateCardLink>
      </div>
      {rateCardConfigured && overchargedCount > 0 && (
        <div className="mt-3 flex items-center gap-2 rounded-lg bg-rose-100/80 px-3 py-2 text-xs text-rose-800 tabular-nums">
          <Siren className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span><b className="font-medium">{overchargedCount} invoice{overchargedCount > 1 ? 's have' : ' has'} commission overcharges</b> totaling <b className="font-medium">{money(audit.totalOvercharge)}</b> above contracted rates.</span>
        </div>
      )}
    </div>

    {!data?.total ? <NoDataPanel market={market} source="invoice/payment" /> : <>
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h2 className="text-base font-semibold text-ink">Invoice payment & rate audit</h2>
        <p className="mt-1 text-xs text-secondary">Cross-verifying payment receipts and rate card commission deductions.</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex rounded-lg border border-border bg-surface-container p-0.5 text-xs font-medium tabular-nums">
          {INVOICE_VIEWS.map(item => (
            <button
              key={item.id}
              type="button"
              onClick={() => setViewTab(item.id)}
              aria-pressed={viewTab === item.id}
              className={`rounded-md px-3 py-1.5 transition ${viewTab === item.id ? 'bg-surface text-ink shadow-sm' : 'text-secondary hover:text-ink'}`}
            >
              {item.label} ({counts[item.id]})
            </button>
          ))}
        </div>
        <ExportButton label="Download exception file" disabled={!listTotal} buildExport={buildExport} />
      </div>
    </div>
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      <Metric label="Expected payment" value={money(summary.total_net_payable)} />
      <Metric label="Payment received" value={money(summary.total_received)} tone="emerald" />
      <Metric label="Outstanding" value={money(summary.total_pending)} tone="rose" />
      <Metric
        label="Rate overcharges"
        value={money(audit.totalOvercharge)}
        sub={`${overchargedCount} invoice overcharges · ${audit.matched || 0} matched`}
        tone={overchargedCount ? 'rose' : 'emerald'}
      />
    </div>
    {!list ? (listError ? <ProblemPanel message={listError} /> : <LoadingPanel label={market.display_name} />) : listStale && !listError ? <LoadingPanel label={market.display_name} /> : <><ExceptionTable rows={list.data} type="invoice" />{listError && <div role="alert" className="mt-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">Showing the last verified list. Refresh failed: {listError}</div>}</>}
    {pages > 1 && (
      <div className="flex items-center justify-end gap-2">
        <button type="button" onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page <= 1} className="rounded-lg border border-border px-3 py-1.5 text-xs text-secondary hover:bg-surface-container-low disabled:opacity-40">Previous</button>
        <span className="text-xs tabular-nums text-secondary">Page {page} of {pages}</span>
        <button type="button" onClick={() => setPage(p => p + 1)} disabled={page >= pages} className="rounded-lg border border-border px-3 py-1.5 text-xs text-secondary hover:bg-surface-container-low disabled:opacity-40">Next</button>
      </div>
    )}
    </>}
  </section>;
}

function LedgerPaymentPanel({ market }) {
  const { refreshKey } = useFilters();
  const { data, loading, error } = useFetch(() => fetchMpLedger(market.marketplace, '', 1, 500, refreshKey || undefined), [market.marketplace, refreshKey]);
  const { data: summaryData } = useFetch(() => fetchMpLedgerSummary(market.marketplace, refreshKey || undefined), [market.marketplace, refreshKey]);
  // /ledger is deliberately paged. The summary endpoint is aggregated but the
  // row endpoint is the source for the case file, capped at its safe API limit.
  const summary = summaryData?.[0] || {};
  const exceptions = (data?.data || []).filter(row => !row.is_reconciled);
  if (loading) return <LoadingPanel label={market.display_name} />;
  if (error) return <ProblemPanel message={error} />;
  if (!data?.total) return <NoDataPanel market={market} source="ledger" />;
  return <section className="space-y-4">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div><h2 className="text-base font-semibold text-ink">Unreconciled ledger entries</h2><p className="mt-1 text-xs text-secondary">These entries need review before they are treated as cleared. A fee leak is not asserted without an approved rate rule.</p></div>
      <ExportButton label="Download exception file" disabled={!exceptions.length} buildExport={() => downloadLedgerExceptions(market.display_name, summary, exceptions)} />
    </div>
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      <Metric label="Credits" value={money(summary.total_credits)} tone="emerald" />
      <Metric label="Debits" value={money(summary.total_debits)} tone="amber" />
      <Metric label="Net balance" value={money(summary.net_balance)} />
      <Metric label="Needs reconciliation" value={summary.unreconciled_count || 0} tone={(summary.unreconciled_count || 0) ? 'rose' : 'emerald'} />
    </div>
    <ExceptionTable rows={exceptions} type="ledger" />
  </section>;
}

function Metric({ label, value, sub, tone = 'slate' }) {
  const tones = { slate: 'border-border bg-surface', emerald: 'border-emerald-200 bg-emerald-50', rose: 'border-rose-200 bg-rose-50', amber: 'border-amber-200 bg-amber-50' };
  const animatedValue = useAnimatedDisplayValue(value);
  return <div className={`rounded-xl border p-4 ${tones[tone] || tones.slate}`}><p className="text-2xs font-medium text-secondary">{label}</p><p className="mt-1 text-xl font-semibold tabular-nums text-ink">{animatedValue}</p>{sub && <p className="mt-1 text-xs text-secondary tabular-nums">{sub}</p>}</div>;
}

function ExceptionTable({ rows = [], type }) {
  if (!rows?.length) return <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-6 text-sm text-emerald-800">No records found for the selected view.</div>;
  return (
    <div className="overflow-x-auto rounded-xl border border-border bg-surface">
      <table className="w-full min-w-[960px] text-xs tabular-nums">
        <thead className="bg-surface-container-low text-left text-secondary">
          <tr>
            {type === 'invoice' ? (
              <>
                <th className="px-3 py-2.5 font-medium">Payment</th>
                <th className="px-3 py-2.5 font-medium">Rate audit</th>
                <th className="px-3 py-2.5 font-medium">Invoice</th>
                <th className="px-3 py-2.5 font-medium">Date</th>
                <th className="px-3 py-2.5 font-medium">Account</th>
                <th className="px-3 py-2.5 font-medium">SKU</th>
                <th className="px-3 py-2.5 text-right font-medium">Invoice ₹</th>
                <th className="px-3 py-2.5 text-right font-medium">Comm charged</th>
                <th className="px-3 py-2.5 text-right font-medium">Rate card exp.</th>
                <th className="px-3 py-2.5 text-right font-medium">Variance</th>
                <th className="px-3 py-2.5 text-right font-medium">Expected payout</th>
                <th className="px-3 py-2.5 text-right font-medium">Received</th>
                <th className="px-3 py-2.5 text-right font-medium">Outstanding</th>
              </>
            ) : (
              ['Date', 'Reference', 'Order ID', 'Type', 'Description', 'Debit', 'Credit', 'Status'].map(label => (
                <th key={label} className="px-3 py-2.5 font-medium">{label}</th>
              ))
            )}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {(rows || []).map(row => type === 'invoice' ? (
            <tr key={row.id} className={row.rate_card_status === 'overcharged' ? 'bg-rose-50/40 hover:bg-rose-50/70' : 'hover:bg-surface-container-low/70'}>
              <td className="px-3 py-2.5">
                <span className={`rounded-full px-2 py-0.5 font-medium ${row.status === 'Paid' ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-700'}`}>
                  {row.status}
                </span>
              </td>
              <td className="px-3 py-2.5">
                <span className={`rounded-full px-2 py-0.5 font-medium ${
                  row.rate_card_status === 'matched' ? 'bg-emerald-100 text-emerald-700'
                  : row.rate_card_status === 'overcharged' ? 'bg-rose-100 text-rose-700'
                  : row.rate_card_status === 'undercharged' ? 'bg-sky-100 text-sky-700'
                  : 'bg-surface-container text-secondary'
                }`}>
                  {row.rate_card_status === 'matched' ? 'Matched'
                   : row.rate_card_status === 'overcharged' ? 'Overcharge'
                   : row.rate_card_status === 'undercharged' ? 'Below rate'
                   : 'No rule'}
                </span>
              </td>
              <td className="px-3 py-2.5 font-medium text-ink">{row.invoice_number || '—'}</td>
              <td className="px-3 py-2.5 text-secondary">{row.invoice_date || '—'}</td>
              <td className="px-3 py-2.5 text-secondary">{row.seller_account || 'default'}</td>
              <td className="px-3 py-2.5 text-secondary">{row.sku || '—'}</td>
              <td className="px-3 py-2.5 text-right font-medium text-ink">{money(row.invoice_amount)}</td>
              <td className="px-3 py-2.5 text-right text-secondary">
                {row.commission_pct ? `${row.commission_pct}%` : '—'} <span className="text-2xs text-secondary">({money(row.commission_amount)})</span>
              </td>
              <td className="px-3 py-2.5 text-right text-secondary">
                {row.expected_commission_pct !== null && row.expected_commission_pct !== undefined ? `${row.expected_commission_pct}%` : '—'}
              </td>
              <td className={`px-3 py-2.5 text-right font-medium ${
                (row.commission_variance || 0) > 2 ? 'text-rose-600' : (row.commission_variance || 0) < -2 ? 'text-sky-700' : 'text-secondary'
              }`}>
                {row.expected_commission_amount !== null && row.expected_commission_amount !== undefined ? `${(row.commission_variance || 0) > 0 ? '+' : ''}${money(row.commission_variance)}` : '—'}
              </td>
              <td className="px-3 py-2.5 text-right font-medium text-ink">{money(row.net_payable)}</td>
              <td className="px-3 py-2.5 text-right text-emerald-700">{money(row.amount_received)}</td>
              <td className="px-3 py-2.5 text-right font-semibold text-rose-600">
                {money(Math.max(0, Number(row.net_payable || 0) - Number(row.amount_received || 0)))}
              </td>
            </tr>
          ) : (
            <tr key={row.id} className="hover:bg-surface-container-low/70">
              <td className="px-3 py-2.5 text-secondary">{row.entry_date || '—'}</td>
              <td className="px-3 py-2.5 font-medium text-ink">{row.reference_number || '—'}</td>
              <td className="px-3 py-2.5 text-secondary">{row.order_id || '—'}</td>
              <td className="px-3 py-2.5 text-secondary">{row.entry_type || '—'}</td>
              <td className="max-w-xs truncate px-3 py-2.5 text-secondary">{row.description || '—'}</td>
              <td className="px-3 py-2.5 text-right">{money(row.debit)}</td>
              <td className="px-3 py-2.5 text-right">{money(row.credit)}</td>
              <td className="px-3 py-2.5"><span className="rounded-full bg-rose-100 px-2 py-0.5 font-medium text-rose-700">Review</span></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function NoDataPanel({ market, source }) {
  return <div className="rounded-xl border border-dashed border-border bg-surface p-8 text-center"><p className="font-medium text-ink">No {market.display_name} {source} data has been imported.</p><p className="mt-1 text-sm text-secondary">Once the payment file is uploaded, exceptions and the downloadable case file will appear in this tab.</p><UploadLink marketplace={market.marketplace} className="mt-4 inline-flex rounded-lg border border-primary bg-primary-container px-3 py-2 text-xs font-medium text-primary">Open data upload</UploadLink></div>;
}

function ProblemPanel({ message }) {
  return <div className="rounded-xl border border-rose-200 bg-rose-50 p-5 text-sm text-rose-700">Could not load this payment data: {message}</div>;
}

function SetupPanel({ market }) {
  const isMeesho = market.marketplace === 'meesho';
  return <div className="rounded-xl border border-dashed border-border bg-surface p-8">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h2 className="text-base font-semibold text-ink">{market.display_name} payment mapping is not configured yet</h2>
        <p className="mt-2 max-w-3xl text-sm leading-relaxed text-secondary">{isMeesho ? 'Meesho is included here so the finance team has one fixed payment workspace. Its settlement format and verified rate-card rules have not been supplied yet, so this app will not guess a fee leak or produce incorrect amounts.' : 'This marketplace needs its settlement format and verified rate-card rules before fee discrepancies can be calculated.'}</p>
        <p className="mt-3 text-xs text-secondary">After the payment file is mapped, this tab will show only supported payment exceptions and the download button will create a case-ready file from the imported evidence.</p>
      </div>
      <RateCardLink
        to={rateCardConfigHref(market.marketplace)}
        className="inline-flex items-center gap-1.5 rounded-lg border border-primary bg-primary-container px-3 py-2 text-xs font-medium text-primary hover:bg-primary-container"
      >
        <Settings className="w-4 h-4" aria-hidden="true" />
        <span>Configure rate card</span>
      </RateCardLink>
    </div>
    <UploadLink marketplace={market.marketplace} className="mt-4 inline-flex rounded-lg bg-primary px-3 py-2 text-xs font-medium text-on-primary hover:bg-indigo-dark transition-colors">Open data upload</UploadLink>
  </div>;
}

function SettlementBenchmarkPanel() {
  const { user } = useAuth();
  // POST /api/export/sku-settlement/notify is operator / admin only; others would get a 403.
  const canSend = hasRole(user?.role, OPS_ROLES);
  const [marketplace, setMarketplace] = useState('flipkart');
  const [month, setMonth] = useState('');
  const [notice, setNotice] = useState('');
  const [sending, setSending] = useState(false);
  const { refreshKey } = useFilters();
  const { data: report, loading, error } = useFetch(
    () => fetchSkuSettlementBenchmark(marketplace, month, refreshKey || undefined),
    [marketplace, month, refreshKey]
  );

  const switchMarketplace = value => {
    setMarketplace(value);
    setMonth('');
    setNotice('');
  };
  const sendAlerts = async () => {
    if (!report?.month || sending) return;
    setSending(true);
    setNotice('Sending the reviewed alert list…');
    try {
      const result = await sendSkuSettlementBenchmarkNotification(marketplace, report.month);
      setNotice(result.status === 'accepted' ? 'Alert email accepted by Resend for payments@youthnic.shop.' : (result.reason || result.error_message || `Email status: ${result.status}`));
    } catch (sendError) {
      setNotice(sendError?.response?.data?.error || sendError.message || 'Could not send the alert email.');
    } finally {
      setSending(false);
    }
  };

  if (loading) return <LoadingPanel label="SKU settlement benchmark" />;
  if (error) return <ProblemPanel message={error} />;
  const rows = report?.rows || [];
  const availableMonths = report?.availableMonths || [];
  const activeMonth = month || report?.month || '';
  return <section className="space-y-4">
    <div className="rounded-xl border border-primary bg-primary-container p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-ink">SKU median price</h2>
          <p className="mt-1 max-w-3xl text-xs leading-relaxed text-secondary">The selected month is the <b className="font-medium">order month</b>, never payment or settlement month. Only delivered sales with a positive settlement and no return/refund/cancellation/RTO evidence are included. ₹429.50, ₹430.00, and ₹430.50 support the ₹430 median-price band.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <select aria-label="Benchmark marketplace" value={marketplace} onChange={event => switchMarketplace(event.target.value)} className="rounded-lg border border-primary bg-surface px-3 py-2 text-xs font-medium text-ink outline-none focus:border-primary">
            {BENCHMARK_MARKETS.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}
          </select>
          <select aria-label="Order month" value={activeMonth || ''} disabled={!availableMonths.length} onChange={event => { setMonth(event.target.value); setNotice(''); }} className="rounded-lg border border-primary bg-surface px-3 py-2 text-xs font-medium text-ink outline-none focus:border-primary">
            {!availableMonths.length && <option value="">No eligible order month</option>}
            {availableMonths.map(value => <option key={value} value={value}>{value}</option>)}
          </select>
          <ExportButton label="Download median-price file" disabled={!rows.length} buildExport={() => downloadSkuSettlementBenchmark(report)} />
        </div>
      </div>
      {report?.sourceMessage && <p className="mt-3 text-xs text-secondary">{report.sourceMessage}</p>}
    </div>

    {!report?.sourceReady ? <div className="rounded-xl border border-dashed border-border bg-surface p-7 text-sm text-secondary">This benchmark source is not available yet. No placeholder settlement values are being used.</div> : !rows.length ? <div className="rounded-xl border border-dashed border-border bg-surface p-7 text-sm text-secondary">No eligible settled-sale rows were found for this month.</div> : <>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Metric label="SKUs benchmarked" value={report.summary?.skuCount || 0} />
        <Metric label="Delivered sale lines" value={report.summary?.deliveredOrders || 0} tone="emerald" />
        <Metric label="Units included" value={report.summary?.units || 0} />
        <Metric label="Change alerts" value={report.summary?.alerts || 0} sub="Representative settlement moved > ₹2" tone={(report.summary?.alerts || 0) ? 'amber' : 'emerald'} />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-surface p-3">
        <p className="text-xs text-secondary">Alerts compare {report.month} with {report.previousMonth}. A new settlement import automatically queues one email when Resend is configured{canSend ? '; use this button to send the reviewed list manually.' : '.'}</p>
        {canSend && <button type="button" disabled={!report.summary?.alerts || sending} onClick={sendAlerts} className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-800 disabled:cursor-not-allowed disabled:opacity-50">{sending ? 'Sending…' : `Email ${report.summary?.alerts || 0} alert${report.summary?.alerts === 1 ? '' : 's'}`}</button>}
      </div>
      {notice && <p className={`rounded-lg px-3 py-2 text-xs ${notice.includes('Could not') ? 'bg-rose-50 text-rose-700' : 'bg-surface-container text-secondary'}`}>{notice}</p>}
      <div className="overflow-x-auto rounded-xl border border-border bg-surface"><table className="w-full min-w-[880px] text-xs tabular-nums"><thead className="bg-surface-container-low text-left text-secondary"><tr>{['SKU', 'Account', 'Delivered sale lines', 'Units', 'Median price / unit', 'Previous month', 'Change', 'Status'].map(label => <th key={label} className="px-3 py-2.5 font-medium">{label}</th>)}</tr></thead><tbody className="divide-y divide-border">{rows.map(row => <tr key={`${row.seller_account}:${row.sku}`} className={row.has_change_alert ? 'bg-amber-50/60' : ''}><td className="px-3 py-2.5 font-medium text-ink">{row.sku}</td><td className="px-3 py-2.5 text-secondary">{row.seller_account || 'default'}</td><td className="px-3 py-2.5 text-right">{row.delivered_orders}</td><td className="px-3 py-2.5 text-right">{row.units}</td><td className="px-3 py-2.5 text-right font-semibold text-ink">{money(row.representative_settlement)}</td><td className="px-3 py-2.5 text-right">{row.previous_representative_settlement === null ? '—' : money(row.previous_representative_settlement)}</td><td className={`px-3 py-2.5 text-right font-medium ${row.has_change_alert ? 'text-amber-800' : 'text-secondary'}`}>{row.change_from_previous === null ? '—' : `${row.change_from_previous > 0 ? '+' : ''}${money(row.change_from_previous)}`}</td><td className="px-3 py-2.5">{row.has_change_alert ? <span className="rounded-full bg-amber-100 px-2 py-0.5 font-medium text-amber-800">Review</span> : <span className="rounded-full bg-emerald-100 px-2 py-0.5 font-medium text-emerald-700">Normal</span>}</td></tr>)}</tbody></table></div>
    </>}
  </section>;
}

// Flipkart's fee audit covers every seller account and both selling frameworks unless one is picked.
function FeeAuditTab({ account, onAccountChange, framework, onFrameworkChange, feeAudit }) {
  const marketplace = framework === 'shopsy' ? 'shopsy' : 'flipkart';
  const { data } = useFetch(() => fetchMarketplaceAccounts(marketplace), [marketplace]);
  const accounts = data?.accounts || [];
  return <section className="space-y-4">
    <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
      <label className="flex w-fit items-center gap-2 text-xs font-medium text-secondary">
        Seller account
        <select value={account} onChange={event => onAccountChange(event.target.value)} className="rounded-lg border border-border bg-surface px-3 py-2 text-xs font-medium text-ink outline-none focus:border-primary">
          <option value="all">All accounts</option>
          {accounts.map(item => <option key={item.account_id} value={item.account_id}>{item.display_name || item.account_id}</option>)}
          {account !== 'all' && !accounts.some(item => item.account_id === account) && <option value={account}>{account}</option>}
        </select>
      </label>
      <label className="flex w-fit items-center gap-2 text-xs font-medium text-secondary">
        Selling framework
        <select value={framework} onChange={event => onFrameworkChange(event.target.value)} className="rounded-lg border border-border bg-surface px-3 py-2 text-xs font-medium text-ink outline-none focus:border-primary">
          <option value="all">All (Flipkart and Shopsy)</option>
          <option value="shopsy">Shopsy only</option>
        </select>
      </label>
    </div>
    <FeeAuditPanel key={marketplace} marketplace={marketplace} account={account} {...feeAudit} />
  </section>;
}

export default function PaymentReconciliationPage() {
  const { data: config, loading: configLoading, error: configError } = useFetch(fetchMpConfig, []);
  const markets = useMemo(() => {
    const all = [...PRESET_MARKETS];
    (config || []).filter(row => row.is_active && row.marketplace !== 'shopsy').forEach(row => {
      const index = all.findIndex(item => item.marketplace === row.marketplace);
      // mp_config still names the Myntra marketplace "Myntra SOR"; SOR is its own workspace.
      if (index >= 0) all[index] = { ...all[index], ...row, display_name: all[index].display_name };
      else all.push(row);
    });
    const priority = ['flipkart', 'amazon', 'myntra', 'meesho'];
    return all.sort((a, b) => (priority.indexOf(a.marketplace) + 1 || 99) - (priority.indexOf(b.marketplace) + 1 || 99));
  }, [config]);
  // URL contract (utils/paymentCheckLinks.js):
  // ?mp=&account=&framework=&sub=&view=breakdown|monthly|issues&month=YYYY-MM&status=
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedKey = searchParams.get('mp') || 'flipkart';
  // An old ?mp=shopsy link is Flipkart with the Shopsy framework selected.
  const activeKey = requestedKey === 'shopsy' ? 'flipkart' : requestedKey;
  const framework = requestedKey === 'shopsy' || (activeKey === 'flipkart' && searchParams.get('framework') === 'shopsy') ? 'shopsy' : 'all';
  const active = markets.find(market => market.marketplace === activeKey) || markets[0];
  const rawAccount = (searchParams.get('account') || '').trim();
  // The page owns the account (the panels unmount on every tab switch), so the
  // header's rate-card link and the panel always show the same account.
  const account = !rawAccount || (activeKey === 'myntra' && !MYNTRA_ACCOUNTS.includes(rawAccount)) ? 'all' : rawAccount;
  const view = FEE_AUDIT_VIEWS.includes(searchParams.get('view')) ? searchParams.get('view') : '';
  const month = MONTH_PATTERN.test(searchParams.get('month') || '') ? searchParams.get('month') : '';
  const issueStatus = FEE_AUDIT_STATUSES.includes(searchParams.get('status')) ? searchParams.get('status') : 'issues';
  // A fee-audit view on Myntra / Meesho lives on their 'rate' sub-tab.
  const sub = view && SUB_TAB_MARKETS.includes(activeKey) ? 'rate' : (searchParams.get('sub') || '');
  // Each marketplace's last account, restored when its tab is opened again.
  const accountsByMarket = useRef({});

  const updateParams = changes => setSearchParams(previous => {
    const next = new URLSearchParams(previous);
    Object.entries(changes).forEach(([key, value]) => (value && value !== 'all' ? next.set(key, value) : next.delete(key)));
    return next;
  }, { replace: true });
  const selectMarket = id => {
    accountsByMarket.current[activeKey] = account;
    updateParams({ mp: id, account: accountsByMarket.current[id], framework: '', sub: '', view: '', month: '', status: '' });
  };
  const selectFramework = id => updateParams({ mp: 'flipkart', framework: id });
  const selectAccount = id => updateParams({ account: id });
  // Leaving the rate sub-tab drops its view, which would force 'rate' back.
  const selectSub = id => updateParams(id === 'rate' ? { sub: id } : { sub: id, view: '', month: '', status: '' });
  const feeAudit = {
    view: view || 'breakdown',
    month,
    status: issueStatus,
    onViewChange: next => updateParams({ view: next }),
    onMonthChange: next => updateParams({ month: next }),
    onStatusChange: next => updateParams({ status: next === 'issues' ? '' : next }),
  };

  // The SKU Benchmark tab picks its own marketplace, and some configured
  // marketplaces have no Rate Cards page: both open the Rate Cards page itself
  // rather than a card for the wrong marketplace.
  const rateCardHref = activeKey === 'sku-benchmark'
    ? rateCardConfigHref()
    : rateCardConfigHref(framework === 'shopsy' ? 'shopsy' : active?.marketplace || 'flipkart', account !== 'all' ? account : '') ?? rateCardConfigHref();

  // Only once mp_config has answered (or failed): before that a configured
  // marketplace such as ?mp=cocoblu is not in the list yet.
  useEffect(() => {
    if (configLoading || activeKey === 'sku-benchmark' || !markets.length) return;
    if (!markets.some(market => market.marketplace === activeKey)) {
      setSearchParams(previous => {
        const next = new URLSearchParams(previous);
        next.set('mp', markets[0].marketplace);
        ['account', 'framework', 'sub', 'view', 'month', 'status'].forEach(key => next.delete(key));
        return next;
      }, { replace: true });
    }
  }, [configLoading, markets, activeKey, setSearchParams]);

  return <div className="space-y-5">
    <div className="flex flex-wrap items-center justify-between gap-4">
      <PageHeader title="Payment Check" subtitle="One place to review marketplace payments, fee discrepancies, pending payouts, and downloadable case evidence." />
      <RateCardLink
        to={rateCardHref}
        className="inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-2.5 text-xs font-medium text-on-primary shadow-sm hover:bg-indigo-dark transition"
      >
        <Settings className="w-4 h-4" aria-hidden="true" />
        <span>Configure Rate Cards</span>
      </RateCardLink>
    </div>
    <div className="rounded-xl border border-border bg-surface-container-low px-4 py-3 text-xs leading-relaxed text-secondary"><b className="font-medium">Safe discrepancy rule:</b> a fee is called a potential leak only when an imported payment charge exceeds a verified rate-card rule. Missing rate cards and return credits stay visible but are not labelled as an overcharge.</div>
    {configError && <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">Marketplace configuration could not be refreshed. Showing the core payment tabs.</div>}
    <div className="flex gap-2 overflow-x-auto rounded-xl border border-border bg-surface p-2" role="group" aria-label="Marketplace payment checks">
      <button type="button" onClick={() => selectMarket('sku-benchmark')} aria-pressed={activeKey === 'sku-benchmark'} className={`shrink-0 rounded-lg px-4 py-2 text-sm font-medium transition ${activeKey === 'sku-benchmark' ? 'bg-primary text-on-primary shadow-sm' : 'text-secondary hover:bg-surface-container-low'}`}>SKU benchmark</button>
      {markets.filter(market => !SOR_MARKETS.has(market.marketplace) || market.marketplace === activeKey).map(market => <button key={market.marketplace} type="button" onClick={() => selectMarket(market.marketplace)} aria-pressed={activeKey === market.marketplace} className={`shrink-0 rounded-lg px-4 py-2 text-sm font-medium transition ${activeKey === market.marketplace ? 'bg-primary text-on-primary shadow-sm' : 'text-secondary hover:bg-surface-container-low'}`}>{market.display_name}{market.reco_type === 'setup' && <span className="ml-1.5 text-2xs font-medium opacity-70">Setup</span>}</button>)}
    </div>
    {configLoading && !config ? <LoadingPanel label="marketplace configuration" /> : activeKey === 'sku-benchmark' ? <SettlementBenchmarkPanel /> : active?.marketplace === 'flipkart' ? <FeeAuditTab account={account} onAccountChange={selectAccount} framework={framework} onFrameworkChange={selectFramework} feeAudit={feeAudit} /> : active?.marketplace === 'amazon' ? <AmazonReconciliationPanel account={account} onAccountChange={selectAccount} /> : active?.marketplace === 'myntra' ? <MyntraReconciliationPanel market={active} embedded account={account} onAccountChange={selectAccount} sub={sub} onSubChange={selectSub} feeAudit={feeAudit} /> : active?.marketplace === 'meesho' ? <MeeshoReconciliationPanel market={active} embedded account={account} sub={sub} onSubChange={selectSub} feeAudit={feeAudit} /> : active?.reco_type === 'invoice' ? <InvoicePaymentPanel market={active} /> : active?.reco_type === 'ledger' ? <LedgerPaymentPanel market={active} /> : <SetupPanel market={active || PRESET_MARKETS[0]} />}
  </div>;
}
