import { useCallback, useEffect, useState } from 'react';
import { approveFeeMonitoringRun, fetchFeeMonitoringRuns, rejectFeeMonitoringRun } from '../api/client';
import { currencyFull } from '../utils/format';

const fmt = value => (value === null || value === undefined || value === '' ? '—' : String(value));
const QUEUE_LIMIT = 200; // the server's maximum page
const errorText = error => error?.response?.data?.error || error?.message || 'Request failed';
// Positive = higher fees for the seller.
const rupeeDelta = value => `${value > 0 ? '+' : value < 0 ? '−' : ''}${currencyFull(Math.abs(value))}`;
const MAX_ISSUES_SHOWN = 5;

/** Format findings the server recorded for this run (errors block a run, so an approvable run shows warnings). */
function ValidationIssues({ validation }) {
  const errors = validation?.errors || [];
  const warnings = validation?.warnings || [];
  if (!errors.length && !warnings.length) return null;
  const total = (validation.errorCount ?? errors.length) + (validation.warningCount ?? warnings.length);
  const shown = [...errors.map(text => ({ text, kind: 'Error' })), ...warnings.map(text => ({ text, kind: 'Warning' }))].slice(0, MAX_ISSUES_SHOWN);
  return (
    <div className="text-xs">
      <p className="font-medium text-ink">Format checks ({total})</p>
      <ul className="list-disc pl-5 space-y-0.5 mt-0.5">
        {shown.map((issue, index) => (
          <li key={`${issue.kind}-${index}`} className={issue.kind === 'Error' ? 'text-error' : 'text-amber-800'}>
            <span className="font-medium">{issue.kind}:</span> {issue.text}
          </li>
        ))}
      </ul>
      {total > shown.length && <p className="text-secondary mt-0.5">…and {total - shown.length} more.</p>}
    </div>
  );
}

/**
 * Admin queue for fee-monitoring runs that need a decision: an anomaly, a future date, or an effective
 * date the marketplace never documented (the admin must then enter the verified date to approve).
 */
export default function FeeMonitoringApprovalPanel({ onApproved, onQueueChanged, hideWhenEmpty = false }) {
  const [runs, setRuns] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState(null);
  const [dates, setDates] = useState({});
  const [message, setMessage] = useState('');
  // Separate from `message`, so a later successful load clears it without clearing a decision.
  const [loadError, setLoadError] = useState('');

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const data = await fetchFeeMonitoringRuns('anomalies_detected', QUEUE_LIMIT);
      setRuns(Array.isArray(data?.runs) ? data.runs : []);
      setLoadError('');
      // Lets the page header badge recount after rejects and manual refreshes,
      // not only after approvals (which also bump the rates version).
      onQueueChanged?.();
    } catch (error) {
      setLoadError(errorText(error));
    } finally {
      setLoading(false);
    }
  }, [onQueueChanged]);

  useEffect(() => { void refresh(); }, [refresh]);

  // One decision at a time for the whole queue: a second click must not race the first.
  async function decide(run, action) {
    if (busyId !== null) return;
    setBusyId(run.id);
    setMessage('');
    try {
      if (action === 'approve') {
        const result = await approveFeeMonitoringRun(run.id, needsDate(run) ? dates[run.id] : undefined);
        onApproved?.();
        setMessage(`Approved run #${run.id}${result?.result?.versionName ? ` as ${result.result.versionName}` : ''}.`);
      } else {
        await rejectFeeMonitoringRun(run.id, 'Rejected in the approval queue');
        setMessage(`Rejected run #${run.id}; the active rate card is unchanged.`);
      }
      await refresh();
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusyId(null);
    }
  }

  const needsDate = run => run.effective_date_source !== 'documented';
  const dateValid = run => /^\d{4}-\d{2}-\d{2}$/.test(dates[run.id] || '');

  // A load error or a just-made decision is never hidden.
  if (hideWhenEmpty && runs.length === 0 && !message && !loadError) return null;

  return (
    <section className="bg-surface rounded-xl border border-border/80 shadow-sm overflow-hidden" aria-labelledby="fee-approval-title">
      <div className="px-5 py-4 border-b border-border flex items-center justify-between gap-3">
        <div>
          <h2 id="fee-approval-title" className="text-sm font-semibold text-ink">Fee changes awaiting approval</h2>
          <p className="text-xs text-secondary mt-0.5">Extraction runs that changed marketplace fees but could not be applied automatically.</p>
        </div>
        <button type="button" onClick={refresh} disabled={loading}
          className="px-3 py-2 rounded-lg border border-border text-xs font-medium text-ink hover:bg-surface-container transition-colors disabled:opacity-50">
          {loading ? 'Loading…' : 'Refresh'}
        </button>
      </div>
      {message && <p role="status" className="px-5 py-2 text-xs text-secondary bg-surface-container-low/70">{message}</p>}
      {loadError && <p role="alert" className="px-5 py-2 text-xs text-error bg-surface-container-low/70">{loadError}</p>}
      {runs.length >= QUEUE_LIMIT && <p role="status" className="px-5 py-2 text-xs text-amber-800">Showing the newest {QUEUE_LIMIT} runs; decide these, then refresh to see older ones.</p>}
      {!loading && !loadError && runs.length === 0 && <p className="px-5 py-4 text-xs text-secondary">No fee changes are waiting for a decision.</p>}
      <ul className="divide-y divide-border">
        {runs.map(run => {
          // analysis.items[i] estimates changes[i]: both come from the same comparison plan.
          const impact = run.analysis?.available ? run.analysis : null;
          return (
          <li key={run.id} className="px-5 py-4 space-y-3">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
              <span className="font-medium text-ink">Run #{run.id}</span>
              <span className="text-secondary">{String(run.marketplace).toUpperCase()} · {run.seller_account}</span>
              <span className="text-secondary tabular-nums">Run date {String(run.extraction_date).slice(0, 10)}</span>
              <span className="text-secondary tabular-nums">Effective date: {run.effective_date_source === 'documented' ? String(run.effective_date).slice(0, 10) : 'not documented by the marketplace'}</span>
            </div>
            {!!run.anomalies?.length && (
              <ul className="list-disc pl-5 text-xs text-amber-800 space-y-0.5">
                {run.anomalies.map((anomaly, index) => <li key={`${anomaly.type}-${index}`}>{anomaly.reason || anomaly.type}</li>)}
              </ul>
            )}
            <ValidationIssues validation={run.parameters_summary?.validation} />
            {!!run.changes?.length && (
                <div className="overflow-x-auto">
                  <table className="w-full text-xs tabular-nums">
                    <thead className="text-secondary border-b border-border">
                      <tr>
                        <th scope="col" className="text-left font-medium py-1 pr-3">Fee</th><th scope="col" className="text-left font-medium py-1 pr-3">Category / slab</th>
                        <th scope="col" className="text-left font-medium py-1 pr-3">Old</th><th scope="col" className="text-left font-medium py-1 pr-3">New</th>
                        <th scope="col" className="text-left font-medium py-1 pr-3">Difference</th>
                        {impact && <th scope="col" className="text-right font-medium py-1">Estimated impact (30 days)</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {run.changes.map((change, index) => {
                        const item = impact?.items?.[index];
                        return (
                          <tr key={`${change.table}-${change.category}-${change.slab}-${index}`} className="border-b border-border last:border-0">
                            <td className="py-1 pr-3 text-ink">{fmt(change.type)}</td>
                            <td className="py-1 pr-3 text-secondary">{fmt(change.category)} {change.slab ? `(${change.slab})` : ''}</td>
                            <td className="py-1 pr-3 text-secondary">{fmt(change.oldRate)}</td>
                            <td className="py-1 pr-3 text-ink font-medium">{fmt(change.newRate)}</td>
                            <td className="py-1 pr-3 text-secondary">{fmt(change.difference)}</td>
                            {impact && (
                              <td className="py-1 text-right text-ink">
                                {item ? <>{rupeeDelta(item.estimatedMonthlyImpact)}<span className="block text-2xs text-secondary">{item.ordersLast30Days} {item.basis === 'returns' ? 'returns, estimate' : 'orders'}</span></> : '—'}
                              </td>
                            )}
                          </tr>
                        );
                      })}
                    </tbody>
                    {impact && (
                      <tfoot className="border-t border-border">
                        <tr>
                          <th scope="row" colSpan={5} className="text-left font-medium py-1 pr-3 text-ink">Total estimated impact (30 days, + means higher fees)</th>
                          <td className="py-1 text-right font-semibold text-primary">{rupeeDelta(impact.totalEstimatedMonthlyImpact)}</td>
                        </tr>
                      </tfoot>
                    )}
                  </table>
                  {run.analysis?.available === false && <p className="text-xs text-secondary mt-1">The 30-day impact estimate could not be computed for this run.</p>}
                </div>
            )}
            {run.approvable === false && (
              <p className="text-xs text-amber-800">This run was recorded without a reviewable comparison (desktop CLI preview). Review it in the desktop app or submit the extraction again; it can only be rejected here.</p>
            )}
            <div className="flex flex-wrap items-end gap-3">
              {needsDate(run) && (
                <label className="text-xs text-secondary flex flex-col gap-1">
                  Verified effective date
                  <input type="date" value={dates[run.id] || ''} onChange={event => setDates(prev => ({ ...prev, [run.id]: event.target.value }))}
                    className="px-2 py-1.5 rounded-lg border border-border bg-surface text-ink" />
                </label>
              )}
              <button type="button" onClick={() => decide(run, 'approve')}
                disabled={busyId !== null || run.approvable === false || (needsDate(run) && !dateValid(run))}
                className="px-3 py-2 rounded-lg bg-primary text-on-primary text-xs font-medium hover:bg-indigo-dark transition-colors disabled:opacity-50">
                Approve and apply
              </button>
              <button type="button" onClick={() => decide(run, 'reject')} disabled={busyId !== null}
                className="px-3 py-2 rounded-lg border border-border text-xs font-medium text-ink hover:bg-surface-container transition-colors disabled:opacity-50">
                Reject
              </button>
            </div>
          </li>
          );
        })}
      </ul>
    </section>
  );
}
