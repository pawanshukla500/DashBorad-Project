import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  Bar, CartesianGrid, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis,
} from 'recharts';
import PageHeader from '../components/PageHeader';
import KPICard from '../components/KPICard';
import { ConfirmDialog } from '../components/Modal';
import { SkeletonKpiGrid, SkeletonTable } from '../components/Skeleton';
import { useAuth } from '../context/AuthContext';
import useFetch from '../hooks/useFetch';
import {
  deleteMpAnalysisReport,
  fetchMpAnalysisMeta,
  fetchMpAnalysisOverview,
  fetchMpAnalysisReport,
  fetchMpAnalysisReports,
  fetchMpAnalysisRows,
  importMpAnalysisReport,
} from '../api/client';
import { OPS_ROLES } from '../navigation';
import { hasRole } from '../utils/roles';
import { currencyCompact, formatDateFull } from '../utils/format';
import { AXIS_TICK, GRID_PROPS, TOOLTIP_STYLE } from '../components/charts/chartTheme';

const COMMON_MARKETPLACES = ['flipkart', 'amazon', 'myntra', 'meesho', 'ajio', 'shopsy', 'nykaa', 'jiomart', 'tatacliq', 'firstcry', 'snapdeal', 'shopify'];

const SEVERITY = {
  critical: { label: 'Critical', chip: 'bg-rose-50 text-rose-700 border-rose-200', bar: 'bg-rose-600' },
  warning: { label: 'Warning', chip: 'bg-amber-50 text-amber-800 border-amber-200', bar: 'bg-amber-500' },
  opportunity: { label: 'Opportunity', chip: 'bg-emerald-50 text-emerald-800 border-emerald-200', bar: 'bg-emerald-600' },
  info: { label: 'Info', chip: 'bg-surface-container text-secondary border-border', bar: 'bg-outline' },
};

const HORIZONS = [
  { key: 'now', label: 'Do now', hint: 'Today' },
  { key: 'week', label: 'This week', hint: 'Next 7 days' },
  { key: 'month', label: 'This month', hint: 'Next 30 days' },
];

function titleCase(text) {
  return String(text || '').replace(/(^|[\s_-])([a-z])/g, (_, sep, ch) => `${sep}${ch.toUpperCase()}`);
}

function pctText(value, digits = 1) {
  return value == null ? '—' : `${(Number(value) * 100).toFixed(digits)}%`;
}

function numText(value) {
  return value == null ? '—' : Number(value).toLocaleString('en-IN');
}

// useFetch hands back errors as strings; axios rejections are objects.
function errorText(err) {
  if (typeof err === 'string') return err;
  return err?.response?.data?.error || err?.message || 'Something went wrong';
}

// Report ids are positive integers. `?report=` comes from a URL anyone can
// craft, and URLSearchParams decodes %2F, so a value such as
// `..%2F..%2Fupload%2Fsku-master` would otherwise resolve to another API
// endpoint and be sent (GET, then DELETE) with the viewer's token. Anything
// that is not a canonical positive integer is ignored.
function parseReportId(value) {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : null;
}

const LIBRARY_PAGE_SIZE = 15;

function readChecklist(id) {
  try {
    return JSON.parse(window.localStorage.getItem(`mpa-actions-${id}`) || '{}');
  } catch {
    return {};
  }
}

function writeChecklist(id, value) {
  try {
    window.localStorage.setItem(`mpa-actions-${id}`, JSON.stringify(value));
  } catch {
    /* storage unavailable: the checklist still works for this visit */
  }
}

/* ── Import panel ─────────────────────────────────────────────────────────── */
function ImportPanel({ meta, onImported, onStoredAfterClose, onOpenExisting, onClose }) {
  const [marketplace, setMarketplace] = useState('flipkart');
  const [customMarketplace, setCustomMarketplace] = useState('');
  const [sellerAccount, setSellerAccount] = useState('');
  const [reportType, setReportType] = useState('sales');
  const [title, setTitle] = useState('');
  const [notes, setNotes] = useState('');
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [duplicateId, setDuplicateId] = useState(null);
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef(null);
  // Closing the form does not stop an upload already sent (the server may
  // still store it), so a completion that arrives after close must not close a
  // re-opened form or move the user to the report.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const close = () => onClose(busy);

  const effectiveMarketplace = marketplace === '__other' ? customMarketplace.trim().toLowerCase() : marketplace;

  async function submit(e) {
    e.preventDefault();
    if (!file) { setError('Choose a CSV or Excel file to import.'); return; }
    if (!effectiveMarketplace) { setError('Enter the marketplace name.'); return; }
    setBusy(true); setError(null); setDuplicateId(null);
    const fd = new FormData();
    fd.append('marketplace', effectiveMarketplace);
    fd.append('reportType', reportType);
    if (sellerAccount.trim()) fd.append('sellerAccount', sellerAccount.trim());
    if (title.trim()) fd.append('title', title.trim());
    if (notes.trim()) fd.append('notes', notes.trim());
    fd.append('file', file);
    try {
      const res = await importMpAnalysisReport(fd);
      if (mountedRef.current) onImported(res); else onStoredAfterClose(res);
    } catch (err) {
      setError(errorText(err));
      if (err?.response?.status === 409) setDuplicateId(err.response.data?.reportId || null);
    } finally {
      setBusy(false);
    }
  }

  const field = 'mt-1 block w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-ink focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20';
  const label = 'text-label-md font-medium text-secondary';

  return (
    <form onSubmit={submit} className="rounded-xl border border-primary/20 bg-surface p-4 md:p-5 shadow-sm" aria-labelledby="mpa-import-title">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 id="mpa-import-title" className="font-display text-headline-md text-ink">Import a marketplace report</h2>
          <p className="mt-0.5 text-body-sm text-secondary">CSV or Excel, first sheet, up to {meta?.limits?.maxRows?.toLocaleString('en-IN') || '100,000'} rows. The file is stored in full and analysed on import.</p>
        </div>
        <button type="button" onClick={close} className="rounded-lg p-1.5 text-outline hover:bg-surface-container-low hover:text-ink" aria-label="Close import panel">
          <span className="material-symbols-outlined text-[20px]" aria-hidden="true">close</span>
        </button>
      </div>

      <div className="mt-4 grid gap-4 md:grid-cols-2 lg:grid-cols-4">
        <label className="block">
          <span className={label}>Marketplace</span>
          <select className={field} value={marketplace} onChange={e => setMarketplace(e.target.value)}>
            {COMMON_MARKETPLACES.map(mp => <option key={mp} value={mp}>{titleCase(mp)}</option>)}
            <option value="__other">Other…</option>
          </select>
        </label>
        {marketplace === '__other' && (
          <label className="block">
            <span className={label}>Marketplace name</span>
            <input className={field} value={customMarketplace} onChange={e => setCustomMarketplace(e.target.value)} placeholder="e.g. limeroad" maxLength={40} />
          </label>
        )}
        <label className="block">
          <span className={label}>Report type</span>
          <select className={field} value={reportType} onChange={e => setReportType(e.target.value)}>
            {(meta?.reportTypes || [{ key: 'sales', label: 'Sales / orders' }]).map(t => <option key={t.key} value={t.key}>{t.label}</option>)}
          </select>
        </label>
        <label className="block">
          <span className={label}>Account <span className="font-normal text-secondary">(optional)</span></span>
          <input className={field} value={sellerAccount} onChange={e => setSellerAccount(e.target.value)} placeholder="default" maxLength={64} />
        </label>
        <label className="block">
          <span className={label}>Title <span className="font-normal text-secondary">(optional)</span></span>
          <input className={field} value={title} onChange={e => setTitle(e.target.value)} placeholder="e.g. March 2026 sales" maxLength={160} />
        </label>
      </div>

      <label className="mt-4 block">
        <span className={label}>Notes <span className="font-normal text-secondary">(optional, searchable)</span></span>
        <input className={field} value={notes} onChange={e => setNotes(e.target.value)} placeholder="Context for this report, e.g. Big Billion Days" maxLength={1000} />
      </label>

      <div
        className={`mt-4 flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed px-4 py-6 text-center transition-colors ${dragging ? 'border-primary bg-primary-container/40' : 'border-border hover:border-primary/50 hover:bg-surface-container-low'}`}
        onClick={() => inputRef.current?.click()}
        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); inputRef.current?.click(); } }}
        onDragOver={e => { e.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={e => { e.preventDefault(); setDragging(false); if (e.dataTransfer.files[0]) setFile(e.dataTransfer.files[0]); }}
        role="button"
        tabIndex={0}
        aria-label="Choose report file"
      >
        <span className="material-symbols-outlined text-[28px] text-outline" aria-hidden="true">upload_file</span>
        <p className="mt-1 text-sm font-medium text-ink">{file ? file.name : 'Drop a CSV / XLSX here or click to browse'}</p>
        <p className="text-body-sm text-secondary tabular-nums">{file ? `${(file.size / 1024 / 1024).toFixed(2)} MB` : 'Sales, returns, settlement, ads, inventory or traffic reports'}</p>
        <input ref={inputRef} type="file" className="hidden" accept=".csv,.xlsx,.xls" onChange={e => { if (e.target.files[0]) setFile(e.target.files[0]); e.target.value = ''; }} />
      </div>

      {error && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700" role="alert">
          <span>{error}</span>
          {duplicateId && (
            <button type="button" onClick={() => onOpenExisting(duplicateId)} className="text-xs font-medium underline hover:no-underline">Open the existing report</button>
          )}
        </div>
      )}

      <div className="mt-4 flex items-center justify-end gap-2">
        <button type="button" onClick={close} className="rounded-lg px-4 py-2 text-sm font-medium text-secondary hover:text-ink">Cancel</button>
        <button type="submit" disabled={busy} className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-on-primary shadow-sm transition-colors hover:bg-indigo-dark disabled:opacity-60">
          {busy && <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-on-primary/40 border-t-on-primary" aria-hidden="true" />}
          {busy ? 'Importing and analysing…' : 'Import and analyse'}
        </button>
      </div>
    </form>
  );
}

/* ── Library (search + list) ──────────────────────────────────────────────── */
function Library({ meta, selectedId, onSelect, query, setQuery, marketplace, setMarketplace, reportType, setReportType, from, setFrom, to, setTo, onClearPeriod, onClearFilters, marketplaces, refreshKey }) {
  const [page, setPage] = useState(1);
  const [draft, setDraft] = useState(query);
  useEffect(() => setDraft(query), [query]);
  useEffect(() => setPage(1), [query, marketplace, reportType, from, to]);

  const params = {
    q: query || undefined, marketplace: marketplace || undefined, type: reportType || undefined,
    from: from || undefined, to: to || undefined, page, pageSize: LIBRARY_PAGE_SIZE,
  };
  // refreshKey changes after an import or delete so the list never goes stale.
  const { data, loading, error } = useFetch(() => fetchMpAnalysisReports(params), [query, marketplace, reportType, from, to, page, refreshKey]);
  const reports = data?.reports || [];
  const pages = Math.max(1, Math.ceil((data?.total || 0) / LIBRARY_PAGE_SIZE));
  // A delete (here or by someone else, seen on a focus refetch) can shrink the
  // library under the current page. Move back to the last page that exists
  // instead of showing an empty list with no pager.
  useEffect(() => {
    if (data && page > pages) setPage(pages);
  }, [data, page, pages]);

  const hasFilters = Boolean(query || marketplace || reportType || from || to);
  // The server looks inside stored rows only for a term with 3+ letters or
  // digits in a row (rowSearch false otherwise), so a short or hyphen-split
  // SKU was never searched for: say so instead of "no report matches".
  const metadataOnly = Boolean(query) && data?.rowSearch === false;
  let emptyText = 'No reports imported yet.';
  if (query && !marketplace && !reportType && !from && !to) {
    emptyText = metadataOnly ? `No report title, note or file name matches "${query}".` : `No stored report matches "${query}".`;
  } else if (hasFilters) emptyText = 'No reports match these filters.';
  // A filter from a deep link, or one whose last report was just deleted, has
  // no option in the loaded list. Without its own option the select would show
  // "All marketplaces" / "All types" while the filter is still applied, and
  // choosing that option would fire no change event to clear it.
  const marketplaceMissing = marketplace && !(marketplaces || []).some(m => m.marketplace === marketplace);
  const reportTypeMissing = reportType && !(meta?.reportTypes || []).some(t => t.key === reportType);

  return (
    <aside className="flex min-w-0 flex-col rounded-xl border border-border bg-surface" aria-label="Report library">
      <div className="border-b border-border p-3 space-y-2">
        <form onSubmit={e => { e.preventDefault(); setQuery(draft.trim()); }} role="search">
          <label htmlFor="mpa-search" className="sr-only">Search stored reports</label>
          <div className="relative">
            <span className="material-symbols-outlined pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[18px] text-outline" aria-hidden="true">search</span>
            <input
              id="mpa-search"
              value={draft}
              onChange={e => setDraft(e.target.value)}
              placeholder="Search title, notes, SKU, order ID…"
              className="w-full rounded-lg border border-border bg-surface-container-low py-2 pl-8 pr-8 text-sm text-ink focus:border-primary focus:bg-surface focus:outline-none focus:ring-2 focus:ring-primary/20"
            />
            {draft && (
              <button type="button" onClick={() => { setDraft(''); setQuery(''); }} className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-outline hover:text-ink" aria-label="Clear search">
                <span className="material-symbols-outlined text-[16px]" aria-hidden="true">close</span>
              </button>
            )}
          </div>
        </form>
        <div className="grid grid-cols-2 gap-2">
          <select aria-label="Filter by marketplace" value={marketplace} onChange={e => setMarketplace(e.target.value)} className="rounded-lg border border-border bg-surface px-2 py-1.5 text-xs text-ink">
            <option value="">All marketplaces</option>
            {marketplaceMissing && <option value={marketplace}>{titleCase(marketplace)}</option>}
            {(marketplaces || []).map(m => <option key={m.marketplace} value={m.marketplace}>{titleCase(m.marketplace)} ({m.reports})</option>)}
          </select>
          <select aria-label="Filter by report type" value={reportType} onChange={e => setReportType(e.target.value)} className="rounded-lg border border-border bg-surface px-2 py-1.5 text-xs text-ink">
            <option value="">All types</option>
            {reportTypeMissing && <option value={reportType}>{titleCase(reportType)}</option>}
            {(meta?.reportTypes || []).map(t => <option key={t.key} value={t.key}>{t.label}</option>)}
          </select>
          <label className="block">
            <span className="text-2xs font-medium text-secondary">Period from</span>
            <input type="date" value={from} max={to || undefined} onChange={e => setFrom(e.target.value)} className="mt-0.5 w-full rounded-lg border border-border bg-surface px-2 py-1 text-xs text-ink" />
          </label>
          <label className="block">
            <span className="text-2xs font-medium text-secondary">Period to</span>
            <input type="date" value={to} min={from || undefined} onChange={e => setTo(e.target.value)} className="mt-0.5 w-full rounded-lg border border-border bg-surface px-2 py-1 text-xs text-ink" />
          </label>
        </div>
        {(from || to) && (
          // One URL update for both ends: two separate updates each start from
          // the same render's params, so the second would put the first back.
          <button type="button" onClick={onClearPeriod} className="text-xs font-medium text-primary hover:underline">Clear period</button>
        )}
      </div>

      <div className="min-h-[12rem] flex-1 overflow-y-auto lg:max-h-[calc(100vh-18rem)]">
        {loading && <div className="p-3"><SkeletonTable rows={5} /></div>}
        {error && <p className="p-4 text-sm text-rose-700" role="alert">{errorText(error)}</p>}
        {!loading && !error && metadataOnly && (
          <p className="border-b border-border bg-surface-container-low px-3 py-2 text-xs text-secondary" role="status">
            Searched titles, notes and file names only. To search inside reports for a SKU or order ID, enter at least 3 letters or digits in a row.
          </p>
        )}
        {!loading && !error && reports.length === 0 && (
          <div className="p-6 text-center">
            <p className="text-sm text-secondary">{emptyText}</p>
            {hasFilters && (
              <button type="button" onClick={onClearFilters} className="mt-2 text-xs font-medium text-primary hover:underline">Clear filters</button>
            )}
          </div>
        )}
        <ul className="divide-y divide-border">
          {reports.map(r => {
            const active = String(r.id) === String(selectedId);
            return (
              <li key={r.id}>
                <button
                  type="button"
                  onClick={() => onSelect(r.id)}
                  aria-current={active ? 'true' : undefined}
                  className={`w-full px-3 py-2.5 text-left transition-colors ${active ? 'bg-primary-container/60' : 'hover:bg-surface-container-low'}`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <p className={`min-w-0 truncate text-sm font-medium ${active ? 'text-on-primary-container' : 'text-ink'}`}>{r.title}</p>
                    {(r.critical_count > 0 || r.warning_count > 0) && (
                      <span className={`shrink-0 rounded-full border px-1.5 py-px text-label-md font-medium tabular-nums ${r.critical_count > 0 ? SEVERITY.critical.chip : SEVERITY.warning.chip}`}>
                        {r.critical_count > 0 ? `${r.critical_count} critical` : `${r.warning_count} to review`}
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 text-body-sm text-secondary tabular-nums">
                    {titleCase(r.marketplace)} · {meta?.reportTypes?.find(t => t.key === r.report_type)?.label || r.report_type} · {numText(r.row_count)} rows
                  </p>
                  <p className="text-body-sm text-secondary tabular-nums">
                    {r.period_start ? `${formatDateFull(r.period_start)} – ${formatDateFull(r.period_end)}` : 'No date column'} · imported {formatDateFull(r.uploaded_at)}
                  </p>
                </button>
              </li>
            );
          })}
        </ul>
      </div>

      {(pages > 1 || page > 1) && (
        <div className="flex items-center justify-between border-t border-border px-3 py-2 text-xs text-secondary">
          <button type="button" disabled={page <= 1} onClick={() => setPage(p => p - 1)} className="rounded px-2 py-1 hover:bg-surface-container-low disabled:opacity-40">Previous</button>
          <span className="tabular-nums">Page {page} of {pages}</span>
          <button type="button" disabled={page >= pages} onClick={() => setPage(p => p + 1)} className="rounded px-2 py-1 hover:bg-surface-container-low disabled:opacity-40">Next</button>
        </div>
      )}
    </aside>
  );
}

/* ── Shared pieces ────────────────────────────────────────────────────────── */
function InsightCard({ insight }) {
  const tone = SEVERITY[insight.severity] || SEVERITY.info;
  return (
    <article className="relative overflow-hidden rounded-xl border border-border bg-surface p-4 pl-5">
      <span className={`absolute inset-y-0 left-0 w-1 ${tone.bar}`} aria-hidden="true" />
      <div className="flex flex-wrap items-center gap-2">
        <span className={`rounded-full border px-2 py-px text-label-md font-medium ${tone.chip}`}>{tone.label}</span>
        <h3 className="min-w-0 font-display text-sm font-semibold text-ink [text-wrap:balance]">{insight.title}</h3>
      </div>
      {insight.detail && <p className="mt-1.5 text-body-sm text-secondary [text-wrap:pretty]">{insight.detail}</p>}
      {insight.recommendation && (
        <p className="mt-2 text-sm text-ink [text-wrap:pretty]"><span className="font-medium">Recommendation: </span>{insight.recommendation}</p>
      )}
    </article>
  );
}

function ActionPlan({ plan, storageId }) {
  const [done, setDone] = useState(() => (storageId ? readChecklist(storageId) : {}));
  useEffect(() => { setDone(storageId ? readChecklist(storageId) : {}); }, [storageId]);
  const toggle = useCallback((key) => {
    setDone(prev => {
      const next = { ...prev, [key]: !prev[key] };
      if (storageId) writeChecklist(storageId, next);
      return next;
    });
  }, [storageId]);
  const total = HORIZONS.reduce((n, h) => n + (plan?.[h.key]?.length || 0), 0);
  if (!total) {
    return <p className="rounded-xl border border-border bg-surface p-4 text-sm text-secondary">No actions needed: nothing in this data crossed an alert threshold.</p>;
  }
  return (
    <div className="grid gap-3 md:grid-cols-3">
      {HORIZONS.map(h => (
        <section key={h.key} className="rounded-xl border border-border bg-surface p-4" aria-label={h.label}>
          <div className="flex items-baseline justify-between">
            <h3 className="font-display text-sm font-semibold text-ink">{h.label}</h3>
            <span className="text-label-md text-secondary">{h.hint}</span>
          </div>
          <ul className="mt-3 space-y-2">
            {(plan?.[h.key] || []).map((a, i) => {
              const key = `${h.key}:${a.step}`;
              const tone = SEVERITY[a.severity] || SEVERITY.info;
              return (
                <li key={`${a.source}-${i}`} className="flex items-start gap-2">
                  {storageId ? (
                    <input
                      type="checkbox"
                      checked={!!done[key]}
                      onChange={() => toggle(key)}
                      className="mt-0.5 h-4 w-4 shrink-0 rounded border-border accent-primary"
                      aria-label={`Mark done: ${a.step}`}
                    />
                  ) : (
                    <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${tone.bar}`} aria-hidden="true" />
                  )}
                  <span className={`text-sm [text-wrap:pretty] ${done[key] ? 'text-outline line-through' : 'text-ink'}`}>{a.step}</span>
                </li>
              );
            })}
            {!(plan?.[h.key] || []).length && <li className="text-body-sm text-secondary">Nothing for this window.</li>}
          </ul>
        </section>
      ))}
    </div>
  );
}

function SectionTitle({ children, aside }) {
  return (
    <div className="mb-3 flex items-end justify-between gap-3">
      <h2 className="font-display text-headline-md text-ink">{children}</h2>
      {aside}
    </div>
  );
}

/* ── Single report ────────────────────────────────────────────────────────── */
function ReportRows({ id, headers }) {
  const [q, setQ] = useState('');
  const [draft, setDraft] = useState('');
  const [page, setPage] = useState(1);
  useEffect(() => { setQ(''); setDraft(''); setPage(1); }, [id]);
  const { data, stale, error } = useFetch(() => fetchMpAnalysisRows(id, { q: q || undefined, page, pageSize: 50 }), [id, q, page]);
  // Rows and their count only from the answer for this search and page: while a new one
  // loads (stale) or after it fails, the previous answer is not labelled as matching it.
  // Paging keeps the last known total so the button just pressed stays on screen.
  const current = stale ? null : data;
  const rows = current?.rows || [];
  const pages = Math.max(1, Math.ceil((data?.total || 0) / 50));
  // Every stored column is shown; wide reports scroll horizontally.
  const columns = headers || [];

  return (
    <div className="rounded-xl border border-border bg-surface">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border p-3">
        <form onSubmit={e => { e.preventDefault(); setPage(1); setQ(draft.trim()); }} role="search" className="flex min-w-0 flex-1 items-center gap-2">
          <label htmlFor="mpa-row-search" className="sr-only">Search rows in this report</label>
          <input id="mpa-row-search" value={draft} onChange={e => setDraft(e.target.value)} placeholder="Find rows: SKU, order ID, state…" className="min-w-0 flex-1 rounded-lg border border-border bg-surface-container-low px-3 py-1.5 text-sm focus:border-primary focus:bg-surface focus:outline-none" />
          <button type="submit" className="rounded-lg border border-border px-3 py-1.5 text-sm font-medium text-ink hover:bg-surface-container-low">Find</button>
        </form>
        <span className="text-body-sm text-secondary tabular-nums">{current && `${numText(current.total)} rows${q ? ` matching "${q}"` : ''} · `}{columns.length} columns</span>
      </div>
      {error && <p className="p-4 text-sm text-rose-700" role="alert">{errorText(error)}</p>}
      {!current ? (!error && <div className="p-3"><SkeletonTable rows={6} /></div>) : (
        <div className="max-h-[28rem] overflow-auto">
          <table className="finance-table">
            <thead>
              <tr>
                <th scope="col" className="w-14">#</th>
                {columns.map(h => <th key={h} scope="col" className="whitespace-nowrap normal-case">{h}</th>)}
              </tr>
            </thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.row_no}>
                  <td className="text-[12px] text-secondary tabular-nums">{r.row_no}</td>
                  {columns.map(h => <td key={h} className="max-w-[16rem] truncate whitespace-nowrap" title={r.data?.[h]}>{r.data?.[h]}</td>)}
                </tr>
              ))}
              {!rows.length && <tr><td colSpan={columns.length + 1} className="py-8 text-center text-secondary">No rows found.</td></tr>}
            </tbody>
          </table>
        </div>
      )}
      {pages > 1 && (
        <div className="flex items-center justify-end gap-2 border-t border-border px-3 py-2 text-xs text-secondary">
          <button type="button" disabled={page <= 1} onClick={() => setPage(p => p - 1)} className="rounded px-2 py-1 hover:bg-surface-container-low disabled:opacity-40">Previous</button>
          <span className="tabular-nums">Page {page} of {pages}</span>
          <button type="button" disabled={page >= pages} onClick={() => setPage(p => p + 1)} className="rounded px-2 py-1 hover:bg-surface-container-low disabled:opacity-40">Next</button>
        </div>
      )}
    </div>
  );
}

/**
 * What a report's counts measure (NO GUESSED VALUES):
 *   units    true when Units figures are real units (a quantity column)
 *   returns  'units' | 'lines' | null: what returns counts are, or none
 *   rate     true when ratios.returnRate is a count-based return rate
 * The engine says this in `summary.basis` (units: 'quantity' | null; returns:
 * the source column; returnUnit: 'unit' | 'line'), and that is used whenever
 * it is there. Summaries stored before `basis` existed are read from the
 * column mapping, the way that engine counted: one unit per row without a
 * quantity column, a returns file's quantity column (else rows), and a
 * refund-over-revenue value ratio in returnRate when no returned-units or
 * order-status column was mapped.
 */
function countBasis(report) {
  const s = report.summary || {};
  const t = s.totals || {};
  const r = s.ratios || {};
  const isReturnsFile = report.report_type === 'returns';
  const basis = s.basis;
  if (basis && typeof basis === 'object') {
    const returns = basis.returns ? (basis.returnUnit === 'line' ? 'lines' : 'units') : null;
    // The engine only fills returnRate (overall and per SKU) when returned
    // and shipped are in the same measure, so a stored rate is honest.
    return { units: Boolean(basis.units) && !isReturnsFile, returns, rate: returns != null && r.returnRate != null };
  }

  const mapped = report.mapping || {};
  const has = key => mapped[key] != null;
  const units = has('quantity');
  let returns = null;
  if (isReturnsFile) returns = units ? 'units' : 'lines';
  else if (has('returns_qty')) returns = 'units';
  // Order statuses count the quantity of each returned line, else the line;
  // with no return status at all there was nothing counted.
  else if (has('status') && Number(t.returnsQty) > 0) returns = units ? 'units' : 'lines';
  // A returned-units column over a row count (no quantity column) is not a
  // rate, and without a returns count returnRate held the refund value ratio.
  const rate = !isReturnsFile && returns != null && (units || !has('returns_qty')) && r.returnRate != null;
  return { units: units && !isReturnsFile, returns, rate };
}

function ReportDetail({ id, meta, canDelete, onDeleted, onBack }) {
  const { data: report, loading, error, refetch } = useFetch(() => fetchMpAnalysisReport(id), [id]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState(null);

  if (loading && !report) return <div className="space-y-4"><SkeletonKpiGrid count={4} /><SkeletonTable rows={6} /></div>;
  if (!report) {
    return (
      <div className="rounded-xl border border-rose-200 bg-rose-50 p-5 text-sm text-rose-700" role="alert">
        {errorText(error) || 'Report not found.'}
        <button type="button" onClick={onBack} className="ml-3 font-medium underline">Back to overview</button>
      </div>
    );
  }

  const s = report.summary || {};
  const t = s.totals || {};
  const r = s.ratios || {};
  const mapped = report.mapping || {};
  const unmapped = (report.headers || []).filter(h => !Object.values(mapped).includes(h));
  const typeLabel = meta?.reportTypes?.find(x => x.key === report.report_type)?.label || report.report_type;
  const isReturnsFile = report.report_type === 'returns';
  // In a returns report the money column is the value of goods sent back.
  const revenueLabel = isReturnsFile ? 'Returned value' : 'Revenue';
  const fieldLabel = key => (key === 'revenue' ? revenueLabel : meta?.fields?.find(f => f.key === key)?.label || key);

  // NO GUESSED VALUES: every Units figure (KPI, trend bars, Top-SKU column,
  // category value) needs a quantity column, and a returns count is labelled
  // by what it counts: returned units, or return lines (one per order line or
  // row) when the file has no quantity. Without an honest count the figure is
  // hidden rather than showing a row count under a units label.
  const basis = countBasis(report);
  const showUnits = basis.units;
  const returnsBasis = basis.returns;
  const returnsLabel = returnsBasis === 'lines' ? 'Return lines' : 'Returned units';
  const returnsTotal = returnsBasis === 'lines' ? (t.returnsQty ?? s.rows ?? report.row_count) : t.returnsQty;
  const returnedText = t.returnsQty != null && returnsBasis
    ? `${numText(t.returnsQty)} ${returnsBasis === 'lines' ? 'order lines' : 'units'} returned`
    : null;

  const kpis = [
    t.revenue ? { title: revenueLabel, value: currencyCompact(t.revenue), sub: t.orders ? `${numText(t.orders)} orders` : null } : null,
    showUnits && t.quantity ? { title: 'Units', value: numText(t.quantity), sub: t.skus ? `${numText(t.skus)} SKUs` : null } : null,
    basis.rate ? { title: 'Return rate', value: pctText(r.returnRate), sub: returnedText, color: r.returnRate >= (meta?.thresholds?.returnRateWarning ?? 0.2) ? 'danger' : 'success' } : null,
    isReturnsFile ? { title: returnsLabel, value: numText(returnsTotal), sub: [t.skus ? `${numText(t.skus)} SKUs` : null, returnsBasis === 'lines' ? 'one per row, no quantity column' : null].filter(Boolean).join(' · ') || null } : null,
    r.feeRate != null ? { title: 'Fee rate', value: pctText(r.feeRate), sub: currencyCompact(t.fees), color: r.feeRate >= (meta?.thresholds?.feeRateWarning ?? 0.3) ? 'danger' : 'primary' } : null,
    r.realisation != null ? { title: 'Realisation', value: pctText(r.realisation), sub: `${currencyCompact(t.settlement)} settled` } : null,
    r.acos != null ? { title: 'ACoS', value: pctText(r.acos), sub: `ROAS ${r.roas ?? '—'} · ${currencyCompact(t.adSpend)} spend`, color: r.acos >= (meta?.thresholds?.acosWarning ?? 0.3) ? 'danger' : 'success' } : null,
    r.ctr != null ? { title: 'CTR', value: pctText(r.ctr, 2), sub: `${numText(t.clicks)} clicks` } : null,
    t.stock != null ? { title: 'Stock on hand', value: numText(t.stock), sub: 'units' } : null,
  ].filter(Boolean).slice(0, 6);

  // Trend: the bar is the first metric the file really has; units only with a
  // quantity column. The line is the returns count, when there is one.
  let trendBar = null;
  if (mapped.revenue) trendBar = { key: 'revenue', name: revenueLabel, money: true };
  else if (showUnits) trendBar = { key: 'quantity', name: 'Units', money: false };
  else if (mapped.settlement) trendBar = { key: 'settlement', name: 'Settlement', money: true };
  else if (mapped.ad_spend) trendBar = { key: 'adSpend', name: 'Ad spend', money: true };
  const trendLine = returnsBasis ? { key: 'returns', name: returnsLabel } : null;
  const showTrend = (s.trend || []).length > 1 && Boolean(trendBar || trendLine);

  // Per-SKU return % is in the same measure as the overall rate (units, or
  // order lines when the file has no quantity column).
  const skuReturnPct = basis.rate;
  const showTopSkus = (s.topSkus || []).length > 0 && Boolean(mapped.revenue || showUnits || returnsBasis);

  let categoryValue = null;
  if (mapped.revenue) categoryValue = c => `${currencyCompact(c.revenue)}${isReturnsFile ? ' returned' : ''}`;
  else if (showUnits) categoryValue = c => `${numText(c.quantity)} units`;
  else if (returnsBasis) categoryValue = c => `${numText(c.returns)} ${returnsBasis === 'lines' ? 'return lines' : 'returned'}`;

  async function doDelete() {
    setDeleting(true); setDeleteError(null);
    try {
      // The id the server returned for the report on screen, never the URL text.
      await deleteMpAnalysisReport(report.id);
      setConfirmDelete(false);
      onDeleted();
    } catch (err) {
      setDeleteError(errorText(err));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="space-y-6">
      {error && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-900" role="status">
          <span>Could not refresh this report ({errorText(error)}). Showing the last loaded version.</span>
          <button type="button" onClick={refetch} className="text-xs font-medium underline hover:no-underline">Retry</button>
        </div>
      )}
      <div className="rounded-xl border border-border bg-surface p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <button type="button" onClick={onBack} className="mb-1 inline-flex items-center gap-1 text-xs font-medium text-secondary hover:text-primary">
              <span className="material-symbols-outlined text-[16px]" aria-hidden="true">arrow_back</span>All marketplaces
            </button>
            <h2 className="font-display text-headline-lg text-ink [text-wrap:balance]">{report.title}</h2>
            <p className="mt-1 text-body-sm text-secondary tabular-nums">
              {titleCase(report.marketplace)}{report.seller_account !== 'default' ? ` (${report.seller_account})` : ''} · {typeLabel} · {numText(report.row_count)} rows
              {s.periodStart ? ` · ${formatDateFull(s.periodStart)} – ${formatDateFull(s.periodEnd)}` : ''}
            </p>
            <p className="text-body-sm text-secondary tabular-nums">
              Imported {formatDateFull(report.uploaded_at)}{report.uploaded_by ? ` by ${report.uploaded_by}` : ''}{report.source_filename ? ` · ${report.source_filename}` : ''}
            </p>
            {report.notes && <p className="mt-1 text-body-sm text-secondary">Notes: {report.notes}</p>}
          </div>
          {canDelete && (
            <button type="button" onClick={() => { setDeleteError(null); setConfirmDelete(true); }} className="rounded-lg border border-rose-200 px-3 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-50">Delete report</button>
          )}
        </div>
      </div>

      {kpis.length > 0 && (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
          {kpis.map(k => <KPICard key={k.title} title={k.title} value={k.value} sub={k.sub} color={k.color} compact />)}
        </div>
      )}

      <section>
        <SectionTitle aside={<span className="text-body-sm text-secondary tabular-nums">{(report.insights || []).length} found</span>}>Key insights</SectionTitle>
        {(report.insights || []).length ? (
          <div className="grid gap-3 lg:grid-cols-2">{report.insights.map(i => <InsightCard key={i.id} insight={i} />)}</div>
        ) : (
          <p className="rounded-xl border border-border bg-surface p-4 text-sm text-secondary">No issues found: every metric this file supports is inside its healthy range.</p>
        )}
      </section>

      <section>
        <SectionTitle aside={<span className="text-body-sm text-secondary">Tick items off as you go (saved in this browser)</span>}>Action plan</SectionTitle>
        <ActionPlan plan={report.action_plan} storageId={report.id} />
      </section>

      {showTrend && (
        <section className="rounded-xl border border-border bg-surface p-4">
          <SectionTitle aside={<span className="text-body-sm text-secondary">By {s.granularity === 'day' ? 'day' : 'month'}</span>}>Trend</SectionTitle>
          <div className="h-64">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={s.trend} margin={{ top: 4, right: 8, bottom: 0, left: 0 }}>
                <CartesianGrid {...GRID_PROPS} />
                <XAxis dataKey="period" tick={AXIS_TICK} tickLine={false} axisLine={false} minTickGap={16} />
                <YAxis yAxisId="left" tick={AXIS_TICK} tickLine={false} axisLine={false} width={64} tickFormatter={v => (trendBar?.money ? currencyCompact(v) : numText(v))} />
                {trendBar && trendLine && <YAxis yAxisId="right" orientation="right" tick={AXIS_TICK} tickLine={false} axisLine={false} width={40} />}
                <Tooltip contentStyle={TOOLTIP_STYLE} formatter={(v, name) => (trendBar?.money && name === trendBar.name ? currencyCompact(v) : numText(v))} />
                {trendBar && <Bar yAxisId="left" dataKey={trendBar.key} name={trendBar.name} fill="#902A4A" radius={[3, 3, 0, 0]} maxBarSize={36} />}
                {trendLine && <Line yAxisId={trendBar ? 'right' : 'left'} type="monotone" dataKey={trendLine.key} name={trendLine.name} stroke="#D97706" strokeWidth={2} dot={false} />}
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </section>
      )}

      <div className="grid gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        {showTopSkus && (
          <section className="min-w-0 rounded-xl border border-border bg-surface">
            <div className="p-4 pb-0"><SectionTitle>Top SKUs</SectionTitle></div>
            <div className="max-h-[24rem] overflow-auto">
              <table className="finance-table">
                <thead>
                  <tr>
                    <th scope="col">SKU</th>
                    {mapped.revenue && <th scope="col" className="text-right">{revenueLabel}</th>}
                    {mapped.revenue && <th scope="col" className="text-right" title={`Share of ${revenueLabel.toLowerCase()}`}>{isReturnsFile ? 'Value share' : 'Share'}</th>}
                    {showUnits && <th scope="col" className="text-right">Units</th>}
                    {returnsBasis && <th scope="col" className="text-right">{returnsBasis === 'lines' ? 'Return lines' : 'Returns'}</th>}
                    {skuReturnPct && <th scope="col" className="text-right" title={returnsBasis === 'lines' ? 'Share of order lines returned (no quantity column)' : 'Share of units returned'}>Return %</th>}
                  </tr>
                </thead>
                <tbody>
                  {s.topSkus.map(k => (
                    <tr key={k.sku}>
                      <td className="max-w-[16rem]">
                        <p className="truncate font-medium text-ink" title={k.sku}>{k.sku}</p>
                        {k.product && <p className="truncate text-body-sm text-secondary" title={k.product}>{k.product}</p>}
                      </td>
                      {mapped.revenue && <td className="cell-amount">{currencyCompact(k.revenue)}</td>}
                      {mapped.revenue && <td className="cell-amount text-secondary">{pctText(k.share)}</td>}
                      {showUnits && <td className="cell-amount">{numText(k.quantity)}</td>}
                      {returnsBasis && <td className="cell-amount">{numText(k.returns)}</td>}
                      {skuReturnPct && (
                        <td className={`cell-amount ${k.returnRate >= (meta?.thresholds?.skuReturnRate ?? 0.35) ? 'font-medium text-rose-700' : ''}`}>{pctText(k.returnRate)}</td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}
        <div className="min-w-0 space-y-4">
          {(s.returnReasons || []).length > 0 && (
            <section className="rounded-xl border border-border bg-surface p-4">
              <SectionTitle>Return reasons</SectionTitle>
              <ul className="space-y-2">
                {(() => {
                  const max = Math.max(...s.returnReasons.map(x => x.count));
                  return s.returnReasons.map(x => (
                    <li key={x.reason}>
                      <div className="flex justify-between gap-2 text-sm"><span className="min-w-0 truncate text-ink" title={x.reason}>{x.reason}</span><span className="tabular-nums text-secondary">{numText(x.count)}</span></div>
                      <div className="mt-1 h-1.5 rounded-full bg-surface-container"><div className="h-1.5 rounded-full bg-amber-500" style={{ width: `${(x.count / max) * 100}%` }} /></div>
                    </li>
                  ));
                })()}
              </ul>
            </section>
          )}
          {(s.categories || []).length > 0 && categoryValue && (
            <section className="rounded-xl border border-border bg-surface p-4">
              <SectionTitle>Categories</SectionTitle>
              <ul className="divide-y divide-border">
                {s.categories.slice(0, 8).map(c => (
                  <li key={c.category} className="flex justify-between gap-2 py-1.5 text-sm">
                    <span className="min-w-0 truncate text-ink" title={c.category}>{c.category}</span>
                    <span className="tabular-nums text-secondary">{categoryValue(c)}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          <section className="rounded-xl border border-border bg-surface p-4">
            <SectionTitle>Recognised columns</SectionTitle>
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
              {Object.entries(mapped).map(([key, header]) => (
                <div key={key} className="contents">
                  <dt className="text-secondary">{fieldLabel(key)}</dt>
                  <dd className="min-w-0 truncate font-medium text-ink" title={header}>{header}</dd>
                </div>
              ))}
            </dl>
            {unmapped.length > 0 && (
              <p className="mt-2 text-body-sm text-secondary">Stored but not analysed: {unmapped.slice(0, 12).join(', ')}{unmapped.length > 12 ? ` +${unmapped.length - 12} more` : ''}</p>
            )}
          </section>
        </div>
      </div>

      <section>
        <SectionTitle>Stored data</SectionTitle>
        <ReportRows id={report.id} headers={report.headers} />
      </section>

      <ConfirmDialog
        open={confirmDelete}
        busy={deleting}
        title="Delete this report?"
        // A failure is shown in the open dialog: the page behind it is covered
        // by the backdrop and inert to assistive technology (aria-modal).
        description={(
          <>
            {`"${report.title}" and its ${numText(report.row_count)} stored rows will be removed permanently.`}
            {deleteError && <span className="mt-2 block font-medium text-rose-700" role="alert">Could not delete the report: {deleteError}</span>}
          </>
        )}
        confirmLabel="Delete"
        variant="danger"
        onClose={() => { if (!deleting) setConfirmDelete(false); }}
        onConfirm={doDelete}
      />
    </div>
  );
}

/* ── Portfolio overview ───────────────────────────────────────────────────── */
function Overview({ marketplace, onImport, onClearFilters, canImport, meta }) {
  const { data, loading, error } = useFetch(() => fetchMpAnalysisOverview(marketplace), [marketplace]);
  if (loading) return <div className="space-y-4"><SkeletonKpiGrid count={3} /><SkeletonTable rows={5} /></div>;
  if (error) return <p className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-700" role="alert">{errorText(error)}</p>;

  // A marketplace filter with nothing on file is not an empty library: say so
  // and offer the way out, and keep the first-run screen for a real empty one.
  if (!data?.reportCount && marketplace) {
    return (
      <div className="rounded-xl border border-dashed border-border bg-surface p-8 text-center">
        <span className="material-symbols-outlined text-[32px] text-outline" aria-hidden="true">filter_alt_off</span>
        <h2 className="mt-2 font-display text-headline-md text-ink">No reports match these filters.</h2>
        <p className="mx-auto mt-1 max-w-xl text-sm text-secondary">No stored report is from {titleCase(marketplace)}.</p>
        <button type="button" onClick={onClearFilters} className="mt-5 rounded-lg border border-border px-4 py-2 text-sm font-medium text-ink hover:bg-surface-container-low">Clear filters</button>
      </div>
    );
  }

  if (!data?.reportCount) {
    return (
      <div className="rounded-xl border border-dashed border-border bg-surface p-8 text-center">
        <span className="material-symbols-outlined text-[32px] text-outline" aria-hidden="true">insights</span>
        <h2 className="mt-2 font-display text-headline-md text-ink">Build your report library</h2>
        <p className="mx-auto mt-1 max-w-xl text-sm text-secondary [text-wrap:pretty]">
          Import sales, returns, settlement, ads, inventory or traffic reports from any marketplace. Each file is stored in full, so you can search it later. You also get its key insights and an action plan straight away.
        </p>
        <ul className="mx-auto mt-4 flex max-w-xl flex-wrap justify-center gap-2">
          {(meta?.reportTypes || []).map(t => <li key={t.key} className="rounded-full border border-border px-2.5 py-0.5 text-xs text-secondary">{t.label}</li>)}
        </ul>
        {canImport ? (
          <button type="button" onClick={onImport} className="mt-5 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-on-primary hover:bg-indigo-dark">Import the first report</button>
        ) : (
          <p className="mt-4 text-body-sm text-secondary">Ask an operator or admin to import reports.</p>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <KPICard title="Reports on file" value={numText(data.reportCount)} compact />
        <KPICard title="Marketplaces" value={numText(data.marketplaces.length)} compact />
        <KPICard title="Portfolio return rate" value={pctText(data.portfolioReturnRate)} sub="latest sales/returns reports" compact />
        <KPICard title="Critical findings" value={numText(data.marketplaces.reduce((n, m) => n + m.criticalInsights, 0))} color="danger" compact />
      </div>

      <section className="rounded-xl border border-border bg-surface">
        <div className="p-4 pb-0"><SectionTitle aside={<span className="text-body-sm text-secondary">Latest report of each type</span>}>Marketplace comparison</SectionTitle></div>
        <div className="overflow-x-auto">
          <table className="finance-table">
            <thead>
              <tr>
                <th scope="col">Marketplace</th>
                <th scope="col" className="text-right">Revenue</th>
                <th scope="col" className="text-right">Return rate</th>
                <th scope="col" className="text-right">Fee rate</th>
                <th scope="col" className="text-right">ACoS</th>
                <th scope="col" className="text-right">Critical</th>
                <th scope="col" className="text-right">Latest import</th>
              </tr>
            </thead>
            <tbody>
              {data.marketplaces.map(m => (
                <tr key={m.marketplace}>
                  <td className="font-medium text-ink">{titleCase(m.marketplace)} <span className="text-body-sm text-secondary tabular-nums">· {m.reports} report{m.reports > 1 ? 's' : ''}</span></td>
                  <td className="cell-amount">{m.revenue ? currencyCompact(m.revenue) : '—'}</td>
                  <td className="cell-amount">{pctText(m.returnRate)}</td>
                  <td className="cell-amount">{pctText(m.feeRate)}</td>
                  <td className="cell-amount">{pctText(m.acos)}</td>
                  <td className={`cell-amount ${m.criticalInsights ? 'font-medium text-rose-700' : ''}`}>{m.criticalInsights}</td>
                  <td className="cell-amount text-secondary">{formatDateFull(m.latestUpload)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {data.insights.length > 0 && (
        <section>
          <SectionTitle>Cross-marketplace insights</SectionTitle>
          <div className="grid gap-3 lg:grid-cols-2">{data.insights.map(i => <InsightCard key={i.id} insight={i} />)}</div>
        </section>
      )}

      <section>
        <SectionTitle aside={<span className="text-body-sm text-secondary">Most severe first, across every latest report</span>}>Action plan</SectionTitle>
        <ActionPlan plan={data.actionPlan} />
      </section>
    </div>
  );
}

/* ── Page ─────────────────────────────────────────────────────────────────── */
export default function MarketplaceAnalysisPage() {
  const { user } = useAuth();
  const canImport = hasRole(user?.role, OPS_ROLES);
  const canDelete = user?.role === 'admin';
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedId = parseReportId(searchParams.get('report'));
  const query = searchParams.get('q') || '';
  const marketplace = searchParams.get('mp') || '';
  const reportType = searchParams.get('type') || '';
  const from = searchParams.get('from') || '';
  const to = searchParams.get('to') || '';
  const [showImport, setShowImport] = useState(false);
  const [libraryVersion, setLibraryVersion] = useState(0);
  const [notice, setNotice] = useState(null); // { text, warn }

  const { data: meta } = useFetch(() => fetchMpAnalysisMeta(), []);
  const { data: overviewMeta, refetch: refetchMarketplaces } = useFetch(() => fetchMpAnalysisOverview(''), []);

  // react-router 6 hands a functional updater the params of the render that
  // created that `setSearchParams`, not the live URL. A callback that outlives
  // its render (an import resolving 40 s later) or two updates in one handler
  // would rebuild the URL from a stale snapshot and drop the user's newer
  // changes. So the newest params and setter live in refs, every change is
  // applied on top of the newest params, and the ref is advanced at once so a
  // second update in the same tick builds on the first.
  const paramsRef = useRef(searchParams);
  const seenParamsRef = useRef(searchParams);
  if (seenParamsRef.current !== searchParams) {
    // The URL changed (navigation committed, or Back/Forward): adopt it.
    seenParamsRef.current = searchParams;
    paramsRef.current = searchParams;
  }
  const setSearchParamsRef = useRef(setSearchParams);
  setSearchParamsRef.current = setSearchParams;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const setParams = useCallback(changes => {
    // An import that finishes after the user left the page must not pull them back.
    if (!mountedRef.current) return;
    setSearchParamsRef.current(() => {
      const next = new URLSearchParams(paramsRef.current);
      for (const [key, value] of Object.entries(changes)) {
        if (value) next.set(key, String(value)); else next.delete(key);
      }
      paramsRef.current = next;
      return next;
    }, { replace: !('report' in changes) });
  }, []);
  const setParam = useCallback((key, value) => setParams({ [key]: value }), [setParams]);

  const select = useCallback(id => setParam('report', id), [setParam]);
  const clearPeriod = useCallback(() => setParams({ from: '', to: '' }), [setParams]);
  const clearFilters = useCallback(() => setParams({ q: '', mp: '', type: '', from: '', to: '' }), [setParams]);
  const marketplaces = useMemo(() => overviewMeta?.availableMarketplaces || [], [overviewMeta]);

  return (
    <div className="space-y-5">
      <PageHeader
        title="Marketplace Analysis"
        subtitle="Import reports from any marketplace, keep them searchable, and turn each one into insights and an action plan."
      >
        {canImport && !showImport && (
          <button type="button" onClick={() => setShowImport(true)} className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-on-primary shadow-sm hover:bg-indigo-dark">
            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">upload</span>
            Import report
          </button>
        )}
      </PageHeader>

      {notice && (
        <div className={`flex items-center justify-between gap-3 rounded-lg border px-4 py-2.5 text-sm ${notice.warn ? 'border-amber-200 bg-amber-50 text-amber-900' : 'border-emerald-200 bg-emerald-50 text-emerald-800'}`} role="status">
          <span>{notice.text}</span>
          <button type="button" onClick={() => setNotice(null)} className={notice.warn ? 'text-amber-800 hover:text-amber-950' : 'text-emerald-700 hover:text-emerald-900'} aria-label="Dismiss">
            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">close</span>
          </button>
        </div>
      )}

      {showImport && (
        <ImportPanel
          meta={meta}
          onClose={inFlight => {
            setShowImport(false);
            if (inFlight) setNotice({ warn: true, text: 'The form was closed while the file was uploading. The import may still finish on the server; if it does, the report appears in the library.' });
          }}
          onOpenExisting={id => { setShowImport(false); select(id); }}
          onImported={res => {
            setShowImport(false);
            setNotice({ text: `Imported ${numText(res.rows)} rows and found ${res.insights} insight${res.insights === 1 ? '' : 's'}.` });
            refetchMarketplaces();
            setLibraryVersion(v => v + 1);
            select(res.id);
          }}
          // An import whose form was closed: list it, but leave the screen alone.
          onStoredAfterClose={() => { refetchMarketplaces(); setLibraryVersion(v => v + 1); }}
        />
      )}

      <div className="grid gap-5 lg:grid-cols-[22rem_minmax(0,1fr)]">
        <Library
          meta={meta}
          selectedId={selectedId}
          onSelect={select}
          query={query}
          setQuery={v => setParam('q', v)}
          marketplace={marketplace}
          setMarketplace={v => setParam('mp', v)}
          reportType={reportType}
          setReportType={v => setParam('type', v)}
          from={from}
          setFrom={v => setParam('from', v)}
          to={to}
          setTo={v => setParam('to', v)}
          onClearPeriod={clearPeriod}
          onClearFilters={clearFilters}
          marketplaces={marketplaces}
          refreshKey={libraryVersion}
        />
        <section className="min-w-0" aria-label="Report analysis">
          {selectedId ? (
            <ReportDetail
              key={selectedId}
              id={selectedId}
              meta={meta}
              canDelete={canDelete}
              onBack={() => select('')}
              onDeleted={() => { setNotice({ text: 'Report deleted.' }); refetchMarketplaces(); setLibraryVersion(v => v + 1); select(''); }}
            />
          ) : (
            <Overview marketplace={marketplace} meta={meta} canImport={canImport} onImport={() => setShowImport(true)} onClearFilters={clearFilters} />
          )}
        </section>
      </div>
    </div>
  );
}
