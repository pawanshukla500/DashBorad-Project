import { useCallback, useEffect, useRef, useState } from 'react';
import { downloadOmsguruNeedsCategory, fetchOmsguruSyncStatus, runOmsguruSync } from '../api/client';
import ReportError from './ReportError';
import OmsguruListings from './OmsguruListings';
import { marketplaceName } from '../utils/marketplaceLabels';
import { formatUploadTime, num } from '../utils/format';

const POLL_MS = 20_000;
const BUTTON = 'min-h-10 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors disabled:opacity-60';

// SKU mappings fetched from OMSGuru. Gap fill only; SKUs without a category come back as an upload file.
export default function OmsguruSyncPanel({ canRun, onUpdated }) {
  const [status, setStatus] = useState(null);
  const [failure, setFailure] = useState(null); // { msg, status }
  const [message, setMessage] = useState(null);
  const [starting, setStarting] = useState(false);
  const [showListings, setShowListings] = useState(false);
  const headingRef = useRef(null);

  const load = useCallback(async () => {
    try {
      const next = await fetchOmsguruSyncStatus();
      setStatus(next);
      setFailure(null);
    } catch (e) {
      setFailure({ msg: e?.response?.data?.error || e.message, status: e?.response?.status ?? 0 });
    }
  }, []);

  useEffect(() => { load(); }, [load]);
  const latest = status?.runs?.[0];
  const running = latest?.status === 'running';
  useEffect(() => {
    if (!running) return undefined;
    const timer = setInterval(load, POLL_MS);
    return () => clearInterval(timer);
  }, [running, load]);

  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !running) onUpdated?.();
    wasRunning.current = running;
  }, [running, onUpdated]);

  const start = async () => {
    setStarting(true);
    setMessage(null);
    try {
      await runOmsguruSync();
    } catch (e) {
      setMessage(e?.response?.data?.error || e.message);
    }
    setStarting(false);
    load();
  };

  const download = async () => {
    setMessage(null);
    try {
      const url = window.URL.createObjectURL(await downloadOmsguruNeedsCategory());
      const link = document.createElement('a');
      link.href = url;
      link.download = 'omsguru-needs-category.xlsx';
      link.click();
      window.URL.revokeObjectURL(url);
    } catch (e) {
      setMessage(e?.message || 'Download failed.');
    }
  };

  const done = status?.runs?.find(run => run.status === 'ok');
  const summary = done?.summary;

  return (
    <div className="bg-surface rounded-xl border border-border p-4 shadow-sm space-y-2">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h2 ref={headingRef} tabIndex={-1} className="text-sm font-semibold text-ink">OMSGuru SKU sync</h2>
          <p className="text-xs text-secondary mt-0.5">Channel listings per marketplace, every night. Missing SKU mappings are added; existing ones are never changed.</p>
        </div>
        <div className="flex items-center gap-2">
          {summary && (summary.needsCategory > 0 || summary.conflicts > 0) && (
            <button type="button" onClick={download} className={`${BUTTON} border border-border text-secondary hover:text-ink`}>
              Download SKUs to fix
            </button>
          )}
          {canRun && status && (
            <button type="button" onClick={start} disabled={starting || running || !status.credentialsConfigured} className={`${BUTTON} bg-primary text-on-primary hover:bg-indigo-dark`}>
              {running ? 'Syncing…' : 'Sync now'}
            </button>
          )}
        </div>
      </div>

      {failure && <ReportError msg={failure.msg} status={failure.status} onRetry={load} focusRef={headingRef} />}
      {!status && !failure && <p role="status" className="text-xs text-secondary">Loading OMSGuru sync status…</p>}
      {status && (
        <>
          {!status.credentialsConfigured && <p className="text-xs text-secondary">OMSGuru credentials are not set on this server.</p>}
          {running && <p role="status" className="text-xs text-secondary">Fetching from OMSGuru. The first run takes a few hours; you can leave this page.</p>}
          {latest?.status === 'error' && <p role="alert" className="text-xs text-rose-700 break-words">The last run failed: {latest.error_msg}</p>}
          {summary ? (
            <p className="text-xs text-secondary">
              Last finished {formatUploadTime(done.finished_at)}: <b className="text-ink">{num(summary.added)}</b> mappings added,{' '}
              <b className="text-ink">{num(summary.ordersLinked)}</b> orders linked, <b className="text-ink">{num(summary.needsCategory)}</b> SKUs need a category,{' '}
              <b className="text-ink">{num(summary.conflicts)}</b> conflicting listings left alone.
            </p>
          ) : (!running && !failure && <p className="text-xs text-secondary">No run has finished yet.</p>)}
          <p className="text-xs text-secondary">Nightly sync at 1 AM is {status.enabled && status.credentialsConfigured ? 'on' : 'off'}.</p>
          {summary?.marketplaces?.length > 0 && (
            <ul className="flex flex-wrap gap-2">
              {summary.marketplaces.map(m => (
                <li key={m.marketplace} className="rounded-lg border border-border bg-surface-container-low px-3 py-1.5 text-xs text-secondary">
                  <span className="font-medium text-ink">{marketplaceName(m.marketplace)}</span>{' '}
                  <span className="whitespace-nowrap">{num(m.linked)} of {num(m.listings)} mapped</span>
                </li>
              ))}
            </ul>
          )}
          {summary && (
            <button type="button" aria-expanded={showListings} aria-controls="omsguru-listings" onClick={() => setShowListings(open => !open)} className={`${BUTTON} border border-border text-secondary hover:text-ink`}>
              {showListings ? 'Hide listings' : 'Show listings'}
            </button>
          )}
          {showListings && summary && <OmsguruListings id="omsguru-listings" marketplaces={summary.marketplaces || []} refreshKey={done.id} />}
        </>
      )}
      {message && <p role="alert" className="text-xs text-rose-700">{message}</p>}
    </div>
  );
}
