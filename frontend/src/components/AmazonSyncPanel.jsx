import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchAmazonSyncStatus, runAmazonSync } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { OPS_ROLES } from '../navigation';
import { hasRole } from '../utils/roles';
import { formatUploadTime, istDay, num } from '../utils/format';

// Progress of the automatic Amazon SP-API fetch (orders, shipments / warehouse, returns, reimbursements, settlements, COD / prepaid)
// from 1 April. Read-only for everyone; operators and admins can start a run. Stored row counts, coverage dates and the last manual
// upload (Flex returns included) stay in the status board and coverage tiles of this page: this panel only shows the API sync.
const STATE_STYLE = {
  complete: { label: 'Up to date', badge: 'bg-emerald-100 text-emerald-700', bar: 'bg-emerald-600' },
  running: { label: 'Running', badge: 'bg-primary-container text-on-primary-container', bar: 'bg-primary' },
  behind: { label: 'Catching up', badge: 'bg-amber-100 text-amber-700', bar: 'bg-amber-500' },
  failing: { label: 'Needs attention', badge: 'bg-rose-100 text-rose-700', bar: 'bg-rose-600' },
  waiting: { label: 'Not started', badge: 'bg-surface-container-high text-secondary', bar: 'bg-surface-container-highest' },
};
const overallText = (state, enabled) => ({
  complete: 'Everything from 1 April is fetched and up to date.',
  in_progress: enabled
    ? 'Fetching from 1 April. Large reports are fetched in small windows that continue on their own.'
    : 'Partly fetched from 1 April. Automatic fetching is off on this server, so start a run to continue.',
  not_started: 'The first fetch has not started yet.',
})[state];
// Windows that failed while the server still read Google Secret Manager keep that error until a later run retries them.
const shownChunkError = (text, credentialsConfigured) => (
  credentialsConfigured && /Secret Manager could not read secret/.test(String(text || ''))
    ? 'Failed before the Amazon credentials were stored on this server. The next run retries them.'
    : text
);
const POLL_RUNNING_MS = 15_000;
const POLL_BEHIND_MS = 60_000;
const AWAIT_MS = 30_000; // after a start, until the new run shows up in the status

export default function AmazonSyncPanel({ linkage }) {
  const { user } = useAuth();
  const canRun = hasRole(user?.role, OPS_ROLES);
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);
  const [notSetUp, setNotSetUp] = useState(false); // the sync feature itself is unavailable (migration pending): retrying is pointless
  const [starting, setStarting] = useState(false);
  const [awaiting, setAwaiting] = useState(false); // a run was just started and may not show as running yet
  const [message, setMessage] = useState(null); // { kind: 'info' | 'error', text }
  const requestRef = useRef(0);
  const awaitTimer = useRef(null);

  const load = useCallback(async () => {
    const id = ++requestRef.current;
    try {
      const next = await fetchAmazonSyncStatus();
      if (id !== requestRef.current) return;
      if (!Array.isArray(next?.firstFetch?.streams)) throw new Error('The sync status answer was not in the expected shape.');
      setStatus(next); setError(null); setNotSetUp(false);
    } catch (e) {
      if (id !== requestRef.current) return;
      // The sync feature itself answers 503 until its migration has run; any other 503 is a real outage and keeps its own message.
      const unavailable = e?.response?.data?.feature === 'amazon-sync';
      setNotSetUp(unavailable);
      setError(unavailable ? 'The Amazon API sync is not set up on this server yet.' : (e?.response?.data?.error || e.message));
    }
  }, []);

  useEffect(() => { load(); }, [load]);
  const refreshTimer = useRef(null); // the follow-up refresh after a start, cleared with the card
  useEffect(() => () => { clearTimeout(awaitTimer.current); clearTimeout(refreshTimer.current); }, []);
  const running = Boolean(status?.firstFetch?.running);
  const behind = Boolean(status) && status.firstFetch.state !== 'complete';
  // Keep the card live while a run is going, and slowly while anything is behind (a catch-up pass can start while the page is open).
  // A first load that failed for a passing reason (database busy, network) is retried; "not set up" is not.
  const pollMs = running || awaiting ? POLL_RUNNING_MS : behind || (error && !status && !notSetUp) ? POLL_BEHIND_MS : null;
  useEffect(() => {
    if (!pollMs) return undefined;
    const timer = setInterval(load, pollMs);
    return () => clearInterval(timer);
  }, [pollMs, load]);
  useEffect(() => { if (running) setAwaiting(false); }, [running]);

  const start = async () => {
    setStarting(true); setMessage(null);
    try {
      await runAmazonSync({ mode: 'first-fetch' });
      setMessage({ kind: 'info', text: 'Started. Progress updates here while it runs.' });
      setAwaiting(true);
      clearTimeout(awaitTimer.current);
      awaitTimer.current = setTimeout(() => setAwaiting(false), AWAIT_MS);
    } catch (e) {
      setMessage({ kind: 'error', text: e?.response?.status === 409 ? 'A sync run is already in progress.' : (e?.response?.data?.error || e.message) });
    } finally {
      setStarting(false);
      load();
      clearTimeout(refreshTimer.current);
      refreshTimer.current = setTimeout(load, 3000); // the run row appears a moment after the 202
    }
  };

  if (error && !status) {
    return (
      <div className="bg-surface rounded-xl border border-border p-4 shadow-sm" data-testid="amazon-sync-panel">
        <h2 className="text-sm font-semibold text-ink">Amazon API sync</h2>
        <p role="alert" className="mt-2 text-xs text-secondary">{error}</p>
      </div>
    );
  }
  if (!status) {
    return (
      <div className="bg-surface rounded-xl border border-border p-4 shadow-sm" data-testid="amazon-sync-panel" role="status" aria-busy="true">
        <h2 className="text-sm font-semibold text-ink">Amazon API sync</h2>
        <p className="mt-2 text-xs text-secondary">Loading sync progress…</p>
      </div>
    );
  }

  const { firstFetch, notes = [], failingChunks = [], enabled, credentialsConfigured } = status;
  const links = linkage?.amazonLinks;
  const busy = running || awaiting || starting;
  return (
    <div className="bg-surface rounded-xl border border-border p-4 shadow-sm space-y-4" data-testid="amazon-sync-panel">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h2 className="text-sm font-semibold text-ink">Amazon API sync</h2>
          <p className="text-2xs text-secondary mt-0.5">{overallText(firstFetch.state, enabled)}</p>
          <p className="text-2xs text-secondary">
            Automatic fetch {enabled ? 'is on (weekly, with catch-up in between).' : 'is switched off on this server; you can still start a run by hand.'}
          </p>
        </div>
        <div className="flex items-center gap-3">
          <span className="text-sm font-semibold text-ink whitespace-nowrap">{firstFetch.percent}%</span>
          {canRun && firstFetch.state !== 'complete' && (
            <button
              type="button" onClick={start} disabled={busy || credentialsConfigured === false}
              className="min-h-10 px-3 py-1.5 rounded-lg text-xs font-semibold bg-primary text-on-primary hover:bg-indigo-dark disabled:opacity-60 transition-colors"
            >
              {busy ? (starting ? 'Starting…' : 'Running…') : 'Run first fetch now'}
            </button>
          )}
        </div>
      </div>
      {credentialsConfigured === false && <p role="alert" className="text-2xs text-rose-700">Amazon credentials are not set on this server, so the sync cannot fetch.</p>}
      {error && <p role="alert" className="text-2xs text-rose-700">Could not refresh the progress ({error}). Showing the last known state.</p>}
      {message && (message.kind === 'error' || busy) && <p role="status" className="text-xs text-secondary">{message.text}</p>}

      <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {firstFetch.streams.map(stream => {
          const style = STATE_STYLE[stream.state] || STATE_STYLE.waiting;
          return (
            <li key={stream.stream} className="rounded-lg border border-border bg-surface-container-low px-3 py-2" data-stream={stream.stream}>
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-ink">{stream.label}</span>
                <span className={`px-2 py-0.5 rounded-full text-2xs font-semibold whitespace-nowrap ${style.badge}`}>{style.label}</span>
              </div>
              <div
                className="mt-2 h-1.5 rounded-full bg-surface-container-high overflow-hidden"
                role="progressbar" aria-label={`${stream.label} progress`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={stream.percent}
              >
                <div className={`h-full rounded-full transition-[width] ${style.bar}`} style={{ width: `${stream.percent}%` }} />
              </div>
              <p className="mt-1.5 text-2xs text-secondary">
                {stream.syncedThrough ? `Fetched through ${formatUploadTime(stream.syncedThrough)}` : 'Nothing fetched yet'}
              </p>
              {stream.lastError && <p className="mt-1 text-2xs text-rose-700 break-words">{stream.chunksFailing} window(s) failing: {shownChunkError(stream.lastError, credentialsConfigured)}</p>}
            </li>
          );
        })}
      </ul>

      <div className="rounded-lg border border-border px-3 py-2 text-2xs text-secondary">
        <span className="font-semibold text-ink">Flex returns stay a manual upload</span> (Amazon gives no report for orders shipped from QWHF).
        Upload them with Flex returns below; their stored rows and last upload show in this page's upload status board.
      </div>

      {links && (
        <p className="text-2xs text-secondary">
          Order links: <b className="text-ink">{links.paymentMethodPct}%</b> of orders have COD / prepaid, <b className="text-ink">{links.warehousePct}%</b> have a warehouse,{' '}
          <b className="text-ink">{links.reimbursementsLinkedPct}%</b> of {num(links.reimbursements)} reimbursements match an order line.
        </p>
      )}
      {notes.map(note => <p key={note} className="text-2xs text-amber-700">{note}</p>)}
      {failingChunks.length > 0 && (
        <details className="text-2xs text-secondary">
          <summary className="flex min-h-6 cursor-pointer items-center font-semibold text-ink">{failingChunks.length} fetch window(s) failed and will be retried</summary>
          <ul className="mt-1 space-y-0.5">
            {failingChunks.map(c => (
              <li key={`${c.stream}-${c.window_start}-${c.window_end}`} className="break-words">{c.stream} {istDay(c.window_start)} → {istDay(c.window_end)}: {shownChunkError(c.last_error, credentialsConfigured)}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
