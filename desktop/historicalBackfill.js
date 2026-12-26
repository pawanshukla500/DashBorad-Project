/**
 * Historical rate-card backfill: the Seller Hub rate card as it stood on each date,
 * read through the portal's own date filter.
 *
 * Scraping every day of a range costs about 30 minutes per date, so the backfill
 * samples the range weekly and then bisects every interval whose two ends differ
 * until each change is pinned to the first day it appears. A change is therefore
 * dated by the portal's own history, not by the day the desktop happened to run.
 *
 * Pure logic plus small file helpers. The scrape, the report and the sign-in live
 * in main.js.
 */
import fs from 'node:fs';
import path from 'node:path';

export const BACKFILL_FIRST_DATE = '2026-10-27';
export const BACKFILL_MAX_DAYS = 62;
export const BACKFILL_MAX_ATTEMPTS = 3;
export const BACKFILL_SIGN_IN_RETRY_MS = 10 * 60 * 1000;
export const BACKFILL_FAILURE_RETRY_MS = 15 * 60 * 1000;
const FAMILIES = ['commissions', 'fixedFees', 'collectionFees', 'reverseShipping', 'pickPackFees'];
const REQUEST_FILE = 'backfill-request.json';
const STATE_FILE = 'backfill-state.json';

const dayMs = 86400000;
const toTime = date => Date.parse(`${date}T00:00:00Z`);
export const isIsoDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
export const addDays = (date, days) => new Date(toTime(date) + days * dayMs).toISOString().slice(0, 10);
export const dayDiff = (from, to) => Math.round((toTime(to) - toTime(from)) / dayMs);

export function sampleDates(from, to, step = 7) {
  const dates = [];
  for (let date = from; date <= to; date = addDays(date, step)) dates.push(date);
  if (dates[dates.length - 1] !== to) dates.push(to);
  return dates;
}

export function parseBackfillRange(request = {}, { today }) {
  if (Array.isArray(request.dates)) {
    const dates = [...new Set(request.dates)];
    if (!dates.length || dates.some(date => !isIsoDate(date))) throw new Error('dates must be YYYY-MM-DD values.');
    if (!isIsoDate(today) || dates.some(date => date < BACKFILL_FIRST_DATE || date > today)) {
      throw new Error(`Each date must fall between ${BACKFILL_FIRST_DATE} and today.`);
    }
    if (dates.length > BACKFILL_MAX_DAYS) throw new Error(`A backfill covers at most ${BACKFILL_MAX_DAYS} dates.`);
    return dates.sort();
  }
  const { from, to, step = 7 } = request;
  if (!isIsoDate(from) || !isIsoDate(to)) throw new Error('from and to must be YYYY-MM-DD dates.');
  if (!isIsoDate(today) || from < BACKFILL_FIRST_DATE) throw new Error(`The backfill starts no earlier than ${BACKFILL_FIRST_DATE}.`);
  if (to > today) throw new Error('The backfill cannot include a future date.');
  if (from > to) throw new Error('from must not be after to.');
  if (dayDiff(from, to) > BACKFILL_MAX_DAYS) throw new Error(`A backfill covers at most ${BACKFILL_MAX_DAYS} days.`);
  if (!Number.isInteger(step) || step < 1 || step > 14) throw new Error('step must be 1 to 14 days.');
  return sampleDates(from, to, step);
}

/** The as-of date a manual historical scrape may use, or null when the request is not a valid past date. */
export function backfillAsOfDate(value, { today }) {
  if (!isIsoDate(value) || !isIsoDate(today)) return null;
  return value >= BACKFILL_FIRST_DATE && value <= today ? value : null;
}

// Seller Hub lists an empty ₹0 - ₹0 commission slab at 0% beside its real slabs. It prices no order, so it is
// ignored here, exactly as the desktop drops it when it reads the card.
const isPlaceholder = row => Number(row.price_min) === 0 && Number(row.price_max) === 0 && Number(row.rate ?? 0) === 0;
const canonicalRow = row => JSON.stringify(Object.keys(row).sort().map(key => [key,
  typeof row[key] === 'number' ? Number(row[key].toFixed(6)) : row[key]]));

/** Canonical fee rows per marketplace, category, brand and fee family: equal fees give equal fingerprints. */
export function snapshotFingerprint(cards = []) {
  const fingerprint = {};
  for (const card of Array.isArray(cards) ? cards : []) {
    const scope = `${card.marketplace}|${card.category}|${String(card.brand || '').trim().toLowerCase()}`;
    for (const family of FAMILIES) {
      const rows = (Array.isArray(card[family]) ? card[family] : []).filter(row => !(family === 'commissions' && isPlaceholder(row)));
      fingerprint[`${scope}|${family}`] = rows.map(canonicalRow).sort();
    }
  }
  return fingerprint;
}

export function changedKeys(before = {}, after = {}) {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter(key => JSON.stringify(before[key] || []) !== JSON.stringify(after[key] || [])).sort();
}

/** Midpoints of every interval, longer than one day, whose two ends differ. */
export function refinementDates(samples = {}) {
  const dates = Object.keys(samples).sort();
  const midpoints = [];
  for (let index = 0; index + 1 < dates.length; index++) {
    const from = dates[index];
    const to = dates[index + 1];
    if (dayDiff(from, to) <= 1 || !changedKeys(samples[from], samples[to]).length) continue;
    midpoints.push(addDays(from, Math.floor(dayDiff(from, to) / 2)));
  }
  return midpoints;
}

export function createBackfillState({ dates, requestedAt }) {
  return {
    requestedAt,
    items: dates.map(date => ({ date, status: 'pending', attempts: 0, origin: 'sample', retryAt: null, error: null })),
    samples: {},
  };
}

/** Adds a request's dates to the state. Finished dates stay finished; a requested date that failed is queued again. */
export function startBackfill(state, request, { today, now }) {
  const dates = parseBackfillRange(request, { today });
  const base = state && Array.isArray(state.items) ? state : createBackfillState({ dates: [], requestedAt: new Date(now).toISOString() });
  const requested = new Set(dates);
  // Recovery asks for dates the server does not have, so one finished locally is queued again too.
  const origin = request.recovery ? 'recovery' : 'sample';
  const restart = request.recovery ? ['failed', 'done'] : ['failed'];
  const items = base.items.map(item => (requested.has(item.date) && restart.includes(item.status)
    ? { ...item, status: 'pending', attempts: 0, origin: request.recovery ? origin : item.origin, retryAt: null, error: null }
    : item));
  const known = new Set(items.map(item => item.date));
  items.push(...dates.filter(date => !known.has(date))
    .map(date => ({ date, status: 'pending', attempts: 0, origin, retryAt: null, error: null })));
  return { ...base, requestedAt: base.requestedAt || new Date(now).toISOString(), items: items.sort((a, b) => a.date.localeCompare(b.date)) };
}

/** A date that was running when the worker stopped is queued again; the interrupted attempt does not count. */
export function recoverInterruptedBackfill(state) {
  if (!state || !Array.isArray(state.items)) return state;
  return {
    ...state,
    items: state.items.map(item => (item.status === 'running'
      ? { ...item, status: 'pending', startedAt: null, error: 'Interrupted by a restart; queued again.' }
      : item))
  };
}

export function nextBackfillItem(state, now) {
  return (state?.items || [])
    .filter(item => (item.status === 'pending' || item.status === 'waiting_sign_in') && (!item.retryAt || Date.parse(item.retryAt) <= now))
    .sort((a, b) => a.date.localeCompare(b.date))[0] || null;
}

export function markBackfillRunning(state, date, now) {
  const item = state.items.find(entry => entry.date === date);
  if (item) Object.assign(item, { status: 'running', startedAt: new Date(now).toISOString() });
  return state;
}

/** Records one scrape-and-report outcome; a finished date may add the midpoints that still need pinning down. */
export function recordBackfillResult(state, date, outcome, now) {
  const item = state.items.find(entry => entry.date === date);
  if (!item) return state;
  if (outcome.ok) {
    Object.assign(item, { status: 'done', retryAt: null, error: null, completedAt: new Date(now).toISOString() });
    // A recovered date is one missed day, not a sample of a range: it never asks for midpoints.
    if (item.origin === 'recovery') return state;
    state.samples = { ...state.samples, [date]: outcome.fingerprint };
    const known = new Set(state.items.map(entry => entry.date));
    for (const midpoint of refinementDates(state.samples)) {
      if (!known.has(midpoint)) state.items.push({ date: midpoint, status: 'pending', attempts: 0, origin: 'refinement', retryAt: null, error: null });
    }
    state.items.sort((a, b) => a.date.localeCompare(b.date));
    return state;
  }
  if (outcome.signIn) {
    Object.assign(item, { status: 'waiting_sign_in', retryAt: new Date(now + BACKFILL_SIGN_IN_RETRY_MS).toISOString(), error: outcome.error || 'Seller Hub sign-in required' });
    return state;
  }
  item.attempts += 1;
  item.error = outcome.error || 'Extraction failed.';
  if (item.attempts >= BACKFILL_MAX_ATTEMPTS) {
    Object.assign(item, { status: 'failed', retryAt: null });
  } else {
    Object.assign(item, { status: 'pending', retryAt: new Date(now + BACKFILL_FAILURE_RETRY_MS).toISOString() });
  }
  return state;
}

/** A card refused after its date was marked done (it was queued during an outage) makes that date a failed one. */
export function applyRefusals(state, rejectionOf, now) {
  const refused = (state?.items || []).filter(item => item.status === 'done' && item.deliveryId && rejectionOf(item.deliveryId));
  for (const item of refused) {
    delete state.samples?.[item.date]; // the server never took that card: it is no evidence of a change
    recordBackfillResult(state, item.date, { ok: false, error: rejectionOf(item.deliveryId) }, now);
  }
  return refused.length > 0;
}

export function backfillSummary(state) {
  const items = state?.items || [];
  const count = status => items.filter(item => item.status === status).length;
  const dates = Object.keys(state?.samples || {}).sort();
  const changes = [];
  for (let index = 0; index + 1 < dates.length; index++) {
    const keys = changedKeys(state.samples[dates[index]], state.samples[dates[index + 1]]);
    if (keys.length) changes.push({ after: dates[index], on: dates[index + 1], families: keys.length });
  }
  return { total: items.length, done: count('done'), pending: count('pending'), running: count('running'),
    waitingSignIn: count('waiting_sign_in'), failed: count('failed'), changes };
}

export function saveBackfillState(dir, state) {
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, STATE_FILE);
  const temp = `${target}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(state));
  fs.renameSync(temp, target);
}

export function loadBackfillState(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, STATE_FILE), 'utf8'));
  } catch {
    return null;
  }
}

/** Reads and removes a queued request, so a request is accepted once. A malformed request is removed and reported. */
export function takeBackfillRequest(dir) {
  const file = path.join(dir, REQUEST_FILE);
  if (!fs.existsSync(file)) return null;
  try {
    return { request: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (error) {
    return { error: `The queued backfill request is not valid JSON: ${error.message}` };
  } finally {
    fs.rmSync(file, { force: true });
  }
}

export function queueBackfillRequest(dir, request) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, REQUEST_FILE), JSON.stringify(request));
}
