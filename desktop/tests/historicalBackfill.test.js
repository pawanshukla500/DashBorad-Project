import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  addDays, backfillAsOfDate, backfillSummary, changedKeys, createBackfillState, dayDiff, loadBackfillState,
  markBackfillRunning, nextBackfillItem, parseBackfillRange, queueBackfillRequest, recordBackfillResult,
  refinementDates, saveBackfillState, sampleDates, snapshotFingerprint, startBackfill, takeBackfillRequest
} from '../historicalBackfill.js';

const TODAY = '2026-12-10';
const NOW = Date.parse('2026-12-10T07:00:00Z');

const card = (rate, extra = {}) => ({
  marketplace: 'flipkart', category: 'kurta', brand: 'Sangria',
  commissions: [{ price_min: 0, price_max: 10000000, rate }],
  fixedFees: [], collectionFees: [], reverseShipping: [], pickPackFees: [], ...extra,
});

test('a November to 9 December backfill samples weekly and keeps both ends', () => {
  assert.deepEqual(parseBackfillRange({ from: '2026-11-01', to: '2026-12-09' }, { today: TODAY }),
    ['2026-11-01', '2026-11-08', '2026-11-15', '2026-11-22', '2026-11-29', '2026-12-06', '2026-12-09']);
  assert.deepEqual(sampleDates('2026-11-01', '2026-11-03', 1), ['2026-11-01', '2026-11-02', '2026-11-03']);
  assert.equal(dayDiff('2026-11-01', '2026-12-09'), 38);
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
});

test('a request is rejected when it is future-dated, too early, too long, reversed or malformed', () => {
  assert.throws(() => parseBackfillRange({ from: '2026-12-08', to: '2026-12-11' }, { today: TODAY }), /future date/);
  assert.throws(() => parseBackfillRange({ from: '2026-10-01', to: '2026-10-30' }, { today: TODAY }), /starts no earlier/);
  assert.throws(() => parseBackfillRange({ from: '2026-09-01', to: '2026-12-09' }, { today: TODAY }), /starts no earlier/);
  assert.throws(() => parseBackfillRange({ from: '2026-11-20', to: '2026-11-01' }, { today: TODAY }), /must not be after/);
  assert.throws(() => parseBackfillRange({ from: '2026-11-01', to: '2026-12-09', step: 0 }, { today: TODAY }), /step/);
  assert.throws(() => parseBackfillRange({ from: 'Nov 1', to: '2026-12-09' }, { today: TODAY }), /YYYY-MM-DD/);
  assert.throws(() => parseBackfillRange({ dates: ['2026-11-01', 'soon'] }, { today: TODAY }), /YYYY-MM-DD/);
});

test('an explicit list of dates is accepted once each, in order', () => {
  assert.deepEqual(parseBackfillRange({ dates: ['2026-12-03', '2026-11-01', '2026-12-03'] }, { today: TODAY }), ['2026-11-01', '2026-12-03']);
});

test('a manual historical scrape may only use a past date within the backfill window', () => {
  assert.equal(backfillAsOfDate('2026-11-15', { today: TODAY }), '2026-11-15');
  assert.equal(backfillAsOfDate('2026-12-10', { today: TODAY }), '2026-12-10');
  assert.equal(backfillAsOfDate('2026-12-11', { today: TODAY }), null);
  assert.equal(backfillAsOfDate('2026-10-01', { today: TODAY }), null);
  assert.equal(backfillAsOfDate('15/11/2026', { today: TODAY }), null);
  assert.equal(backfillAsOfDate(undefined, { today: TODAY }), null);
});

test('the fingerprint ignores the empty ₹0 - ₹0 placeholder and names only the fee that changed', () => {
  const clean = snapshotFingerprint([card(0.1896)]);
  const withPlaceholder = snapshotFingerprint([{ ...card(0.1896), commissions: [{ price_min: 0, price_max: 0, rate: 0 }, { price_min: 0, price_max: 10000000, rate: 0.1896 }] }]);
  assert.deepEqual(withPlaceholder, clean);
  assert.deepEqual(changedKeys(clean, snapshotFingerprint([card(0.1896)])), []);
  const changed = changedKeys(clean, snapshotFingerprint([card(0.2)]));
  assert.deepEqual(changed, ['flipkart|kurta|sangria|commissions']);
});

test('the bisection pins a change to the first day the portal shows it, without scanning every day', () => {
  const portal = date => snapshotFingerprint([card(date >= '2026-11-20' ? 0 : 0.1)]);
  let state = startBackfill(null, { from: '2026-11-01', to: '2026-12-09', step: 7 }, { today: TODAY, now: NOW });
  let processed = 0;
  for (let index = 0; index < 60; index++) {
    const item = nextBackfillItem(state, NOW);
    if (!item) break;
    processed += 1;
    markBackfillRunning(state, item.date, NOW);
    recordBackfillResult(state, item.date, { ok: true, fingerprint: portal(item.date) }, NOW);
  }
  assert.equal(state.items.every(item => item.status === 'done'), true);
  const summary = backfillSummary(state);
  assert.deepEqual(summary.changes, [{ after: '2026-11-19', on: '2026-11-20', families: 1 }]);
  assert.ok(processed < 38, `expected far fewer scrapes than days, got ${processed}`);
});

test('refinement names the midpoints of intervals whose ends differ, and nothing else', () => {
  assert.deepEqual(refinementDates({ '2026-11-01': { a: ['x'] }, '2026-11-08': { a: ['x'] } }), []);
  assert.deepEqual(refinementDates({ '2026-11-01': { a: ['x'] }, '2026-11-08': { a: ['y'] } }), ['2026-11-04']);
  assert.deepEqual(refinementDates({ '2026-11-01': { a: ['x'] }, '2026-11-02': { a: ['y'] } }), []);
});

test('a failed date is retried later and given up after three attempts; a sign-in wait does not use an attempt', () => {
  let state = startBackfill(null, { dates: ['2026-11-01'] }, { today: TODAY, now: NOW });
  recordBackfillResult(state, '2026-11-01', { ok: false, error: 'FSN search failed' }, NOW);
  assert.equal(state.items[0].status, 'pending');
  assert.equal(state.items[0].attempts, 1);
  assert.equal(nextBackfillItem(state, NOW), null, 'not before its retry time');
  assert.equal(nextBackfillItem(state, NOW + 16 * 60 * 1000)?.date, '2026-11-01');
  recordBackfillResult(state, '2026-11-01', { ok: false, signIn: true, error: 'Seller Hub sign-in required' }, NOW);
  assert.equal(state.items[0].status, 'waiting_sign_in');
  assert.equal(state.items[0].attempts, 1, 'a sign-in wait is not a failed attempt');
  recordBackfillResult(state, '2026-11-01', { ok: false, error: 'again' }, NOW + 11 * 60 * 1000);
  recordBackfillResult(state, '2026-11-01', { ok: false, error: 'and again' }, NOW + 40 * 60 * 1000);
  assert.equal(state.items[0].status, 'failed');
  assert.equal(backfillSummary(state).failed, 1);
});

test('a new request keeps finished dates finished and adds only the dates it is missing', () => {
  let state = startBackfill(null, { dates: ['2026-11-01', '2026-11-08'] }, { today: TODAY, now: NOW });
  markBackfillRunning(state, '2026-11-01', NOW);
  recordBackfillResult(state, '2026-11-01', { ok: true, fingerprint: {} }, NOW);
  state = startBackfill(state, { dates: ['2026-11-01', '2026-11-15'] }, { today: TODAY, now: NOW });
  assert.deepEqual(state.items.map(item => [item.date, item.status]), [['2026-11-01', 'done'], ['2026-11-08', 'pending'], ['2026-11-15', 'pending']]);
});

test('the state and the queued request survive a restart and a request is accepted once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backfill-'));
  try {
    const state = createBackfillState({ dates: ['2026-11-01'], requestedAt: '2026-12-10T07:00:00.000Z' });
    saveBackfillState(dir, state);
    assert.deepEqual(loadBackfillState(dir), state);
    queueBackfillRequest(dir, { from: '2026-11-01', to: '2026-12-09' });
    assert.deepEqual(takeBackfillRequest(dir).request, { from: '2026-11-01', to: '2026-12-09' });
    assert.equal(takeBackfillRequest(dir), null, 'a taken request is removed');
    fs.writeFileSync(path.join(dir, 'backfill-request.json'), '{not json');
    assert.match(takeBackfillRequest(dir).error, /not valid JSON/);
    assert.equal(fs.existsSync(path.join(dir, 'backfill-request.json')), false, 'a malformed request is removed too');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
