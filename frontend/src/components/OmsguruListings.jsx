import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchOmsguruListings } from '../api/client';
import ReportError from './ReportError';
import { marketplaceName } from '../utils/marketplaceLabels';
import { formatNumber, num } from '../utils/format';

const FIELD = 'min-h-10 rounded-lg border border-border bg-surface px-3 text-xs text-ink';
const HEADS = ['Marketplace', 'Listing ID', 'Seller SKU', 'VB EXPORT SKU', 'Category', 'Title', 'Price'];

// Channel listings fetched from OMSGuru, with the VB EXPORT SKU each one resolves to here.
export default function OmsguruListings({ id: regionId, marketplaces, refreshKey }) {
  const [marketplace, setMarketplace] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [result, setResult] = useState(null);
  const [failure, setFailure] = useState(null);
  const requestRef = useRef(0);
  const regionRef = useRef(null);

  const load = useCallback(async () => {
    const id = ++requestRef.current;
    setFailure(null);
    setResult(null);
    try {
      const next = await fetchOmsguruListings({ marketplace: marketplace || undefined, search: search || undefined, page });
      if (id === requestRef.current) setResult(next);
    } catch (e) {
      if (id === requestRef.current) setFailure({ msg: e?.response?.data?.error || e.message, status: e?.response?.status ?? 0 });
    }
  }, [marketplace, search, page]);

  // Waits for typing to stop: each request searches every listing.
  useEffect(() => {
    setResult(null);
    setFailure(null);
    const timer = setTimeout(load, 300);
    return () => clearTimeout(timer);
  }, [load, refreshKey]);
  const pages = result ? Math.max(1, Math.ceil(result.total / result.pageSize)) : 1;

  return (
    <div id={regionId} ref={regionRef} tabIndex={-1} className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label="Marketplace" value={marketplace} onChange={e => { setMarketplace(e.target.value); setPage(1); }} className={FIELD}>
          <option value="">All marketplaces</option>
          {marketplaces.map(m => <option key={m.marketplace} value={m.marketplace}>{marketplaceName(m.marketplace)}</option>)}
        </select>
        <input
          type="search" aria-label="Search listings" placeholder="Listing ID, seller SKU or VB EXPORT SKU"
          value={search} onChange={e => { setSearch(e.target.value); setPage(1); }} className={`${FIELD} w-72 max-w-full`}
        />
        {result && <span className="text-xs text-secondary ml-auto whitespace-nowrap">{num(result.total)} listings</span>}
      </div>

      {failure && <ReportError msg={failure.msg} status={failure.status} onRetry={load} focusRef={regionRef} />}
      {!failure && !result && <p role="status" className="text-xs text-secondary">Loading listings…</p>}
      {result && !result.data.length && <p className="text-xs text-secondary">No listings match.</p>}
      {result?.data.length > 0 && (
        <div className="overflow-x-auto rounded-lg border border-border">
          <table className="w-full text-xs">
            <thead className="bg-surface-container-low text-secondary">
              <tr>{HEADS.map(head => <th key={head} scope="col" className={`px-3 py-2 font-medium whitespace-nowrap ${head === 'Price' ? 'text-right' : 'text-left'}`}>{head}</th>)}</tr>
            </thead>
            <tbody className="divide-y divide-border">
              {result.data.map(row => (
                <tr key={row.row_id}>
                  <td className="px-3 py-2 whitespace-nowrap">
                    <span className="text-ink">{marketplaceName(row.marketplace)}</span>
                    <span className="block text-2xs text-secondary">{row.account_name}</span>
                  </td>
                  <td className="px-3 py-2 font-mono">{row.listing_id}</td>
                  <td className="px-3 py-2 font-mono">{row.seller_sku}</td>
                  <td className="px-3 py-2 font-mono">
                    {row.vb_export_sku || <span className="font-sans text-amber-700">Not mapped</span>}
                    {row.vb_export_sku && row.omsguru_sku && row.vb_export_sku !== row.omsguru_sku && (
                      <span className="block text-2xs text-secondary">OMSGuru: {row.omsguru_sku}</span>
                    )}
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap">{row.category || '—'}</td>
                  <td className="px-3 py-2 min-w-56 text-secondary">{row.title}</td>
                  <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">{formatNumber(row.retail_price, 2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {result && pages > 1 && (
        <div className="flex items-center justify-end gap-2 text-xs text-secondary">
          <button type="button" disabled={page <= 1} onClick={() => setPage(p => p - 1)} className={`${FIELD} disabled:opacity-60`}>Previous</button>
          <span className="whitespace-nowrap">Page {page} of {num(pages)}</span>
          <button type="button" disabled={page >= pages} onClick={() => setPage(p => p + 1)} className={`${FIELD} disabled:opacity-60`}>Next</button>
        </div>
      )}
    </div>
  );
}
