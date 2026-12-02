import { useCallback, useEffect, useRef, useState } from 'react';
import PageHeader from '../../components/PageHeader';
import EmptyState from '../../components/EmptyState';
import Modal from '../../components/Modal';
import UploadLink from '../../components/UploadLink';
import {
  fetchSorOutstanding, fetchSorInvoiceDetail, fetchSorStatement,
  uploadSorFile, downloadSorTemplate, downloadSorLedgerReport,
  downloadMpInvoiceTemplate,
} from '../../api/client';
import { useAuth } from '../../context/AuthContext';
import { useFilters } from '../../context/FilterContext';
import useFetch from '../../hooks/useFetch';
import useResettingPage from '../../hooks/useResettingPage';
import { OPS_ROLES } from '../../navigation';
import { hasRole } from '../../utils/roles';
import { formatDateFull, num as formatCount } from '../../utils/format';

const PAGE_SIZE = 50;
const STATUS_FILTERS = [
  { key: '', label: 'All' },
  { key: 'open', label: 'Open' },
  { key: 'settled', label: 'Settled' },
  { key: 'overpaid', label: 'Overpaid' },
];
const STATUS_BADGES = {
  open: { label: 'Open', className: 'bg-primary-container text-on-primary-container' },
  settled: { label: 'Settled', className: 'bg-emerald-50 text-emerald-800' },
  overpaid: { label: 'Overpaid', className: 'bg-amber-50 text-amber-800' },
};
const LINE_SECTIONS = [
  ['sale', 'Sale lines'],
  ['payment', 'Payment lines'],
  ['return', 'Return lines'],
  ['deduction', 'Deduction lines'],
  ['other', 'Other lines'],
];
const FEE_LABELS = {
  commission: 'Commission',
  other_deductions: 'Other deductions',
  tcs: 'TCS',
  tds: 'TDS',
};

/**
 * Shared layout for the four SOR portal sub-tabs.
 *
 * Every portal reads the `sor_outstanding` view through
 * GET /api/sor/:portal/outstanding and renders:
 *   - KPI tiles + the sale − payment − return − deduction breakdown and aging
 *   - the upload streams (invoice, payment, payment advice, return,
 *     deduction): upload + template per stream, with per-row skip reasons.
 *     A stream uploaded on Data & Setup → Uploads (`uploadMarketplace`, the
 *     AJIO invoice file) links there instead and keeps its template download.
 *   - the Outstanding Ledger (server-side search, status filter, sort, paging;
 *     honours the global date filter and Refresh button)
 *   - the ledger statement (opening / running / closing balance) and the
 *     XLSX ledger report
 *   - the invoice drilldown, lines grouped by line_type
 *
 * Token drift between the four sub-tabs is impossible because every portal
 * page passes through here.
 */
export default function SorPageShell({
  portalId,
  portalLabel,
  legalName,
  portalAccount = null,
  statusBadge,
  description,
  setupNote,
  uploadStreams = [],
  openQuestions = [],
}) {
  const { user } = useAuth();
  const canUpload = hasRole(user?.role, OPS_ROLES);
  // Where the invoice file is uploaded when it is not uploaded on this page.
  // shortcut: upper-cases the marketplace id (right for AJIO), give the stream a label when another portal links out.
  const invoiceHomeName = uploadStreams.find(stream => stream.key === 'invoice')?.uploadMarketplace?.toUpperCase();
  const invoiceHomeLabel = invoiceHomeName && `the ${invoiceHomeName} invoice file in Data & Setup → Uploads (${invoiceHomeName})`;
  const { filters, refreshKey } = useFilters();
  const [searchInput, setSearchInput] = useState('');
  const search = useDebouncedValue(searchInput.trim(), 300);
  const [status, setStatus] = useState('');
  const [sort, setSort] = useState({ key: 'invoice_date', dir: 'desc' });
  const filterKey = JSON.stringify([portalId, portalAccount, filters.startDate, filters.endDate, search, status, sort]);
  const [page, setPage] = useResettingPage(filterKey);

  const { data, loading, refreshing, error, refetch } = useFetch(
    () => fetchSorOutstanding(portalId, {
      portal_account: portalAccount || undefined,
      from: filters.startDate || undefined,
      to: filters.endDate || undefined,
      invoice_no: search || undefined,
      status: status || undefined,
      sort: sort.key,
      dir: sort.dir,
      page,
      pageSize: PAGE_SIZE,
      _refresh: refreshKey || undefined,
    }),
    [filterKey, page, refreshKey],
  );

  const [ledgerView, setLedgerView] = useState('invoices'); // invoices | statement
  const [ledgerVersion, setLedgerVersion] = useState(0);
  const [uploading, setUploading] = useState(null); // stream key
  const [uploadResult, setUploadResult] = useState(null);
  const [reportState, setReportState] = useState({ busy: false, error: null });

  async function handleUpload(stream, file) {
    setUploading(stream.key);
    setUploadResult(null);
    const form = new FormData();
    form.append('file', file);
    try {
      const result = await uploadSorFile(portalId, stream.key, form);
      // The API echoes `stream` as a key; keep the stream config object.
      setUploadResult({ ...result, stream, filename: file.name });
      setLedgerVersion(version => version + 1);
      refetch();
    } catch (err) {
      setUploadResult({ stream, filename: file.name, error: err?.response?.data?.error || err?.message || 'Upload failed' });
    } finally {
      setUploading(null);
    }
  }

  async function handleTemplate(stream) {
    try {
      const blob = stream.mode === 'ajio-invoice'
        ? await downloadMpInvoiceTemplate('ajio')
        : await downloadSorTemplate(portalId, stream.key);
      saveBlob(blob, `SOR_${portalId}_${stream.key}_template.xlsx`);
    } catch (err) {
      setUploadResult({ stream, error: err?.response?.data?.error || err?.message || 'Template download failed' });
    }
  }

  async function handleReport() {
    setReportState({ busy: true, error: null });
    try {
      const blob = await downloadSorLedgerReport(portalId, {
        portal_account: portalAccount || undefined,
        from: filters.startDate || undefined,
        to: filters.endDate || undefined,
      });
      const range = [filters.startDate, filters.endDate].filter(Boolean).join('_to_') || 'all';
      saveBlob(blob, `SOR_ledger_${portalId}_${range}.xlsx`);
      setReportState({ busy: false, error: null });
    } catch (err) {
      const message = await blobErrorMessage(err);
      setReportState({ busy: false, error: message });
    }
  }

  const rows = data?.rows || [];
  const kpis = data?.kpis || null;
  // Invoices removed while a later page is open would leave that page empty.
  useEffect(() => {
    if (!loading && data && rows.length === 0 && page > 1) setPage(1);
  }, [loading, data, rows.length, page, setPage]);
  const total = Number(data?.total || 0);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const portalHasInvoices = Number(kpis?.invoiceCount || 0) > 0;
  const narrowed = Boolean(search || status || filters.startDate || filters.endDate);

  const [drawer, setDrawer] = useState(null);
  const drawerRequest = useRef(0);
  const openDrawer = useCallback(async (row) => {
    // Only the latest request may fill the drawer: a slow response for an
    // invoice the user already moved away from (or closed) is discarded.
    const requestId = ++drawerRequest.current;
    setDrawer({ row, loading: true });
    try {
      const detail = await fetchSorInvoiceDetail(portalId, row.invoice_id);
      if (requestId === drawerRequest.current) setDrawer({ row, detail });
    } catch (err) {
      if (requestId === drawerRequest.current) {
        setDrawer({ row, error: err?.response?.data?.error || err?.message || 'Failed to load invoice detail' });
      }
    }
  }, [portalId]);
  const closeDrawer = useCallback(() => {
    drawerRequest.current += 1;
    setDrawer(null);
  }, []);

  const toggleSort = key => setSort(previous => (
    previous.key === key ? { key, dir: previous.dir === 'desc' ? 'asc' : 'desc' } : { key, dir: 'desc' }
  ));
  const clearFilters = () => {
    setSearchInput('');
    setStatus('');
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title={portalLabel}
        subtitle={
          <>
            Invoice-level reconciliation for{' '}
            <span className="font-semibold text-ink">{legalName}</span>
            {portalAccount ? <> · account <span className="font-mono text-ink">{portalAccount}</span></> : null}
            {description ? <> · {description}</> : null}
          </>
        }
      >
        {statusBadge && (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-primary-container px-3 py-1 text-xs font-semibold text-on-primary-container">
            <span className="material-symbols-outlined text-[14px]" aria-hidden="true">{statusBadge.icon || 'flag'}</span>
            {statusBadge.label}
          </span>
        )}
      </PageHeader>

      {/* KPI tiles — whole portal (date filter applies; status filter does not). */}
      <section aria-label="Ledger summary" className="grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-5">
        <KpiTile
          className="col-span-2 xl:col-span-1"
          label="Outstanding"
          value={kpis ? formatSignedINR(kpis.totalOutstanding) : '—'}
          tone={kpis && Number(kpis.totalOutstanding) > 0 ? 'warn' : 'neutral'}
          sub={kpis ? `${formatCount(kpis.invoicesWithOutstanding)} open invoice${Number(kpis.invoicesWithOutstanding) === 1 ? '' : 's'}` : null}
          loading={loading}
        />
        <KpiTile
          label="Invoices"
          value={kpis ? formatCount(kpis.invoiceCount) : '—'}
          sub={kpis && Number(kpis.overpaidInvoices) > 0 ? `${formatCount(kpis.overpaidInvoices)} overpaid` : null}
          loading={loading}
        />
        <KpiTile
          label="Overdue > 60 days"
          value={kpis ? formatSignedINR(Number(kpis.aging61to90) + Number(kpis.aging90plus)) : '—'}
          tone={kpis && Number(kpis.aging61to90) + Number(kpis.aging90plus) > 0 ? 'warn' : 'neutral'}
          loading={loading}
        />
        <KpiTile
          label="Invoices with variance"
          value={kpis ? formatCount(kpis.varianceInvoices) : '—'}
          sub="declared net ≠ sale − return − deduction"
          loading={loading}
        />
        <KpiTile
          label="Last upload"
          value={kpis?.lastUploadAt ? formatDateFull(kpis.lastUploadAt) : '—'}
          sub={kpis?.lastUploadAt ? formatTime(kpis.lastUploadAt) : 'no uploads yet'}
          loading={loading}
        />
      </section>

      {portalHasInvoices && (
        <section aria-label="Ledger breakdown" className="grid gap-4 lg:grid-cols-2">
          <div className="rounded-xl border border-border bg-surface p-4">
            <h2 className="font-sans text-xs font-semibold uppercase tracking-wide text-outline">How outstanding is built</h2>
            <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1.5 text-sm tabular-nums sm:grid-cols-[1fr_auto]">
              <BreakdownRow label="Sale" value={kpis.totalSale} />
              <BreakdownRow label="− Payment" value={kpis.totalPayment} />
              <BreakdownRow label="− Return" value={kpis.totalReturn} />
              <BreakdownRow label="− Deduction" value={kpis.totalDeduction} />
              <BreakdownRow label="= Outstanding" value={kpis.totalOutstanding} strong />
            </dl>
          </div>
          <div className="rounded-xl border border-border bg-surface p-4">
            <h2 className="font-sans text-xs font-semibold uppercase tracking-wide text-outline">Open outstanding by age</h2>
            <AgingBars
              buckets={[
                ['0–30 days', kpis.aging0to30],
                ['31–60 days', kpis.aging31to60],
                ['61–90 days', kpis.aging61to90],
                ['90+ days', kpis.aging90plus],
              ]}
            />
          </div>
        </section>
      )}

      {/* Upload streams — every file that feeds this portal's ledger. */}
      <section aria-labelledby={`${portalId}-uploads`} className="space-y-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id={`${portalId}-uploads`} className="font-sans text-sm font-semibold text-ink">Upload data</h2>
          <p className="text-xs text-outline">
            {!canUpload
              ? 'Uploads are done by operators. Templates show the expected columns.'
              : invoiceHomeLabel
                ? `Upload ${invoiceHomeLabel} first; the other files can follow in any order.`
                : 'Upload the invoice file first; the other files can follow in any order.'}
          </p>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-5">
          {uploadStreams.map(stream => (
            <UploadStream
              key={stream.key}
              stream={stream}
              canUpload={canUpload}
              busy={uploading === stream.key}
              disabled={Boolean(uploading)}
              onUpload={file => handleUpload(stream, file)}
              onTemplate={() => handleTemplate(stream)}
            />
          ))}
        </div>
        {uploadResult && <UploadResult result={uploadResult} onClose={() => setUploadResult(null)} />}
      </section>

      {setupNote && (
        <p className="rounded-xl border border-border bg-surface-container-low/60 px-4 py-3 text-sm text-secondary">
          {setupNote}
        </p>
      )}

      {/* Outstanding Ledger */}
      <section aria-label="Outstanding ledger" className="rounded-xl border border-border bg-surface">
        <header className="flex flex-col gap-3 border-b border-border px-4 py-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-wrap items-center gap-3">
            <div>
              <h2 className="font-sans text-sm font-semibold text-ink">Ledger</h2>
              <p className="text-xs text-outline">
                {ledgerView === 'invoices' ? 'Per invoice: sale − payment − return − deduction' : 'Dated entries with running balance'}
              </p>
            </div>
            <div role="group" aria-label="Ledger view" className="inline-flex rounded-lg border border-border p-0.5">
              {[['invoices', 'By invoice'], ['statement', 'Statement']].map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={ledgerView === key}
                  onClick={() => setLedgerView(key)}
                  className={`rounded-md px-2.5 py-1 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
                    ledgerView === key ? 'bg-primary text-on-primary' : 'text-secondary hover:bg-surface-container-low'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={handleReport}
              disabled={reportState.busy}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 py-1 text-xs font-semibold text-primary hover:bg-surface-container-low disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              <span className="material-symbols-outlined text-[16px]" aria-hidden="true">download</span>
              {reportState.busy ? 'Preparing report…' : 'Download ledger report'}
            </button>
            {reportState.error && <span className="text-xs text-primary" role="alert">{reportState.error}</span>}
          </div>
          {ledgerView === 'invoices' && (
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <div role="group" aria-label="Filter by status" className="inline-flex rounded-lg border border-border p-0.5">
              {STATUS_FILTERS.map(option => (
                <button
                  key={option.key || 'all'}
                  type="button"
                  aria-pressed={status === option.key}
                  onClick={() => setStatus(option.key)}
                  className={`rounded-md px-2.5 py-1 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
                    status === option.key ? 'bg-primary text-on-primary' : 'text-secondary hover:bg-surface-container-low'
                  }`}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <input
              type="search"
              value={searchInput}
              onChange={e => setSearchInput(e.target.value)}
              placeholder="Search invoice number…"
              className="w-full rounded-lg border border-border bg-surface px-3 py-1.5 font-sans text-sm sm:w-64"
              aria-label="Search invoice number"
            />
          </div>
          )}
        </header>

        {ledgerView === 'statement' ? (
          <StatementView
            portalId={portalId}
            portalAccount={portalAccount}
            from={filters.startDate}
            to={filters.endDate}
            refreshKey={refreshKey}
            version={ledgerVersion}
            legalName={legalName}
          />
        ) : loading ? (
          <div className="px-4 py-12 text-center" role="status">
            <div className="mx-auto h-6 w-6 animate-spin rounded-full border-2 border-primary/20 border-t-primary" aria-hidden="true" />
            <p className="mt-2 text-sm text-outline">Loading outstanding ledger…</p>
          </div>
        ) : error && !data ? (
          <div className="px-4 py-12 text-center" role="alert">
            <span className="material-symbols-outlined text-[28px] text-outline" aria-hidden="true">error</span>
            <p className="mt-2 text-sm text-secondary">{error}</p>
            <button
              type="button"
              onClick={refetch}
              className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-3 py-1.5 text-xs font-semibold text-primary hover:bg-surface-container-low"
            >
              Retry
            </button>
          </div>
        ) : rows.length === 0 ? (
          <div className="px-4 py-6">
            {narrowed ? (
              <div className="py-8 text-center" role="status">
                <p className="text-sm text-secondary">
                  No invoices match {search ? <>“<span className="font-mono">{search}</span>”</> : 'these filters'}.
                </p>
                {(search || status) && (
                  <button
                    type="button"
                    onClick={clearFilters}
                    className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-3 py-1.5 text-xs font-semibold text-primary hover:bg-surface-container-low"
                  >
                    Clear search and status
                  </button>
                )}
              </div>
            ) : (
              <EmptyState
                title="No invoices in the ledger yet"
                message={!canUpload
                  ? `Invoices for ${legalName} appear here once an operator uploads the invoice file.`
                  : invoiceHomeLabel
                    ? `Upload ${invoiceHomeLabel} to start the ledger.`
                    : `Upload the ${legalName} invoice file above to start the ledger.`}
                uploadHint={null}
                actionTo={null}
              />
            )}
          </div>
        ) : (
          <>
            <div className="overflow-x-auto" aria-busy={refreshing}>
              <table className="min-w-full text-sm">
                <caption className="sr-only">Outstanding ledger for {legalName}</caption>
                <thead className="bg-surface-container-low/60">
                  <tr className="text-left font-sans text-xs font-semibold uppercase tracking-wide text-outline">
                    <SortableHeader label="Invoice" sortKey="invoice_no" sort={sort} onSort={toggleSort} />
                    <SortableHeader label="Date" sortKey="invoice_date" sort={sort} onSort={toggleSort} />
                    <SortableHeader label="Sale ₹" sortKey="sale_total" sort={sort} onSort={toggleSort} align="right" />
                    <th scope="col" className="px-3 py-2 text-right">Payment ₹</th>
                    <th scope="col" className="px-3 py-2 text-right">Return ₹</th>
                    <th scope="col" className="px-3 py-2 text-right">Deduction ₹</th>
                    <SortableHeader label="Outstanding ₹" sortKey="outstanding" sort={sort} onSort={toggleSort} align="right" />
                    <SortableHeader label="Age" sortKey="age_days" sort={sort} onSort={toggleSort} align="right" />
                    <SortableHeader label="Variance ₹" sortKey="variance" sort={sort} onSort={toggleSort} align="right" />
                    <th scope="col" className="px-3 py-2">Status</th>
                    <th scope="col" className="px-3 py-2"><span className="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border font-sans tabular-nums">
                  {rows.map(row => {
                    const badge = STATUS_BADGES[row.ledger_status] || STATUS_BADGES.open;
                    const hasVariance = row.variance != null && Math.abs(Number(row.variance)) >= 1;
                    return (
                      <tr key={row.invoice_id} className="hover:bg-surface-container-low/40">
                        <td className="px-3 py-2 font-mono text-xs text-ink">{row.invoice_no}</td>
                        <td className="whitespace-nowrap px-3 py-2 text-outline">{formatLedgerDate(row.invoice_date)}</td>
                        <td className="px-3 py-2 text-right">{formatSignedINR(row.sale_total)}</td>
                        <td className="px-3 py-2 text-right">{formatSignedINR(row.payment_total)}</td>
                        <td className="px-3 py-2 text-right">{formatSignedINR(row.return_total)}</td>
                        <td className="px-3 py-2 text-right">{formatSignedINR(row.deduction_total)}</td>
                        <td className={`px-3 py-2 text-right font-semibold ${row.ledger_status === 'open' ? 'text-primary' : 'text-ink'}`}>
                          {formatSignedINR(row.outstanding)}
                        </td>
                        <td className="px-3 py-2 text-right text-outline">{row.age_days == null ? '—' : `${row.age_days}d`}</td>
                        <td className={`px-3 py-2 text-right ${hasVariance ? 'font-semibold text-amber-800' : 'text-outline'}`}>
                          {row.variance == null ? '—' : formatSignedINR(row.variance)}
                        </td>
                        <td className="px-3 py-2">
                          <span className={`inline-flex rounded-full px-2 py-0.5 text-2xs font-semibold ${badge.className}`}>{badge.label}</span>
                        </td>
                        <td className="px-3 py-2 text-right">
                          <button
                            type="button"
                            onClick={() => openDrawer(row)}
                            aria-label={`Open invoice ${row.invoice_no}`}
                            className="inline-flex items-center gap-1 rounded-md border border-border bg-surface px-2 py-1 text-xs font-semibold text-primary hover:bg-surface-container-low focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                          >
                            <span className="material-symbols-outlined text-[14px]" aria-hidden="true">open_in_new</span>
                            Open
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="flex items-center justify-between border-t border-border bg-surface-container-low px-4 py-2.5 text-xs text-secondary">
              <span>
                {formatCount(total)} invoice{total === 1 ? '' : 's'}
                {error ? <span className="ml-2 text-primary" role="alert">· {error}</span> : null}
              </span>
              {pages > 1 && (
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    disabled={page <= 1 || refreshing}
                    onClick={() => setPage(p => Math.max(1, p - 1))}
                    className="rounded px-2.5 py-1 text-secondary hover:bg-surface-container disabled:opacity-40"
                  >
                    Previous
                  </button>
                  <span className="px-2 font-semibold text-ink" aria-live="polite">{page} / {pages}</span>
                  <button
                    type="button"
                    disabled={page >= pages || refreshing}
                    onClick={() => setPage(p => Math.min(pages, p + 1))}
                    className="rounded px-2.5 py-1 text-secondary hover:bg-surface-container disabled:opacity-40"
                  >
                    Next
                  </button>
                </div>
              )}
            </div>
          </>
        )}
      </section>

      {openQuestions.length > 0 && (
        <details className="group rounded-xl border border-border bg-surface p-5">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 font-display text-base font-semibold text-ink">
            Portal onboarding — information still needed
            <span className="material-symbols-outlined text-[20px] text-outline transition-transform group-open:rotate-180" aria-hidden="true">expand_more</span>
          </summary>
          <ul className="mt-3 space-y-2 text-sm text-secondary">
            {openQuestions.map(question => (
              <li key={question} className="flex gap-3">
                <span className="mt-1.5 inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-primary" aria-hidden="true" />
                <span>{question}</span>
              </li>
            ))}
          </ul>
        </details>
      )}

      <InvoiceDrawer drawer={drawer} onClose={closeDrawer} />
    </div>
  );
}

function useDebouncedValue(value, delayMs) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(id);
  }, [value, delayMs]);
  return debounced;
}

function KpiTile({ label, value, sub, tone = 'neutral', loading, className = '' }) {
  return (
    <div className={`rounded-xl border border-border bg-surface p-4 ${className}`}>
      <p className="font-sans text-xs font-medium uppercase tracking-wide text-outline">{label}</p>
      <p className={`mt-2 font-display text-headline-md font-semibold tabular-nums ${tone === 'warn' ? 'text-primary' : 'text-ink'}`}>
        {loading ? '…' : value}
      </p>
      {sub && !loading && <p className="mt-1 text-2xs text-outline">{sub}</p>}
    </div>
  );
}

function BreakdownRow({ label, value, strong = false }) {
  return (
    <>
      <dt className={strong ? 'border-t border-border pt-1.5 font-semibold text-ink' : 'text-secondary'}>{label}</dt>
      <dd className={`text-right ${strong ? 'border-t border-border pt-1.5 font-semibold text-ink' : 'text-ink'}`}>{formatSignedINR(value)}</dd>
    </>
  );
}

function AgingBars({ buckets }) {
  const max = Math.max(...buckets.map(([, value]) => Math.max(0, Number(value) || 0)), 0);
  return (
    <ul className="mt-3 space-y-2">
      {buckets.map(([label, value]) => {
        const amount = Math.max(0, Number(value) || 0);
        const width = amount > 0 && max > 0 ? Math.max(2, Math.round((amount / max) * 100)) : 0;
        return (
          <li key={label} className="grid grid-cols-[88px_1fr_auto] items-center gap-3 text-sm">
            <span className="text-secondary">{label}</span>
            <span className="h-2 overflow-hidden rounded-full bg-surface-container-low" aria-hidden="true">
              <span className="block h-full rounded-full bg-primary" style={{ width: `${width}%` }} />
            </span>
            <span className="text-right tabular-nums text-ink">{formatSignedINR(amount)}</span>
          </li>
        );
      })}
    </ul>
  );
}

function UploadStream({ stream, canUpload, busy, disabled, onUpload, onTemplate }) {
  const inputRef = useRef(null);
  const inputId = `sor-upload-${stream.key}`;
  return (
    <div className="flex flex-col gap-2 rounded-xl border border-border bg-surface p-4">
      <div className="flex items-start gap-2.5">
        <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary-container text-on-primary-container">
          <span className="material-symbols-outlined text-[16px]" aria-hidden="true">{stream.icon || 'upload'}</span>
        </span>
        <div className="min-w-0">
          <p className="font-sans text-sm font-semibold text-ink">{stream.label}</p>
          <p className="text-2xs text-outline">{stream.note}</p>
        </div>
      </div>
      <div className="mt-auto flex flex-wrap items-center gap-2 pt-1">
        {canUpload && stream.uploadMarketplace && (
          <UploadLink
            marketplace={stream.uploadMarketplace}
            dataset={stream.uploadDataset}
            aria-disabled={disabled ? 'true' : undefined}
            onClick={disabled ? event => event.preventDefault() : undefined}
            className={`inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-xs font-semibold text-on-primary hover:bg-indigo-dark focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40${disabled ? ' pointer-events-none opacity-60' : ''}`}
          >
            Upload in Uploads<span className="sr-only"> — {stream.label} file</span>
            <span className="material-symbols-outlined text-[14px]" aria-hidden="true">arrow_forward</span>
          </UploadLink>
        )}
        {canUpload && !stream.uploadMarketplace && (
          <>
            <input
              ref={inputRef}
              id={inputId}
              type="file"
              accept=".xlsx,.xls,.csv"
              className="sr-only"
              disabled={disabled}
              onChange={event => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file) onUpload(file);
              }}
            />
            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              disabled={disabled}
              aria-label={`Upload ${stream.label} file`}
              className="inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-xs font-semibold text-on-primary hover:bg-indigo-dark disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              <span className="material-symbols-outlined text-[14px]" aria-hidden="true">{busy ? 'hourglass_top' : 'upload'}</span>
              {busy ? 'Uploading…' : 'Upload file'}
            </button>
          </>
        )}
        <button
          type="button"
          onClick={onTemplate}
          aria-label={`Download ${stream.label} template`}
          className="inline-flex items-center gap-1 rounded-md border border-border bg-surface px-2.5 py-1 text-xs font-semibold text-primary hover:bg-surface-container-low focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
        >
          <span className="material-symbols-outlined text-[14px]" aria-hidden="true">description</span>
          Template
        </button>
      </div>
    </div>
  );
}

function UploadResult({ result, onClose }) {
  const failed = Boolean(result.error) || result.ok === false;
  const saved = Number(result.inserted || 0) + Number(result.updated || 0) + Number(result.removed || 0);
  const skippedRows = result.skippedRows || [];
  const downloadSkipped = () => {
    const csv = ['Row,Reason', ...skippedRows.map(row => `${row.rowNum},"${String(row.reason).replace(/"/g, '""')}"`)].join('\r\n');
    saveBlob(new Blob([csv], { type: 'text/csv' }), `skipped_rows_${result.stream.key}.csv`);
  };
  return (
    <div
      className={`rounded-xl border px-4 py-3 text-sm ${failed ? 'border-primary/30 bg-primary-container/40' : 'border-emerald-200 bg-emerald-50'}`}
      role={failed ? 'alert' : 'status'}
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="font-semibold text-ink">
            {result.stream.label}{result.filename ? ` · ${result.filename}` : ''}
          </p>
          {result.error ? (
            <p className="mt-0.5 text-secondary">{result.error}</p>
          ) : (
            <p className="mt-0.5 text-secondary">
              {saved} line{saved === 1 ? '' : 's'} saved ({formatCount(result.inserted)} new, {formatCount(result.updated)} updated
              {Number(result.removed) > 0 ? `, ${formatCount(result.removed)} removed` : ''})
              {result.invoices != null ? ` across ${formatCount(result.invoices)} invoice${Number(result.invoices) === 1 ? '' : 's'}` : ''}
              {Number(result.skipped) > 0 ? ` · ${formatCount(result.skipped)} row${Number(result.skipped) === 1 ? '' : 's'} skipped` : ''}.
            </p>
          )}
        </div>
        <button type="button" onClick={onClose} aria-label="Dismiss upload result" className="rounded p-0.5 text-outline hover:text-ink">
          <span className="material-symbols-outlined text-[18px]" aria-hidden="true">close</span>
        </button>
      </div>
      {skippedRows.length > 0 && (
        <div className="mt-2">
          <ul className="max-h-40 space-y-0.5 overflow-y-auto text-xs text-secondary">
            {skippedRows.slice(0, 20).map(row => (
              <li key={`${row.rowNum}-${row.reason}`}><span className="font-mono text-ink">Row {row.rowNum}</span> — {row.reason}</li>
            ))}
          </ul>
          <button type="button" onClick={downloadSkipped} className="mt-2 text-xs font-semibold text-primary hover:underline">
            Download skipped rows ({skippedRows.length}{Number(result.skipped) > skippedRows.length ? ` of ${result.skipped}` : ''})
          </button>
        </div>
      )}
    </div>
  );
}

const ENTRY_TYPES = { sale: 'Invoice', payment: 'Payment', return: 'Return', deduction: 'Deduction' };

function StatementView({ portalId, portalAccount, from, to, refreshKey, version, legalName }) {
  const statementKey = JSON.stringify([portalId, portalAccount, from, to, version]);
  const [page, setPage] = useResettingPage(statementKey);
  const { data, loading, error, refetch } = useFetch(
    () => fetchSorStatement(portalId, {
      portal_account: portalAccount || undefined,
      from: from || undefined,
      to: to || undefined,
      page,
      pageSize: PAGE_SIZE,
      _refresh: refreshKey || undefined,
    }),
    [statementKey, page, refreshKey],
  );
  const rows = data?.rows || [];
  const totals = data?.totals || null;
  const total = Number(data?.total || 0);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  if (loading) {
    return <p className="px-4 py-12 text-center text-sm text-outline" role="status">Loading statement…</p>;
  }
  if (error && !data) {
    return (
      <div className="px-4 py-12 text-center" role="alert">
        <p className="text-sm text-secondary">{error}</p>
        <button type="button" onClick={refetch} className="mt-3 rounded-lg border border-border px-3 py-1.5 text-xs font-semibold text-primary">Retry</button>
      </div>
    );
  }
  return (
    <>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 border-b border-border px-4 py-3 text-xs sm:grid-cols-4">
        <SummaryItem label={from ? `Opening balance (${formatLedgerDate(from)})` : 'Opening balance'} value={formatSignedINR(totals?.opening_balance)} />
        <SummaryItem label="Invoiced (debit)" value={formatSignedINR(totals?.debits)} />
        <SummaryItem label="Paid / returned / deducted (credit)" value={formatSignedINR(totals?.credits)} />
        <SummaryItem label="Closing balance" value={formatSignedINR(totals?.closing_balance)} strong />
      </dl>
      {rows.length === 0 ? (
        <p className="px-4 py-10 text-center text-sm text-secondary" role="status">No ledger entries {from || to ? 'in this date range' : 'yet'}.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="min-w-full text-sm">
            <caption className="sr-only">Ledger statement for {legalName}</caption>
            <thead className="bg-surface-container-low/60">
              <tr className="text-left font-sans text-xs font-semibold uppercase tracking-wide text-outline">
                <th scope="col" className="px-3 py-2">Date</th>
                <th scope="col" className="px-3 py-2">Type</th>
                <th scope="col" className="px-3 py-2">Invoice</th>
                <th scope="col" className="px-3 py-2">Reference</th>
                <th scope="col" className="px-3 py-2">Description</th>
                <th scope="col" className="px-3 py-2 text-right">Debit ₹</th>
                <th scope="col" className="px-3 py-2 text-right">Credit ₹</th>
                <th scope="col" className="px-3 py-2 text-right">Balance ₹</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border tabular-nums">
              {rows.map(row => (
                <tr key={row.seq} className="hover:bg-surface-container-low/40">
                  <td className="whitespace-nowrap px-3 py-2 text-outline">{formatLedgerDate(row.entry_date)}</td>
                  <td className="px-3 py-2">{ENTRY_TYPES[row.line_type] || row.line_type}</td>
                  <td className="px-3 py-2 font-mono text-xs text-ink">{row.invoice_no}</td>
                  <td className="px-3 py-2 font-mono text-xs text-secondary">{row.reference_no || '—'}</td>
                  <td className="px-3 py-2 text-secondary">{row.description || '—'}</td>
                  <td className="px-3 py-2 text-right">{Number(row.debit) ? formatSignedINR(row.debit) : ''}</td>
                  <td className="px-3 py-2 text-right">{Number(row.credit) ? formatSignedINR(row.credit) : ''}</td>
                  <td className="px-3 py-2 text-right font-semibold text-ink">{formatSignedINR(row.balance)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="flex items-center justify-between border-t border-border bg-surface-container-low px-4 py-2.5 text-xs text-secondary">
        <span>{formatCount(total)} entr{total === 1 ? 'y' : 'ies'}</span>
        {pages > 1 && (
          <div className="flex items-center gap-1">
            <button type="button" disabled={page <= 1} onClick={() => setPage(p => Math.max(1, p - 1))} className="rounded px-2.5 py-1 hover:bg-surface-container disabled:opacity-40">Previous</button>
            <span className="px-2 font-semibold text-ink" aria-live="polite">{page} / {pages}</span>
            <button type="button" disabled={page >= pages} onClick={() => setPage(p => Math.min(pages, p + 1))} className="rounded px-2.5 py-1 hover:bg-surface-container disabled:opacity-40">Next</button>
          </div>
        )}
      </div>
    </>
  );
}

function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Error bodies of blob requests arrive as a Blob; read the JSON message.
async function blobErrorMessage(err) {
  const data = err?.response?.data;
  if (data instanceof Blob) {
    try { return JSON.parse(await data.text()).error || 'Report failed'; } catch { return 'Report failed'; }
  }
  return data?.error || err?.message || 'Report failed';
}

function SortableHeader({ label, sortKey, sort, onSort, align = 'left' }) {
  const active = sort.key === sortKey;
  return (
    <th
      scope="col"
      className={`px-3 py-2 ${align === 'right' ? 'text-right' : ''}`}
      aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
    >
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        className={`inline-flex items-center gap-0.5 uppercase tracking-wide hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 rounded ${active ? 'text-ink' : ''}`}
      >
        {label}
        <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
          {active ? (sort.dir === 'asc' ? 'arrow_upward' : 'arrow_downward') : 'unfold_more'}
        </span>
      </button>
    </th>
  );
}

function InvoiceDrawer({ drawer, onClose }) {
  const invoice = drawer?.detail?.invoice;
  const lines = drawer?.detail?.lines || {};
  return (
    <Modal
      open={Boolean(drawer)}
      onClose={onClose}
      size="lg"
      title={`Invoice ${drawer?.row?.invoice_no || ''}`}
      description={drawer?.row ? `${formatLedgerDate(drawer.row.invoice_date)} · account ${drawer.row.portal_account}` : undefined}
    >
      {drawer?.loading ? (
        <p className="py-8 text-center text-sm text-outline" role="status">Loading invoice…</p>
      ) : drawer?.error ? (
        <p className="py-4 text-sm text-primary" role="alert">{drawer.error}</p>
      ) : invoice ? (
        <div className="space-y-5 text-sm">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-4">
            <SummaryItem label="Outstanding" value={formatSignedINR(invoice.outstanding)} strong />
            <SummaryItem label="Status" value={(STATUS_BADGES[invoice.ledger_status] || STATUS_BADGES.open).label} />
            <SummaryItem label="Declared net payable" value={invoice.declared_net_payable == null ? '—' : formatSignedINR(invoice.declared_net_payable)} />
            <SummaryItem label="Variance" value={invoice.variance == null ? '—' : formatSignedINR(invoice.variance)} />
            <SummaryItem label="Expected net payable" value={formatSignedINR(invoice.expected_net_payable)} />
            <SummaryItem label="Period" value={invoice.period_from ? `${formatLedgerDate(invoice.period_from)} – ${formatLedgerDate(invoice.period_to)}` : '—'} />
            <SummaryItem label="Age" value={invoice.age_days == null ? '—' : `${invoice.age_days} days`} />
            <SummaryItem label="Last updated" value={invoice.last_activity_at ? formatDateFull(invoice.last_activity_at) : '—'} />
          </dl>
          {LINE_SECTIONS.map(([type, title]) => {
            const items = lines[type] || [];
            if (type === 'other' && items.length === 0) return null;
            return (
              <section key={type}>
                <h3 className="mb-2 font-sans text-xs font-semibold uppercase tracking-wide text-outline">
                  {title} ({items.length})
                </h3>
                {items.length === 0 ? (
                  <p className="text-xs text-outline">None recorded.</p>
                ) : (
                  <ul className="space-y-1 text-xs">
                    {items.map(line => (
                      <li key={line.id} className="flex justify-between gap-3 rounded-md bg-surface-container-low/60 px-2 py-1.5">
                        <span className="min-w-0 truncate">
                          <span className="font-mono text-ink">{lineLabel(line)}</span>
                          {lineDetail(line) && <span className="ml-2 text-outline">{lineDetail(line)}</span>}
                        </span>
                        <span className="shrink-0 tabular-nums text-ink">{formatSignedINR(line.gross_amount)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            );
          })}
        </div>
      ) : null}
    </Modal>
  );
}

function SummaryItem({ label, value, strong = false }) {
  return (
    <div>
      <dt className="text-outline">{label}</dt>
      <dd className={`mt-0.5 tabular-nums ${strong ? 'font-semibold text-ink' : 'text-ink'}`}>{value}</dd>
    </div>
  );
}

function lineLabel(line) {
  const feeType = line.raw_payload?.fee_type;
  if (line.line_type === 'deduction' && feeType) return FEE_LABELS[feeType] || feeType;
  if (line.line_type === 'payment') return line.raw_payload?.payment_reference || 'Payment';
  return line.sku || line.order_id || line.vb_export_sku || `Line #${line.id}`;
}

function lineDetail(line) {
  if (line.line_type === 'payment') return line.raw_payload?.payment_date ? formatLedgerDate(line.raw_payload.payment_date) : null;
  if (line.line_type === 'deduction') return line.sku || line.order_id || null;
  return line.quantity ? `qty ${line.quantity}` : null;
}

// Signed rupee amount with a true minus sign: −₹1,234.00 rather than ₹-1,234.00.
function formatSignedINR(value) {
  const n = Number(value) || 0;
  const text = `₹${Math.abs(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return n < 0 ? `−${text}` : text;
}

// DATE columns arrive as 'YYYY-MM-DD'; parse them as local dates so the
// displayed day never shifts with the browser's timezone.
function formatLedgerDate(value) {
  if (!value) return '—';
  return formatDateFull(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00` : value);
}

function formatTime(value) {
  return new Date(value).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
}
