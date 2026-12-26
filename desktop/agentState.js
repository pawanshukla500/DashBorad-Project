// Per-account agent state that must survive a restart: whether each portal sign-in works, the Myntra daily
// schedule of each account, and how often a missed date has been queued again. Accounts never share a key.
import fs from 'node:fs';
import path from 'node:path';

const STATE_FILE = 'agent-state.json';
export const ACCOUNT_IDS = ['flipkart_shopsy', 'myntra_vb', 'myntra_ej'];
export const ACCOUNT_LABELS = { flipkart_shopsy: 'Flipkart / Shopsy Seller Hub', myntra_vb: 'Myntra VB Export', myntra_ej: 'Myntra Ethnic Junction' };
export const MAX_RECOVERIES_PER_DATE = 3;

export const isSellerHubSignInError = message => /Seller Hub (?:login|sign-in)/i.test(String(message || ''));
export const isMyntraSignInError = result => result?.errorCode === 'SIGNIN_REQUIRED'
  || (result?.errorCode === 'WRONG_ACCOUNT' && /portal session is none/i.test(String(result?.error || '')));

export function loadAgentState(dir) {
  let stored = {};
  try { stored = JSON.parse(fs.readFileSync(path.join(dir, STATE_FILE), 'utf8')) || {}; } catch {}
  return {
    accounts: stored.accounts || {}, recoveries: stored.recoveries || {}, gapCheckedAt: stored.gapCheckedAt || null,
    refusals: stored.refusals || {} // delivery id -> why the server refused it
  };
}

export function saveAgentState(dir, state) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, STATE_FILE);
  fs.writeFileSync(`${target}.tmp`, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(`${target}.tmp`, target);
}

export const needsSignIn = (state, account) => state.accounts[account]?.state === 'needs_login';

/** Returns { state, changed }: `changed` is true only on a transition, so a notification fires once. */
export function setAccountSignIn(state, account, signedIn, { message = null, now = new Date() } = {}) {
  const previous = state.accounts[account] || {};
  const next = signedIn ? 'ok' : 'needs_login';
  const changed = previous.state !== next;
  const entry = {
    ...previous, state: next,
    since: changed ? now.toISOString() : previous.since,
    message: signedIn ? null : String(message || 'Sign in again in the desktop app.').slice(0, 300),
    // A renewed sign-in gets a fresh set of attempts, so the paused run starts now instead of tomorrow.
    ...(changed && signedIn ? { scheduleState: null } : {})
  };
  return { state: { ...state, accounts: { ...state.accounts, [account]: entry } }, changed };
}

export function setAccountFields(state, account, fields) {
  return { ...state, accounts: { ...state.accounts, [account]: { ...state.accounts[account], ...fields } } };
}

/**
 * The server is the record of what was committed. Of the dates it reports missing, returns those to scrape
 * again: not already waiting to be delivered or scraped, and not queued too often (a date the portal cannot
 * serve completely must not loop for ever).
 */
export function planRecovery(state, { missing = [], pendingDates = [], backfill = null, limit = Infinity } = {}) {
  const waiting = new Set([...pendingDates,
    ...(backfill?.items || []).filter(item => ['pending', 'running', 'waiting_sign_in'].includes(item.status)).map(item => item.date)]);
  const dates = [...new Set(missing)].sort()
    .filter(date => !waiting.has(date) && (state.recoveries[date] || 0) < MAX_RECOVERIES_PER_DATE)
    .slice(0, limit); // a date left for later keeps all its tries
  const recoveries = { ...state.recoveries };
  for (const date of dates) recoveries[date] = (recoveries[date] || 0) + 1;
  return { dates, state: { ...state, recoveries } };
}
