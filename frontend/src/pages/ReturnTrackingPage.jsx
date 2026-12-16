import React, { useMemo, useRef, useState } from 'react';
import { Hourglass } from 'lucide-react';
import {
  fetchReturnsTracker,
  downloadReturnsTemplate,
  uploadReturnsReceived,
  fetchReturnsReceivedSummary
} from '../api/client';
import KPICard from '../components/KPICard';
import useFetch from '../hooks/useFetch';

// `xlsx` is ~430 kB. We only need it when the user clicks "Upload received".
// Loading it on demand keeps the ReturnTrackingPage chunk under 30 kB and
// trims the network cost of opening the page in the first place.
let xlsxModulePromise = null;
function loadXlsx() {
  if (!xlsxModulePromise) xlsxModulePromise = import('xlsx');
  return xlsxModulePromise;
}

export default function ReturnTrackingPage() {
  const [filter, setFilter]       = useState('all');
  const [page, setPage]           = useState(1);
  const [uploading, setUploading] = useState(false);
  const [uploadMsg, setUploadMsg] = useState(null);
  const fileRef                   = useRef(null);
  const PAGE_SIZE = 100;
  const trackerRequest = useMemo(() => ({ filter, page }), [filter, page]);
  const {
    data: trackerData,
    loading,
    error: trackerError,
    refetch: refetchTracker,
  } = useFetch(
    () => fetchReturnsTracker(trackerRequest.filter, null, trackerRequest.page, PAGE_SIZE),
    [filter, page],
  );
  const { data: summary, error: summaryError, refetch: refetchSummary } = useFetch(
    () => fetchReturnsReceivedSummary(),
    [],
  );
  const rows = trackerData?.data || [];
  const total = trackerData?.total || 0;
  const error = trackerError || summaryError;

  const handleDownload = async () => {
    try {
      const blob = await downloadReturnsTemplate();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `returns-tracker-${new Date().toISOString().slice(0, 10)}.xlsx`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (e) { alert('Download failed: ' + e.message); }
  };

  const handleUpload = async (file) => {
    if (!file) return;
    setUploading(true);
    setUploadMsg(null);
    try {
      const XLSX = await loadXlsx();
      const buf = await file.arrayBuffer();
      // raw: keep the text of HTML-table ".xls" files as written. Parsed, long
      // order item IDs lose digits and "05-04-2026" becomes a 1910 date before
      // the server sees it. XLSX/XLS cells are typed and read the same either way.
      const wb = XLSX.read(buf, { type: 'array', raw: true });
      const sheetName = wb.SheetNames[0];
      const ws = wb.Sheets[sheetName];
      const rawRows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
      
      const headers = rawRows[0] || [];
      const dataRows = rawRows.slice(1).filter(r => r.some(c => c !== ''));
      
      const CHUNK_SIZE = 5000;
      if (dataRows.length > CHUNK_SIZE) {
        let inserted = 0;
        let skipped = 0;
        for (let i = 0; i < dataRows.length; i += CHUNK_SIZE) {
          const chunkRows = dataRows.slice(i, i + CHUNK_SIZE);
          const percent = Math.round((i / dataRows.length) * 100);
          setUploadMsg({ ok: true, text: `Uploading batch ${Math.floor(i/CHUNK_SIZE) + 1} of ${Math.ceil(dataRows.length/CHUNK_SIZE)} (${percent}%)...` });
          
          const chunkWs = XLSX.utils.aoa_to_sheet([headers, ...chunkRows]);
          const chunkBw = XLSX.utils.book_new();
          XLSX.utils.book_append_sheet(chunkBw, chunkWs, sheetName);
          const chunkBuf = XLSX.write(chunkBw, { type: 'array', bookType: 'xlsx' });
          const chunkBlob = new Blob([chunkBuf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
          const chunkFile = new File([chunkBlob], `part_${Math.floor(i/CHUNK_SIZE) + 1}_${file.name}`, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
          
          const fd = new FormData();
          fd.append('file', chunkFile);
          const r = await uploadReturnsReceived(fd);
          inserted += (r.inserted || 0);
          skipped += (r.skipped || 0);
        }
        setUploadMsg({ ok: true, text: `✓ Uploaded in batches: ${inserted} new/updated, ${skipped} skipped` });
      } else {
        const fd = new FormData();
        fd.append('file', file);
        const r = await uploadReturnsReceived(fd);
        setUploadMsg({ ok: true, text: `✓ Uploaded: ${r.inserted || 0} new, ${r.updated || 0} updated` });
      }
      refetchTracker();
      refetchSummary();
    } catch (e) {
      setUploadMsg({ ok: false, text: 'Upload failed: ' + (e.response?.data?.error || e.message) });
    } finally { setUploading(false); if (fileRef.current) fileRef.current.value = ''; }
  };

  const totalPages = Math.ceil(total / PAGE_SIZE);

  return (
    <div className="p-6 bg-surface-container-low min-h-screen text-ink">
      <div className="mb-6">
        <h1 className="font-display text-headline-lg font-semibold text-ink">Returns & SPF Tracking</h1>
        <p className="text-sm text-secondary mt-1">Manage return conditions and track SPF claims order by order.</p>
      </div>
      <div className="space-y-4">
      {error && (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          <span>{trackerData || summary ? `Showing the last verified return data. ${error}` : error}</span>
          <button onClick={() => { refetchTracker(); refetchSummary(); }} className="shrink-0 rounded-lg border border-rose-200 bg-surface px-3 py-1.5 text-xs font-medium text-rose-700">Retry</button>
        </div>
      )}
      {/* KPI bar */}
      {summary && (
        <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-6 gap-3">
          <KPICard label="Total returns"  value={summary.total       || 0} color="indigo"  sub="all return requests" />
          <KPICard label="Received"       value={summary.received    || 0} color="emerald" sub="confirmed received" />
          <KPICard label="Not received"   value={summary.notReceived || 0} color="amber"   sub="awaiting receipt" />
          <KPICard label="Good condition" value={summary.good        || 0} color="emerald" sub="resaleable" />
          <KPICard label="Bad / damaged"  value={summary.bad         || 0} color="rose"    sub="damaged returns" />
          <KPICard label="SPF pending"    value={summary.spfPending  || 0} color="amber"   sub="bad + no SPF" />
        </div>
      )}

      {/* Info note about template */}
      <div className="flex items-start gap-2 bg-blue-50 border border-blue-200 rounded-lg px-4 py-3 text-xs text-blue-800">
        <span className="material-symbols-outlined mt-0.5 shrink-0 text-[18px]" aria-hidden="true">info</span>
        <span>
          Download the Excel template pre-filled with all return orders → fill columns O–R (Received?, Condition, Date, Notes) →
          upload back. <strong className="font-medium">Condition: Good</strong> = no issue. <strong className="font-medium">Bad</strong> = damaged; system will auto-check if SPF
          (seller protection fund) was received in <code>fk_settlement_orders.protection_fund</code>.
        </span>
      </div>

      {/* Action bar */}
      <div className="flex items-center gap-3 flex-wrap">
        <div className="flex gap-1 bg-surface-container rounded-lg p-1">
          {[['all', 'All'], ['not-received', 'Not received'], ['bad', 'Bad returns'], ['spf-pending', 'SPF pending']].map(([v, l]) => (
            <button key={v} type="button" onClick={() => { setFilter(v); setPage(1); }}
              aria-pressed={filter === v}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-primary/40 ${filter === v ? 'bg-surface text-ink shadow-sm' : 'text-secondary hover:text-ink'}`}
            >{l}</button>
          ))}
        </div>
        <div className="ml-auto flex items-center gap-2">
          <button type="button" onClick={handleDownload}
            className="flex items-center gap-1.5 text-xs px-3 py-1.5 bg-primary-container text-primary border border-primary rounded-lg hover:bg-primary-container font-medium transition-colors focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">download</span>
            Download template
          </button>
          <input ref={fileRef} type="file" accept=".xlsx,.xls" className="hidden"
            onChange={e => handleUpload(e.target.files[0])} />
          <button type="button" onClick={() => fileRef.current?.click()} disabled={uploading} aria-busy={uploading}
            className="flex items-center gap-1.5 text-xs px-3 py-1.5 bg-emerald-50 text-emerald-700 border border-emerald-200 rounded-lg hover:bg-emerald-100 font-medium transition-colors disabled:opacity-60 focus-visible:ring-2 focus-visible:ring-emerald-400"
          >
            <span className={`material-symbols-outlined text-[16px] ${uploading ? 'animate-spin' : ''}`} aria-hidden="true">{uploading ? 'progress_activity' : 'upload'}</span>
            {uploading ? 'Uploading…' : 'Upload returns'}
          </button>
        </div>
      </div>

      {/* Upload feedback */}
      {uploadMsg && (
        <div className={`px-4 py-2.5 rounded-lg text-sm flex items-center gap-2 ${uploadMsg.ok ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-rose-50 text-rose-700 border border-rose-200'}`}>
          {uploadMsg.text}
          <button type="button" onClick={() => setUploadMsg(null)} aria-label="Dismiss upload message" className="ml-auto flex h-7 w-7 items-center justify-center rounded-md text-outline hover:bg-surface hover:text-secondary focus-visible:ring-2 focus-visible:ring-primary/40">
            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">close</span>
          </button>
        </div>
      )}

      {/* Table */}
      <div className="bg-surface rounded-xl border border-border overflow-hidden">
        <div className="px-5 py-3 border-b border-border flex items-center justify-between">
          <h3 className="text-sm font-semibold text-ink">Return tracker</h3>
          <span className="text-xs text-secondary tabular-nums">{total.toLocaleString()} returns · page {page} of {totalPages || 1}</span>
        </div>
        {loading && !trackerData ? (
          <div className="p-8 text-center text-secondary text-sm animate-pulse">Loading returns…</div>
        ) : rows.length === 0 ? (
          <div className="p-8 text-center text-secondary text-sm">No returns found for this filter</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="bg-surface-container-low border-b border-border">
                  {['Order ID','Order item ID','SKU','Category','Return type','Marketplace status','Return date','Order date','Received?','Condition','SPF status','Invoice amt'].map(h => (
                    <th key={h} className={`px-3 py-2.5 text-secondary font-medium whitespace-nowrap ${['Order ID','Order item ID','SKU','Category','Return type','Marketplace status'].includes(h) ? 'text-left' : 'text-right'}`}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {rows.map(r => (
                  <tr key={r.order_item_id} className="hover:bg-surface-container-low/70">
                    <td className="px-3 py-2 font-mono text-2xs text-ink">{r.order_id || '—'}</td>
                    <td className="px-3 py-2 font-mono text-2xs text-ink">{r.order_item_id}</td>
                    <td className="px-3 py-2 text-secondary max-w-[150px] truncate" title={r.sku}>{r.sku || '—'}</td>
                    <td className="px-3 py-2 text-secondary">{r.category || '—'}</td>
                    <td className="px-3 py-2">
                      <span className={`px-1.5 py-0.5 rounded text-2xs font-medium ${r.return_type === 'RTO' ? 'bg-amber-100 text-amber-700' : 'bg-rose-100 text-rose-700'}`}>
                        {r.return_type || '—'}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-secondary max-w-[180px] truncate" title={r.return_status}>{r.return_status || '—'}</td>
                    <td className="px-3 py-2 text-right text-secondary tabular-nums">{r.return_date ? String(r.return_date).slice(0,10) : '—'}</td>
                    <td className="px-3 py-2 text-right text-secondary tabular-nums">{r.order_date  ? String(r.order_date).slice(0,10)  : '—'}</td>
                    <td className="px-3 py-2 text-right">
                      {r.is_received == null
                        ? <span className="text-secondary">—</span>
                        : r.is_received
                          ? <span className="text-emerald-600 font-medium">✓ Yes</span>
                          : <span className="inline-flex items-center gap-1 text-amber-600 font-medium"><Hourglass className="w-3.5 h-3.5" aria-hidden="true" />No</span>}
                    </td>
                    <td className="px-3 py-2 text-right">
                      {r.is_bad_return == null
                        ? <span className="text-secondary">—</span>
                        : r.is_bad_return
                          ? <span className="text-rose-600 font-medium">⚠ Bad</span>
                          : <span className="text-emerald-600 font-medium">Good</span>}
                    </td>
                    <td className="px-3 py-2 text-right">
                      {r.is_bad_return
                        ? r.spf_received
                          ? <span className="text-sky-600 font-medium text-2xs">✓ SPF rcvd</span>
                          : r.spf_deducted > 0
                            ? <span className="text-amber-600 font-medium text-2xs tabular-nums">Pending ₹{(+r.spf_deducted).toLocaleString('en-IN',{maximumFractionDigits:0})}</span>
                            : <span className="text-rose-500 text-2xs">No SPF</span>
                        : <span className="text-secondary">—</span>}
                    </td>
                    <td className="px-3 py-2 text-right font-medium text-ink tabular-nums">
                      {r.invoice_amount
                        ? `₹${(+r.invoice_amount).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`
                        : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {loading && trackerData && <div className="border-t border-border p-3 text-center text-xs font-medium text-secondary">Refreshing return records…</div>}
        {totalPages > 1 && (
          <div className="px-5 py-3 border-t border-border flex items-center justify-between">
            <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page <= 1}
              className="text-xs px-3 py-1.5 border border-border rounded-lg text-secondary hover:bg-surface-container-low disabled:opacity-40">← Prev</button>
            <span className="text-xs text-secondary tabular-nums">Page {page} of {totalPages}</span>
            <button onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={page >= totalPages}
              className="text-xs px-3 py-1.5 border border-border rounded-lg text-secondary hover:bg-surface-container-low disabled:opacity-40">Next</button>
          </div>
        )}
      </div>
    </div>
    </div>
  );
}

// ── Sub-view 2: Order Payment Status ─────────────────────────────────────────
