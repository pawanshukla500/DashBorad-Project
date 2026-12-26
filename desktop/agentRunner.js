// The unattended agent: queued delivery to ReconCentral, recovery of missed dates, per-account sign-in
// pauses and the Myntra daily schedule. Everything it must remember is on disk; main.js supplies the browser
// work and the notifications.
import { randomBytes } from 'node:crypto';
import { dueDeliveries, enqueueDelivery, listDeliveries, outboxSummary, recordDeliveryFailure, removeDelivery } from './outbox.js';
import {
  ACCOUNT_IDS, ACCOUNT_LABELS, loadAgentState, needsSignIn, planRecovery, saveAgentState, setAccountFields, setAccountSignIn
} from './agentState.js';
import { BACKFILL_FIRST_DATE, BACKFILL_MAX_DAYS, loadBackfillState, saveBackfillState, startBackfill } from './historicalBackfill.js';
import { isScheduleDue, localDateKey, recordScheduleAttempt } from './scheduleDue.js';

export const GAP_CHECK_MS = 6 * 60 * 60 * 1000;
const DELIVERED = ['submitted', 'failure_reported', 'rejected_by_server', 'kept_local'];
const MYNTRA_ACCOUNTS = ['myntra_vb', 'myntra_ej'];
const canDeliver = session => ['operator', 'admin'].includes(session?.user?.role);

export function createAgentRunner({
  dir, api, authorize, workerId = () => null, now = () => new Date(),
  log = () => {}, onSignInChange = () => {}, onDelivered = () => {}
}) {
  let flushed = Promise.resolve();

  async function deliver(entry, session) {
    if (entry.kind === 'rate_card_run') {
      const summary = await api.reportRuns(session, { ...entry.payload, retryLater: true });
      const open = summary.filter(item => !DELIVERED.includes(item.status));
      if (open.length) throw new Error(open.map(item => `${item.marketplace}: ${item.error || item.status}`).join('; '));
      const refused = summary.filter(item => item.status === 'rejected_by_server');
      if (refused.length) {
        const reason = refused.map(item => `${item.marketplace}: ${item.error || item.status}`).join('; ');
        // On disk before the entry is removed: a restart must not turn a refusal into a success.
        const state = loadAgentState(dir);
        saveAgentState(dir, { ...state, refusals: Object.fromEntries([...Object.entries(state.refusals), [entry.id, reason]].slice(-100)) });
        log('warn', 'agent.delivery.refused', { kind: entry.kind, reason });
      }
      return;
    }
    // Documents first: a run is recorded as successful only once what it captured is stored.
    for (const document of entry.payload.documents || []) await api.uploadDocument(session, document);
    await api.reportRun(session, { ...entry.payload.run, worker_id: workerId() });
  }

  async function drain() {
    const due = dueDeliveries(dir, now().getTime());
    if (!due.length) return;
    const session = await authorize().catch(() => null);
    if (!canDeliver(session)) return;
    for (const entry of due) {
      try {
        await deliver(entry, session);
      } catch (error) {
        recordDeliveryFailure(dir, entry, error.message, now().getTime());
        log('warn', 'agent.delivery.retry', { kind: entry.kind, attempts: entry.attempts + 1, reason: error.message });
        continue;
      }
      // The server has it: a local error from here on neither queues it again nor stops the pass.
      // A file that cannot be removed is sent again later, which the server takes as the same delivery.
      for (const step of [() => removeDelivery(dir, entry.id), () => onDelivered(entry)]) {
        try { step(); } catch (error) { log('warn', 'agent.delivery.after_failed', { kind: entry.kind, reason: error.message }); }
      }
      log('info', 'agent.delivery.done', { kind: entry.kind, attempts: entry.attempts + 1 });
    }
  }

  /** Sends everything that is due, oldest first. Passes run one after another, so a caller's pass includes what it just queued. */
  const flush = () => (flushed = flushed.then(drain, drain));

  const queueRateCardRun = payload => enqueueDelivery(dir, { kind: 'rate_card_run', payload }, now());
  const isQueued = id => listDeliveries(dir).some(entry => entry.id === id);
  const rejectionOf = id => loadAgentState(dir).refusals[id] || null;
  const queuedCardDates = () => listDeliveries(dir)
    .filter(entry => entry.kind === 'rate_card_run' && !entry.payload.error)
    .map(entry => entry.payload.localDate);

  function queueAgentRun({ account, reportType, status, message = null, errorCode = null, details = {}, documents = [], jobId = null, at = now() }) {
    const runDate = localDateKey(at);
    // Made once and stored with the entry: every retry sends the same key, and two runs never share one.
    const runKey = randomBytes(32).toString('hex');
    return enqueueDelivery(dir, { kind: 'agent_run', payload: { documents, run: {
      run_key: runKey, marketplace: account === 'flipkart_shopsy' ? 'flipkart' : account,
      seller_account: MYNTRA_ACCOUNTS.includes(account) ? account : 'default',
      report_type: reportType, run_date: runDate, status, error_code: errorCode,
      message: message ? String(message).slice(0, 1000) : null, details, job_id: jobId
    } } }, at);
  }

  /** Records a sign-in outcome. Returns true when the account's state changed. */
  function setSignedIn(account, signedIn, message = null) {
    if (!ACCOUNT_IDS.includes(account)) return false;
    const { state, changed } = setAccountSignIn(loadAgentState(dir), account, signedIn, { message, now: now() });
    // Signing in again checks for missed dates at once instead of at the next six-hourly pass.
    saveAgentState(dir, changed && signedIn ? { ...state, gapCheckedAt: null } : state);
    if (!changed) return false;
    if (signedIn) {
      const backfill = account === 'flipkart_shopsy' ? loadBackfillState(dir) : null;
      if (backfill) saveBackfillState(dir, { ...backfill, items: backfill.items.map(item =>
        (item.status === 'waiting_sign_in' ? { ...item, retryAt: null } : item)) });
    } else {
      queueAgentRun({ account, reportType: account === 'flipkart_shopsy' ? 'rate_card' : 'myntra_logistics',
        status: 'signin_required', errorCode: 'SIGNIN_REQUIRED', message });
    }
    onSignInChange({ account, label: ACCOUNT_LABELS[account], signedIn });
    return true;
  }

  const signInRequired = () => {
    const state = loadAgentState(dir);
    return ACCOUNT_IDS.filter(account => needsSignIn(state, account))
      .map(account => ({ account, label: ACCOUNT_LABELS[account], message: state.accounts[account].message, since: state.accounts[account].since }));
  };

  /** Asks the server which dates it has nothing for and queues them as a date-by-date backfill. */
  async function recoverMissingDates({ sellerAccount = 'default', marketplaces = ['flipkart', 'shopsy'] } = {}) {
    const current = now();
    let state = loadAgentState(dir);
    if (needsSignIn(state, 'flipkart_shopsy')) return [];
    if (state.gapCheckedAt && current.getTime() - Date.parse(state.gapCheckedAt) < GAP_CHECK_MS) return [];
    const session = await authorize().catch(() => null);
    if (!canDeliver(session)) return [];
    const gaps = await api.fetchGaps(session, sellerAccount, marketplaces);
    const today = localDateKey(current);
    const missing = Object.values(gaps?.missing || {}).flat().filter(date => date >= BACKFILL_FIRST_DATE && date < today);
    const backfill = loadBackfillState(dir);
    state = loadAgentState(dir);
    const plan = planRecovery(state, { missing, pendingDates: queuedCardDates(), backfill, limit: BACKFILL_MAX_DAYS });
    const { dates } = plan;
    if (dates.length) {
      saveBackfillState(dir, startBackfill(backfill, { dates, recovery: true }, { today, now: current.getTime() }));
      log('info', 'agent.recovery.queued', { from: dates[0], to: dates[dates.length - 1], dates: dates.length });
    }
    saveAgentState(dir, { ...plan.state, gapCheckedAt: current.toISOString() });
    return dates;
  }

  const scheduleOf = (config, account) => {
    const entry = loadAgentState(dir).accounts[account] || {};
    return { ...config, scheduleState: entry.scheduleState || null, lastScheduledRunDate: entry.lastScheduledRunDate || null };
  };

  /** The first Myntra account due now. Each account keeps its own attempts, so one failing never holds the other. */
  const dueMyntraAccount = (config, hasSignIn) => {
    const state = loadAgentState(dir);
    return MYNTRA_ACCOUNTS.find(account => hasSignIn(account) && !needsSignIn(state, account)
      && isScheduleDue(scheduleOf(config, account), now())) || null;
  };

  function recordMyntraAttempt(config, account, startedAt, { success, error = null }) {
    const next = recordScheduleAttempt(scheduleOf(config, account), startedAt, { success, error });
    saveAgentState(dir, setAccountFields(loadAgentState(dir), account, {
      scheduleState: next.scheduleState, lastScheduledRunDate: next.lastScheduledRunDate || null }));
  }

  /** What the heartbeat carries to the web dashboard: states and counts, never cookies or payloads. */
  function summary({ nextRunAt = null, version = null } = {}) {
    const state = loadAgentState(dir);
    return {
      version, nextRunAt,
      accounts: ACCOUNT_IDS.filter(account => state.accounts[account]?.state).map(account => ({
        account, state: state.accounts[account].state, since: state.accounts[account].since || null,
        message: state.accounts[account].message || null
      })),
      outbox: outboxSummary(dir)
    };
  }

  return {
    flush, queueRateCardRun, queueAgentRun, isQueued, rejectionOf, queuedCardDates, setSignedIn, signInRequired,
    needsSignIn: account => needsSignIn(loadAgentState(dir), account),
    recoverMissingDates, dueMyntraAccount, recordMyntraAttempt, summary
  };
}
