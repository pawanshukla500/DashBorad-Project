import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBackfillState, parseBackfillRange, recoverInterruptedBackfill, startBackfill } from '../historicalBackfill.js';

const today = '2026-12-10';
const now = Date.parse('2026-12-10T08:00:00Z');

test('explicit dates before the first backfill date are refused', () => {
  assert.throws(() => parseBackfillRange({ dates: ['2026-10-01'] }, { today }), /between/);
});

test('explicit dates after today are refused', () => {
  assert.throws(() => parseBackfillRange({ dates: ['2026-12-11'] }, { today }), /between/);
});

test('explicit dates are sorted and de-duplicated', () => {
  assert.deepEqual(parseBackfillRange({ dates: ['2026-11-08', '2026-11-01', '2026-11-08'] }, { today }), ['2026-11-01', '2026-11-08']);
});

test('a range that starts before the first backfill date is still refused', () => {
  assert.throws(() => parseBackfillRange({ from: '2026-10-01', to: '2026-10-05' }, { today }), /starts no earlier/);
});

test('a requested date that failed after its attempts is queued again; finished dates stay finished', () => {
  const state = { requestedAt: '2026-12-10T07:00:00.000Z', samples: {}, items: [
    { date: '2026-11-01', status: 'failed', attempts: 3, origin: 'sample', retryAt: null, error: 'boom' },
    { date: '2026-11-08', status: 'done', attempts: 1, origin: 'sample', retryAt: null, error: null }
  ] };
  const next = startBackfill(state, { dates: ['2026-11-01', '2026-11-15'] }, { today, now });
  const byDate = Object.fromEntries(next.items.map(item => [item.date, item]));
  assert.equal(byDate['2026-11-01'].status, 'pending');
  assert.equal(byDate['2026-11-01'].attempts, 0);
  assert.equal(byDate['2026-11-01'].error, null);
  assert.equal(byDate['2026-11-08'].status, 'done');
  assert.equal(byDate['2026-11-15'].status, 'pending');
});

test('a date that was running when the worker stopped is queued again without counting an attempt', () => {
  const state = { items: [
    { date: '2026-11-01', status: 'running', attempts: 1, startedAt: '2026-12-10T07:15:00.000Z', retryAt: null, error: null },
    { date: '2026-11-08', status: 'done', attempts: 1, retryAt: null, error: null }
  ] };
  const next = recoverInterruptedBackfill(state);
  assert.equal(next.items[0].status, 'pending');
  assert.equal(next.items[0].attempts, 1);
  assert.match(next.items[0].error, /Interrupted/);
  assert.equal(next.items[1].status, 'done');
  assert.equal(recoverInterruptedBackfill(null), null);
});

test('a fresh state takes a new request', () => {
  const next = startBackfill(createBackfillState({ dates: [], requestedAt: '2026-12-10T07:00:00.000Z' }), { dates: ['2026-11-01'] }, { today, now });
  assert.equal(next.items.length, 1);
  assert.equal(next.items[0].status, 'pending');
});
