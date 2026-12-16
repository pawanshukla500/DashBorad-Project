import { useCallback, useEffect, useState } from 'react';
import { fetchWorkers } from '../api/client';

const STATE_LABEL = { authenticated: 'Signed in', signed_out: 'Signed out' };
const errorText = error => error?.response?.data?.error || error?.message || 'Request failed';
const stamp = value => (value
  ? new Date(value).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' })
  : '—');

/** Each worker's Seller Hub session as it last reported it: state, cookie names and expiry, backfill progress. */
export default function SellerHubSessionPanel() {
  const [workers, setWorkers] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await fetchWorkers();
      setWorkers((data?.workers || []).filter(worker => worker.metadata?.sellerHub));
      setError('');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  return (
    <section className="bg-surface rounded-xl border border-border/80 shadow-sm overflow-hidden" aria-labelledby="seller-hub-session-title">
      <div className="flex items-center justify-between gap-3 px-5 py-4 border-b border-border/80">
        <div>
          <h2 id="seller-hub-session-title" className="text-sm font-semibold text-ink">Seller Hub session</h2>
          <p className="text-xs text-secondary">Session state, cookie names and expiry as each worker last reported them. Cookie values never leave the desktop.</p>
        </div>
        <button type="button" onClick={load} disabled={loading} className="text-xs font-medium text-primary hover:underline disabled:opacity-50">
          {loading ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>
      {error && <p role="alert" className="px-5 py-3 text-xs text-primary">{error}</p>}
      {!error && !loading && workers.length === 0 && (
        <p className="px-5 py-4 text-xs text-secondary">No worker has reported a Seller Hub session yet.</p>
      )}
      {workers.map(worker => {
        const report = worker.metadata.sellerHub;
        const cookies = (Array.isArray(report.cookies) ? report.cookies : []).filter(cookie => cookie && typeof cookie === 'object');
        return (
          <article key={worker.id} className="px-5 py-4 border-b border-border/60 last:border-b-0">
            <h3 className="text-sm font-semibold text-ink">{worker.name || worker.id}</h3>
            <p className="text-xs text-secondary tabular-nums">{worker.status === 'online' ? 'Online' : 'Offline'} · last heartbeat {stamp(worker.last_heartbeat)}</p>
            <dl className="mt-3 grid grid-cols-2 gap-x-6 gap-y-2 text-xs tabular-nums sm:grid-cols-4">
              <div><dt className="text-secondary">Session</dt><dd className="font-medium text-ink">{STATE_LABEL[report.profileState] || 'Unknown'}</dd></div>
              <div><dt className="text-secondary">Checked</dt><dd className="font-medium text-ink">{stamp(report.checkedAt)}</dd></div>
              <div><dt className="text-secondary">Cookies</dt><dd className="font-medium text-ink">{report.cookieCount ?? cookies.length}</dd></div>
              {report.backfill && (
                <div>
                  <dt className="text-secondary">Backfill</dt>
                  <dd className="font-medium text-ink">{[
                    `${report.backfill.done} of ${report.backfill.total} dates done`,
                    `${report.backfill.pending} pending`,
                    ...(report.backfill.running ? [`${report.backfill.running} running`] : []),
                    ...(report.backfill.waitingSignIn ? [`${report.backfill.waitingSignIn} waiting for sign-in`] : []),
                    `${report.backfill.failed} failed`,
                  ].join(' · ')}</dd>
                </div>
              )}
            </dl>
            {cookies.length > 0 && (
              <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="text-secondary">
                  <tr>
                    <th scope="col" className="py-1 pr-4 font-medium">Cookie</th>
                    <th scope="col" className="py-1 pr-4 font-medium">Domain</th>
                    <th scope="col" className="py-1 font-medium">Expires</th>
                  </tr>
                </thead>
                <tbody>
                  {cookies.map(cookie => (
                    <tr key={`${cookie.domain}|${cookie.name}`} className="border-t border-border/60">
                      <td className="py-1 pr-4 font-mono text-ink">{cookie.name}</td>
                      <td className="py-1 pr-4 text-secondary">{cookie.domain}</td>
                      <td className="py-1 text-secondary">{cookie.session ? 'Session cookie' : stamp(cookie.expires)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
            )}
          </article>
        );
      })}
    </section>
  );
}
