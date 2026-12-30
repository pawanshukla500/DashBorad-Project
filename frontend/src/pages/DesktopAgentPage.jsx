import { useEffect, useState } from 'react';
import { cancelWorkerJob, createWorkerJob, downloadAgentDocument, fetchAgentStatus } from '../api/client';
import PageHeader from '../components/PageHeader';
import ReportRegion from '../components/ReportRegion';
import SellerHubSessionPanel from '../components/SellerHubSessionPanel';
import { SkeletonTable } from '../components/Skeleton';
import { useAuth } from '../context/AuthContext';
import useFetch from '../hooks/useFetch';
import { ACCOUNT_LABELS, MARKETPLACE_TARGETS, targetLabel } from '../utils/desktopAgent';
import { formatUploadTime } from '../utils/format';

const REFRESH_MS = 60_000;
const REPORT_LABELS = { rate_card: 'Rate card', myntra_logistics: 'Logistics rate card' };
const time = value => (value ? formatUploadTime(value) : '—');
const clock = value => (value
  ? new Date(value).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' })
  : '—');
// null means nobody checked, which is not the same as no date missing.
const ranges = list => {
  if (!list) return 'Not tracked';
  return list.length ? list.map(range => (range.days === 1 ? range.from : `${range.from} to ${range.to} (${range.days} days)`)).join(', ') : 'None';
};
const BAD = new Set(['failed', 'incomplete', 'signin_required']);

function Panel({ title, children }) {
  return (
    <section className="overflow-hidden rounded-xl border border-border/80 bg-surface shadow-sm">
      <h2 className="border-b border-border/80 px-5 py-4 text-sm font-semibold text-ink">{title}</h2>
      {children}
    </section>
  );
}

function Table({ head, rows, empty }) {
  if (!rows.length) return <p className="px-5 py-4 text-xs text-secondary">{empty}</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-xs tabular-nums">
        <thead className="text-secondary">
          <tr>{head.map(label => <th key={label} scope="col" className="whitespace-nowrap px-5 py-2 font-medium">{label || <span className="sr-only">Actions</span>}</th>)}</tr>
        </thead>
        <tbody>{rows}</tbody>
      </table>
    </div>
  );
}

// Failures a later successful sync overtook need no action; they stay one click away.
function FailureTable({ head, items, recovered, renderRow, empty }) {
  const [showAll, setShowAll] = useState(false);
  const current = items.filter(item => !recovered(item));
  const older = items.length - current.length;
  return (
    <>
      <Table head={head} empty={empty} rows={(showAll ? items : current).map(renderRow)} />
      {older > 0 && (
        <button type="button" aria-expanded={showAll} onClick={() => setShowAll(open => !open)}
          className="w-full px-5 py-3 text-left text-xs font-medium text-primary hover:underline">
          {showAll ? 'Hide recovered failures' : `Show ${older} earlier failure${older === 1 ? '' : 's'} already recovered`}
        </button>
      )}
    </>
  );
}

const Cell = ({ children, className = '' }) => <td className={`px-5 py-2 align-top text-ink ${className}`}>{children}</td>;
// `context` names the row for screen readers, where every row's button would otherwise read the same.
const Action = ({ children, context, ...props }) => (
  <button type="button" className="whitespace-nowrap text-xs font-medium text-primary hover:underline disabled:cursor-default disabled:text-secondary disabled:no-underline" {...props}>
    {children}{' '}
    <span className="sr-only">{context}</span>
  </button>
);

function Agent({ agent }) {
  const report = agent.report || {};
  const outbox = report.outbox || {};
  const backfill = agent.backfill;
  return (
    <article className="border-b border-border/60 px-5 py-4 last:border-b-0">
      <h3 className="text-sm font-semibold text-ink">
        {agent.name || agent.id}{' '}
        <span className={`ml-1 rounded-full px-2 py-0.5 text-2xs font-medium ${agent.online ? 'bg-emerald-50 text-emerald-800' : 'bg-amber-50 text-amber-900'}`}>
          {agent.online ? 'Online' : 'Offline'}
        </span>
      </h3>
      <p className="text-xs text-secondary tabular-nums">
        Version {report.version || agent.version} · last heard {time(agent.last_heartbeat)} · next scheduled run {clock(report.nextRunAt)}
      </p>
      <p className="mt-2 text-xs text-ink">
        {(report.accounts || []).map(account => (
          <span key={account.account} className="mr-4 inline-block">
            {ACCOUNT_LABELS[account.account] || account.account}:{' '}
            {account.state === 'needs_login'
              ? <span className="font-medium text-amber-900">sign-in needed since {clock(account.since)}</span>
              : <span className="font-medium text-emerald-800">connected</span>}
          </span>
        ))}
      </p>
      {outbox.pending > 0 && (
        <p className="mt-1 text-xs text-amber-900">
          {outbox.pending} {outbox.pending === 1 ? 'result is' : 'results are'} waiting on this PC to be sent (oldest {clock(outbox.oldestAt)}).
          {outbox.lastError ? ` Last error: ${outbox.lastError}` : ''}
        </p>
      )}
      {backfill && backfill.total > 0 && (
        <p className="mt-1 text-xs text-secondary tabular-nums">
          Backfill: {backfill.done} of {backfill.total} dates done, {backfill.pending} pending, {backfill.waitingSignIn} waiting for sign-in, {backfill.failed} failed.
        </p>
      )}
    </article>
  );
}

export default function DesktopAgentPage() {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const report = useFetch(fetchAgentStatus, []);
  const { refetch } = report;
  const [busy, setBusy] = useState(null);
  const [actionError, setActionError] = useState('');

  useEffect(() => {
    const timer = window.setInterval(refetch, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [refetch]);

  async function act(key, request) {
    setBusy(key);
    setActionError('');
    try {
      await request();
      refetch();
    } catch (error) {
      setActionError(error?.response?.data?.error || error?.message || 'Request failed');
    } finally {
      setBusy(null);
    }
  }

  // The same target clicked again within a minute is the same job (idempotency key), not a second one.
  const sync = ({ marketplace, seller_account: account }) => act(`${marketplace}:${account}`, async () => {
    const minute = `web:${marketplace}:${account}:${new Date().toISOString().slice(0, 16)}`;
    const create = key => createWorkerJob({ marketplace, seller_account: account, job_type: 'RATE_CARD_SCRAPE', idempotency_key: key });
    let result = await create(minute);
    // The server hands back this minute's job even once it has ended: a later click must queue a new one.
    while (result?.existing && ['completed', 'failed', 'cancelled'].includes(result.job?.status)) result = await create(`${minute}:after-${result.job.id}`);
  });

  const download = document => act(`document:${document.id}`, async () => {
    const url = URL.createObjectURL(await downloadAgentDocument(document.id));
    const link = window.document.createElement('a');
    link.href = url;
    link.download = document.file_name;
    link.click();
    URL.revokeObjectURL(url);
  });

  return (
    <div className="space-y-5">
      <PageHeader title="Desktop agent" subtitle="What the unattended desktop app is doing. Marketplace sign-in happens only in the desktop app on that PC.">
        <button type="button" onClick={refetch} className="rounded-lg border border-border px-3 py-1.5 text-sm font-medium text-ink hover:bg-surface-container-low">
          Refresh
        </button>
      </PageHeader>

      {actionError && <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">{actionError}</p>}

      <ReportRegion label="Desktop agent status" report={report} className="space-y-5">
        {data => (data == null ? <SkeletonTable rows={6} /> : <Status data={data} busy={busy} sync={sync} isAdmin={isAdmin} download={download}
          cancel={job => act(`job:${job.id}`, () => cancelWorkerJob(job.id))} />)}
      </ReportRegion>

      {isAdmin && <SellerHubSessionPanel />}
    </div>
  );
}

function Status({ data, busy, sync, cancel, isAdmin, download }) {
  const { agents = [], streams = [], jobs = { pending: [], failed: [] }, runs = [], failedRuns = [], versions = [], documents = [] } = data;
  // A Myntra job may be filed under 'myntra', with the account alone naming it.
  const targetOf = item => (item.marketplace === 'myntra' ? item.seller_account : item.marketplace);
  const same = (a, b) => targetOf(a) === targetOf(b) && a.seller_account === b.seller_account;
  const targets = [...MARKETPLACE_TARGETS, ...streams.filter(stream => !MARKETPLACE_TARGETS.some(target => same(target, stream)))];
  const waiting = target => jobs.pending.some(job => same(job, target));
  const recovered = (item, at) => streams.some(stream => same(item, stream) && new Date(stream.last_success_at) > new Date(at));
  const errors = [
    ...runs.filter(run => BAD.has(run.status)).map(run => ({
      key: `run-${run.id}`, at: run.created_at, source: run, detail: run.message || run.error_code || run.status })),
    ...failedRuns.map(run => ({ key: `card-${run.id}`, at: run.extracted_at, source: run, detail: run.error_message || run.status }))
  ].sort((a, b) => String(b.at).localeCompare(String(a.at)));

  return (
    <>
      <Panel title="Agents">
        {agents.length ? agents.map(agent => <Agent key={agent.id} agent={agent} />)
          : <p className="px-5 py-4 text-xs text-secondary">No desktop agent has reported in the last 30 days. Install and sign in to the desktop app.</p>}
      </Panel>

      <Panel title="Sync by marketplace">
        <Table head={['Marketplace', 'Report', 'Last successful sync', 'Last attempt', 'Missing dates', '']} empty="Nothing synced yet." rows={targets.map(target => {
          const stream = streams.find(item => same(item, target));
          return (
            <tr key={`${target.marketplace}:${target.seller_account}`} className="border-t border-border/60">
              <Cell className="whitespace-nowrap font-medium">{targetLabel(target)}</Cell>
              <Cell>{REPORT_LABELS[stream?.report_type || target.report_type]}</Cell>
              <Cell>{stream?.last_success_at ? time(stream.last_success_at) : 'Never'}</Cell>
              <Cell>
                {stream ? <span className={BAD.has(stream.last_status) ? 'text-rose-700' : ''}>{stream.last_status}, {clock(stream.last_attempt_at)}</span> : '—'}
                {stream && BAD.has(stream.last_status) && stream.last_error && <span className="block break-words text-secondary">{stream.last_error}</span>}
              </Cell>
              <Cell>{stream ? ranges(stream.missing) : '—'}</Cell>
              <Cell className="text-right">
                <Action context={targetLabel(target)} onClick={() => sync(target)} disabled={busy != null || waiting(target)}>{waiting(target) ? 'Queued' : 'Sync now'}</Action>
              </Cell>
            </tr>
          );
        })} />
      </Panel>

      <Panel title="Pending jobs">
        <Table head={['Job', 'Marketplace', 'Status', 'Progress', 'Created', '']} empty="No pending jobs." rows={jobs.pending.map(job => (
          <tr key={job.id} className="border-t border-border/60">
            <Cell className="font-mono">{job.id}</Cell>
            <Cell>{targetLabel(job)}</Cell>
            <Cell>{job.status}</Cell>
            <Cell>{job.progress_message || '—'}</Cell>
            <Cell>{clock(job.created_at)}</Cell>
            <Cell className="text-right"><Action context={`job ${job.id}`} onClick={() => cancel(job)} disabled={busy != null}>Cancel</Action></Cell>
          </tr>
        ))} />
      </Panel>

      <Panel title="Failed jobs">
        <FailureTable head={['Job', 'Marketplace', 'Error', 'Failed', '']} empty="No failed jobs to act on." items={jobs.failed}
          recovered={job => recovered(job, job.completed_at || job.created_at)} renderRow={job => (
            <tr key={job.id} className="border-t border-border/60">
              <Cell className="font-mono">{job.id}</Cell>
              <Cell>{targetLabel(job)}</Cell>
              <Cell className="break-words">{job.error_message || job.error_code || '—'}</Cell>
              <Cell>{clock(job.completed_at || job.created_at)}</Cell>
              <Cell className="text-right"><Action context={`${targetLabel(job)}, job ${job.id}`} onClick={() => sync(job)} disabled={busy != null || waiting(job)}>{waiting(job) ? 'Queued' : 'Retry'}</Action></Cell>
            </tr>
          )} />
      </Panel>

      <Panel title="Error log">
        <FailureTable head={['When', 'Marketplace', 'What happened']} empty="No current errors." items={errors}
          recovered={error => recovered(error.source, error.at)} renderRow={error => (
            <tr key={error.key} className="border-t border-border/60">
              <Cell className="whitespace-nowrap">{clock(error.at)}</Cell>
              <Cell>{targetLabel(error.source)}</Cell>
              <Cell className="break-words">{error.detail}</Cell>
            </tr>
          )} />
      </Panel>

      <Panel title="Rate card versions">
        <Table head={['Version', 'Marketplace', 'Status', 'Effective from', 'Effective to', 'Published']} empty="No rate card versions yet." rows={versions.map(version => (
          <tr key={version.id} className="border-t border-border/60">
            <Cell>{version.version_name}</Cell>
            <Cell>{targetLabel(version)}</Cell>
            <Cell>{version.status}</Cell>
            <Cell>{version.effective_from || '—'}</Cell>
            <Cell>{version.effective_to || 'Current'}</Cell>
            <Cell>{clock(version.published_at)}</Cell>
          </tr>
        ))} />
      </Panel>

      <Panel title="Captured documents">
        <Table head={['File', 'Marketplace', 'Captured', '']} empty="No documents captured yet." rows={documents.map(document => (
          <tr key={document.id} className="border-t border-border/60">
            <Cell className="break-all font-mono">{document.file_name}</Cell>
            <Cell>{targetLabel(document)}</Cell>
            <Cell>{clock(document.captured_at)}</Cell>
            <Cell className="text-right">{isAdmin && <Action context={document.file_name} onClick={() => download(document)} disabled={busy != null}>Download</Action>}</Cell>
          </tr>
        ))} />
      </Panel>
    </>
  );
}
