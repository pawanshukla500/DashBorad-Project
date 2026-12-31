import { useState } from 'react';
import { Link } from 'react-router-dom';
import { createApiKey, fetchApiKeys, revokeApiKey, setApiKeyLimit } from '../api/client';
import CopyButton from '../components/CopyButton';
import { ConfirmDialog } from '../components/Modal';
import ReportError from '../components/ReportError';
import useFetch from '../hooks/useFetch';

const ROLES = [
  ['viewer', 'Viewer: reads reports'],
  ['analyst', 'Analyst: also reads exports and SOR invoices'],
  ['operator', 'Operator: also uploads files and changes data'],
];
const EXPIRY = [['30', '30 days'], ['90', '90 days'], ['365', '1 year'], ['', 'Never']];
const FIELD = 'w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-ink focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20';

const day = value => (value ? new Date(value).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : null);
const errorText = (err, fallback) => err?.response?.data?.error || err?.message || fallback;

function statusOf(key) {
  if (key.revoked_at) return ['Revoked', 'bg-surface-container-low text-secondary'];
  if (key.expires_at && new Date(key.expires_at) <= new Date()) return ['Expired', 'bg-amber-50 text-amber-800'];
  return ['Active', 'bg-emerald-50 text-emerald-800'];
}

const LIMIT = { type: 'number', min: 1, max: 600, step: 1, required: true };

function KeyLimit({ item, onSave, busy }) {
  const [value, setValue] = useState(String(item.requests_per_minute));
  return (
    <form onSubmit={event => { event.preventDefault(); onSave(item, Number(value)); }} className="flex items-center gap-1">
      <input {...LIMIT} value={value} onChange={event => setValue(event.target.value)} aria-label={`Requests a minute for ${item.name}`} className={`${FIELD} !w-20 tabular-nums`} />
      {Number(value) !== item.requests_per_minute && (
        <button type="submit" disabled={busy} className="rounded-lg px-3 py-1.5 text-xs font-medium text-primary transition-colors hover:bg-primary-container disabled:opacity-50">Save</button>
      )}
    </form>
  );
}

/** Admin Center → API keys: the only place keys are issued and revoked. */
export default function ApiKeysPanel() {
  const { data, loading, error, errorStatus, refetch } = useFetch(fetchApiKeys, []);
  const [name, setName] = useState('');
  const [role, setRole] = useState('viewer');
  const [expiry, setExpiry] = useState('90');
  const [limit, setLimit] = useState('60');
  const [created, setCreated] = useState(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [revoking, setRevoking] = useState(null);

  const create = async event => {
    event.preventDefault();
    setBusy(true);
    setActionError('');
    try {
      setCreated(await createApiKey({ name, role, requestsPerMinute: Number(limit), expiresInDays: expiry ? Number(expiry) : null }));
      setName('');
      refetch();
    } catch (err) {
      setActionError(errorText(err, 'The key could not be created.'));
    } finally {
      setBusy(false);
    }
  };

  const saveLimit = async (item, requestsPerMinute) => {
    setBusy(true);
    setActionError('');
    try {
      await setApiKeyLimit(item.id, requestsPerMinute);
      refetch();
    } catch (err) {
      setActionError(errorText(err, 'The limit could not be changed.'));
    } finally {
      setBusy(false);
    }
  };

  const revoke = async () => {
    setBusy(true);
    setActionError('');
    try {
      await revokeApiKey(revoking.id);
      if (created?.id === revoking.id) setCreated(null);
      refetch();
    } catch (err) {
      setActionError(errorText(err, 'The key could not be revoked. It still works.'));
    } finally {
      setBusy(false);
      setRevoking(null);
    }
  };

  return (
    <section className="mb-8 space-y-6">
      <div>
        <h2 className="font-display text-headline-md text-ink">API keys</h2>
        <p className="mt-1 max-w-[68ch] text-sm text-secondary">
          A key lets another program use ReconCentral without a sign-in. Give each program its own key, with the lowest role that works. A changed limit applies within a minute.
          {' '}<Link to="/docs" target="_blank" className="font-medium text-primary underline hover:no-underline">API documentation</Link>
        </p>
      </div>

      {actionError && <p role="alert" className="rounded-xl border border-danger/20 bg-danger/10 p-4 text-sm text-rose-700">{actionError}</p>}

      {created && (
        <div role="status" className="rounded-xl border border-primary/20 bg-primary-container p-5">
          <h3 className="text-sm font-semibold text-ink">Copy the key for {created.name} now</h3>
          <p className="mt-1 text-sm text-secondary">It is shown only once. If you lose it, revoke it and create another.</p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <input readOnly value={created.key} aria-label="New API key" onFocus={event => event.target.select()} className={`${FIELD} min-w-0 flex-1 font-mono`} />
            <CopyButton text={created.key} label="Copy key" className="bg-primary !py-2.5 text-on-primary hover:bg-indigo-dark" />
            <button type="button" onClick={() => setCreated(null)} className="rounded-lg border border-border bg-surface px-3 py-2 text-xs font-medium text-secondary transition-colors hover:text-ink">I have saved it</button>
          </div>
        </div>
      )}

      <form onSubmit={create} className="grid items-end gap-4 rounded-xl border border-border bg-surface p-5 md:grid-cols-2 xl:grid-cols-[1fr_1.4fr_9rem_9rem_auto]">
        <div>
          <label htmlFor="api-key-name" className="mb-1.5 block text-xs font-medium text-secondary">What will use it</label>
          <input id="api-key-name" value={name} onChange={event => setName(event.target.value)} required maxLength={80} placeholder="Accounting export" autoComplete="off" className={FIELD} />
        </div>
        <div>
          <label htmlFor="api-key-role" className="mb-1.5 block text-xs font-medium text-secondary">Role</label>
          <select id="api-key-role" value={role} onChange={event => setRole(event.target.value)} className={FIELD}>
            {ROLES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="api-key-expiry" className="mb-1.5 block text-xs font-medium text-secondary">Expires</label>
          <select id="api-key-expiry" value={expiry} onChange={event => setExpiry(event.target.value)} className={FIELD}>
            {EXPIRY.map(([value, label]) => <option key={label} value={value}>{label}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="api-key-limit" className="mb-1.5 block text-xs font-medium text-secondary">Requests a minute</label>
          <input id="api-key-limit" {...LIMIT} value={limit} onChange={event => setLimit(event.target.value)} className={FIELD} />
        </div>
        <button type="submit" disabled={busy || !name.trim()} className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-on-primary transition-colors hover:bg-indigo-dark disabled:opacity-50">Create key</button>
      </form>

      {error && <ReportError msg={error} status={errorStatus} onRetry={refetch} />}
      {loading && <p role="status" className="text-sm text-secondary">Loading keys…</p>}
      {data && (
        <div className="overflow-x-auto rounded-xl border border-border bg-surface">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-border text-xs text-secondary [&>th]:px-4 [&>th]:py-3 [&>th]:font-medium">
                <th>Name</th><th>Key</th><th>Role</th><th>Requests a minute</th><th>Status</th><th>Created</th><th>Last used</th><th className="text-right">Requests so far</th><th><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {data.keys.map(key => {
                const [status, style] = statusOf(key);
                return (
                  <tr key={key.id} className="[&>td]:px-4 [&>td]:py-3">
                    <td className="font-medium text-ink">{key.name}</td>
                    <td className="whitespace-nowrap font-mono text-xs text-secondary">{key.key_prefix}…</td>
                    <td className="capitalize text-secondary">{key.role}</td>
                    <td className="tabular-nums text-secondary">{key.revoked_at ? key.requests_per_minute : <KeyLimit item={key} onSave={saveLimit} busy={busy} />}</td>
                    <td>
                      <span className={`whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-medium ${style}`}>{status}</span>
                      {status === 'Active' && <span className="mt-1 block whitespace-nowrap text-xs text-secondary">{key.expires_at ? `until ${day(key.expires_at)}` : 'does not expire'}</span>}
                    </td>
                    <td className="text-secondary"><span className="whitespace-nowrap">{day(key.created_at)}</span><span className="block text-xs">{key.created_by}</span></td>
                    <td className="whitespace-nowrap text-secondary">{day(key.last_used_at) || 'Never'}</td>
                    <td className="text-right tabular-nums text-secondary">{key.request_count.toLocaleString('en-IN')}</td>
                    <td className="text-right">
                      {!key.revoked_at && (
                        <button type="button" onClick={() => setRevoking(key)} aria-label={`Revoke ${key.name}`} className="rounded-lg px-3 py-1.5 text-xs font-medium text-rose-700 transition-colors hover:bg-rose-50">Revoke</button>
                      )}
                    </td>
                  </tr>
                );
              })}
              {!data.keys.length && <tr><td colSpan={9} className="px-4 py-10 text-center text-secondary">No keys yet. Create one above.</td></tr>}
            </tbody>
          </table>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(revoking)}
        onClose={() => setRevoking(null)}
        onConfirm={revoke}
        title={`Revoke ${revoking?.name}?`}
        description="Programs that use this key stop working straight away. A revoked key cannot be turned back on."
        confirmLabel="Revoke key"
        busy={busy}
      />
    </section>
  );
}
