import { useState, useRef, useCallback, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { useFilters } from '../context/FilterContext';
import useFetch from '../hooks/useFetch';
import { fetchSummary, searchOrder } from '../api/client';
import KPICard from '../components/KPICard';
import PageHeader from '../components/PageHeader';
import ReportError from '../components/ReportError';
import { SkeletonKpiCard } from '../components/Skeleton';
import { currency, pct, num } from '../utils/format';
import { marketplaceLabel } from '../utils/marketplaceLabels';
import { outstandingHref } from '../utils/outstandingLinks';

// ── Helpers ───────────────────────────────────────────────────────────────────
const fmtK = (v) => { const n = +v; if (!n) return '₹0'; if (Math.abs(n) >= 100000) return `₹${(n/100000).toFixed(1)}L`; if (Math.abs(n) >= 1000) return `₹${(n/1000).toFixed(1)}K`; return `₹${n}`; };

// ── Order Search ──────────────────────────────────────────────────────────────
function OrderSearch() {
  const [query, setQuery]     = useState('');
  const [results, setResults] = useState(null);
  const [error, setError]     = useState(null);
  const [loading, setLoading] = useState(false);
  const [open, setOpen]       = useState(false);
  const debounce              = useRef(null);
  // Survives Strict Mode double-mount and a fast unmount so we don't call
  // setState after the component is gone (the previous code warned in the
  // console after navigating away within the 420 ms debounce window).
  const mounted               = useRef(true);
  // Increments on every search; the in-flight handler ignores its own setState
  // calls if a newer search has started, so a slower earlier request cannot
  // overwrite a newer query's results or error.
  const latestReqId           = useRef(0);

  useEffect(() => () => {
    mounted.current = false;
    if (debounce.current) clearTimeout(debounce.current);
  }, []);

  const runSearch = useCallback(async (q) => {
    if (q.length < 3) { setResults(null); setError(null); setOpen(false); return; }
    const reqId = ++latestReqId.current;
    setLoading(true);
    try {
      const data = await searchOrder(q);
      if (!mounted.current || reqId !== latestReqId.current) return;
      setResults(data);
      setError(null);
      setOpen(true);
    } catch (e) {
      if (!mounted.current || reqId !== latestReqId.current) return;
      // Distinguish a real network failure from "no rows matched" — the
      // previous code conflated the two and showed "No results for 'foo'".
      setResults(null);
      setError(e?.response?.data?.error || e?.message || 'Search failed. Please retry.');
      setOpen(true);
    }
    if (mounted.current && reqId === latestReqId.current) setLoading(false);
  }, []);

  function handleChange(e) {
    const q = e.target.value;
    setQuery(q);
    if (debounce.current) clearTimeout(debounce.current);
    debounce.current = setTimeout(() => runSearch(q.trim()), 420);
  }

  function handleKeyDown(e) {
    if (e.key === 'Enter') {
      if (debounce.current) clearTimeout(debounce.current);
      runSearch(query.trim());
    }
    if (e.key === 'Escape') { setOpen(false); }
  }

  const hasResults = results && (results.orders?.length || results.settlements?.length || results.returns?.length);
  const dropdownId = 'order-search-results';

  return (
    <div className="relative w-full max-w-sm">
      {/* Input */}
      <div className="relative">
        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-outline">
          <svg aria-hidden="true" className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-4.35-4.35M17 11A6 6 0 115 11a6 6 0 0112 0z" /></svg>
        </span>
        {loading && (
          <span className="absolute right-3 top-1/2 -translate-y-1/2">
            <svg aria-hidden="true" className="w-3.5 h-3.5 animate-spin text-primary" viewBox="0 0 24 24" fill="none"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" /><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" /></svg>
          </span>
        )}
        <input
          type="text"
          value={query}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          onFocus={() => (hasResults || error) && setOpen(true)}
          placeholder="Search order ID or item ID…"
          aria-label="Search order by ID or item ID"
          role="combobox"
          aria-expanded={open}
          aria-controls={dropdownId}
          aria-autocomplete="list"
          autoComplete="off"
          spellCheck="false"
          className="w-full pl-9 pr-9 py-2 text-sm rounded-xl border border-border bg-surface shadow-sm focus:outline-none focus:ring-2 focus:ring-primary placeholder-outline-variant"
        />
      </div>

      {/* Results dropdown */}
      {open && (
        <div
          id={dropdownId}
          role="listbox"
          aria-label="Order search results"
          className="absolute z-[100] top-full mt-2 left-0 right-0 bg-surface rounded-xl shadow-2xl border border-border overflow-hidden max-h-[500px] overflow-y-auto"
        >
          {error ? (
            <div role="alert" aria-live="polite" className="px-4 py-4 flex items-start gap-2 bg-rose-50 border-b border-rose-100">
              <span className="material-symbols-outlined text-rose-600 text-[18px] leading-none mt-0.5" aria-hidden="true">error</span>
              <div className="text-xs text-rose-800">
                <p className="font-semibold">Search failed</p>
                <p className="mt-0.5 font-mono">{error}</p>
              </div>
            </div>
          ) : !hasResults ? (
            <p className="text-xs text-outline text-center py-6">No results for "{query}"</p>
          ) : (
            <div className="divide-y divide-border">

              {/* Orders section */}
              {results.orders?.length > 0 && (
                <div>
                  <p className="text-xs font-semibold text-outline uppercase tracking-wider px-4 pt-3 pb-1.5">Orders ({results.orders.length})</p>
                  {results.orders.map((o, i) => (
                    <div key={i} className="px-4 py-3 hover:bg-surface-container-low transition-colors">
                      <div className="flex items-start justify-between gap-2 mb-1">
                        <div className="min-w-0">
                          <span className="font-mono text-[12px] text-primary font-medium">{o.order_item_id}</span>
                          {o.order_id && o.order_id !== o.order_item_id && (
                            <span className="text-xs text-outline ml-1.5">order: {o.order_id}</span>
                          )}
                        </div>
                        <span className={`text-xs font-semibold px-2 py-0.5 rounded-full shrink-0 ${
                          (o.orders_status || '').toLowerCase().includes('deliver') ? 'bg-emerald-100 text-emerald-700' :
                          (o.orders_status || '').toLowerCase().includes('cancel') ? 'bg-rose-100 text-rose-700' :
                          'bg-surface-container text-secondary'
                        }`}>{o.orders_status || '—'}</span>
                      </div>
                      <div className="flex flex-wrap gap-x-4 gap-y-0.5 text-xs text-secondary">
                        <span>{o.sku || '—'}</span>
                        <span className="text-outline">·</span>
                        <span>{o.category || '—'}</span>
                        <span className="text-outline">·</span>
                        <span className="capitalize">{o.marketplace}</span>
                        <span className="text-outline">·</span>
                        <span>{o.order_date?.slice(0, 10) || '—'}</span>
                        <span className="text-outline">·</span>
                        <span className="font-semibold text-ink">{fmtK(o.final_invoice_amount)}</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Settlement rows */}
              {results.settlements?.length > 0 && (
                <div>
                  <p className="text-xs font-semibold text-outline uppercase tracking-wider px-4 pt-3 pb-1.5">Settlement Rows ({results.settlements.length})</p>
                  <div className="overflow-x-auto">
                    <table className="finance-table">
                      <thead>
                        <tr className="text-outline border-b border-border">
                          <th className="text-left px-4 py-2 font-medium">Order Item ID</th>
                          <th className="text-left px-4 py-2 font-medium">Date</th>
                          <th className="text-left px-4 py-2 font-medium">NEFT</th>
                          <th className="text-right px-4 py-2 font-medium">Bank Settle</th>
                          <th className="text-right px-4 py-2 font-medium">SPF</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border">
                        {results.settlements.map((s, i) => (
                          <tr key={i} className="hover:bg-surface-container-low">
                            <td className="cell-id">{s.order_item_id}</td>
                            <td className="text-secondary whitespace-nowrap">{s.payment_date || '—'}</td>
                            <td className="cell-id truncate max-w-[80px]">{s.neft_id || '—'}</td>
                            <td className={`cell-amount font-semibold ${+s.bank_settlement >= 0 ? 'text-success' : 'text-danger'}`}>{fmtK(s.bank_settlement)}</td>
                            <td className="cell-amount text-primary">{+s.protection_fund > 0 ? fmtK(s.protection_fund) : '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* Returns section */}
              {results.returns?.length > 0 && (
                <div>
                  <p className="text-xs font-semibold text-outline uppercase tracking-wider px-4 pt-3 pb-1.5">Returns ({results.returns.length})</p>
                  {results.returns.map((r, i) => (
                    <div key={i} className="px-4 py-2.5 hover:bg-surface-container-low flex items-center gap-3">
                      <span className="h-2 w-2 rounded-full bg-rose-400 shrink-0" />
                      <div className="flex-1 min-w-0 text-xs">
                        <span className="font-mono text-[12px] font-medium text-secondary">{r.order_item_id}</span>
                        <span className="text-outline ml-2">{r.return_type}</span>
                        {r.return_reason && <span className="text-outline ml-2">· {r.return_reason}</span>}
                      </div>
                      <span className="text-xs text-outline shrink-0">{r.return_date?.slice(0, 10) || '—'}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
          {/* Close strip */}
          <div className="border-t border-border px-4 py-2 flex justify-end">
            <button onClick={() => setOpen(false)} className="text-xs text-outline hover:text-secondary">Close</button>
          </div>
        </div>
      )}
    </div>
  );
}

export default function Dashboard() {
  const { filters, refreshKey } = useFilters();
  const dep = [JSON.stringify(filters), refreshKey];
  const reportFilters = { ...filters, _refresh: refreshKey || undefined };

  // Sales Analysis owns the sales charts; this page reads only the shared /summary.
  const { data: summary, loading: firstLoad, stale, error, errorStatus, refetch } = useFetch(() => fetchSummary(reportFilters), dep);
  // After a filter change the old totals belong to the previous selection.
  const loading = firstLoad || stale;
  const snapshotTitleRef = useRef(null);

  const resolvedReturns = (+summary?.goodReturns || 0) + (+summary?.badReturns || 0);
  const recoveryRate = resolvedReturns > 0
    ? ((+summary.goodReturns || 0) / resolvedReturns) * 100
    : 0;

  return (
    <div className="space-y-6 max-w-[1600px]">
      <PageHeader title="Dashboard" subtitle={marketplaceLabel(filters.marketplace)}>
        <OrderSearch />
      </PageHeader>

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
        <section aria-labelledby="sales-snapshot-title" className="xl:col-span-2 bg-surface rounded-xl border border-border p-4">
          <div className="flex items-center justify-between gap-2 mb-3">
            <h2 id="sales-snapshot-title" ref={snapshotTitleRef} tabIndex={-1} className="text-sm font-semibold text-ink">Sales snapshot</h2>
            <Link to="/sales" className="text-xs font-semibold text-primary hover:underline">Open Sales Analysis</Link>
          </div>
          {error ? (
            <ReportError msg={error} status={errorStatus} onRetry={refetch} focusRef={snapshotTitleRef} />
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4" aria-busy={loading || undefined}>
              {loading ? (
                Array.from({ length: 3 }).map((_, i) => <SkeletonKpiCard key={i} />)
              ) : (
                <>
                  <KPICard compact title="Total Orders" value={num(summary?.totalOrders)} />
                  <KPICard compact title="Gross Revenue" value={currency(summary?.totalRevenue)} />
                  <KPICard compact title="Bank Received" value={currency(summary?.bankReceived ?? summary?.myShare)} />
                </>
              )}
            </div>
          )}
        </section>

        <section aria-labelledby="returns-health-title" className="bg-surface rounded-xl border border-border p-4">
          <h2 id="returns-health-title" className="text-sm font-semibold text-ink mb-3">Returns health</h2>
          {error ? (
            <p className="text-sm text-secondary">Not available until the summary loads.</p>
          ) : (
            <div className="grid grid-cols-2 gap-4" aria-busy={loading || undefined}>
              {loading ? (
                Array.from({ length: 2 }).map((_, i) => <SkeletonKpiCard key={i} />)
              ) : (
                <>
                  <KPICard
                    title="Return Rate"
                    value={pct(summary?.returnRate)}
                    sub={
                      <>
                        <span>{num(summary?.customerReturns || 0)} customer · {num(summary?.courierReturns || 0)} courier</span>
                        <span className="block text-xs text-outline">{currency(summary?.totalRefunds)} refunded</span>
                      </>
                    }
                    color="rose"
                  />
                  <KPICard
                    title="Recovery Rate"
                    value={`${recoveryRate.toFixed(1)}%`}
                    sub={`${num(summary?.goodReturns || 0)} good · ${num(summary?.badReturns || 0)} bad`}
                    color={recoveryRate > 70 ? 'emerald' : recoveryRate >= 50 ? 'amber' : 'rose'}
                    icon={<TrendingUpIcon />}
                  />
                </>
              )}
            </div>
          )}
        </section>
      </div>

      <p className="text-xs text-secondary">
        Unsettled orders and ageing:{' '}
        <Link to={outstandingHref(filters)} className="font-semibold text-primary hover:underline">Outstanding Payments</Link>
      </p>
    </div>
  );
}

function TrendingUpIcon()  { return <svg aria-hidden="true" className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 17l6-6 4 4 8-8M15 7h6v6" /></svg>; }
