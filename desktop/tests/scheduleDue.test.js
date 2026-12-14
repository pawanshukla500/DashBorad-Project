// India has no DST, so local times below are unambiguous.
process.env.TZ = 'Asia/Kolkata';

import test from 'node:test';
import assert from 'node:assert/strict';
import { isScheduleDue, localDateKey, migrateScheduleTime, nextScheduledTime, recordScheduleAttempt, SCHEDULE_TIME_MIGRATION } from '../scheduleDue.js';

const at = (hour, minute = 0, day = 4) => new Date(2026, 11, day, hour, minute);
const base = { scheduledHour: 6, scheduledMinute: 0 };

test('localDateKey uses the local calendar, not UTC', () => {
  const lateUtc = new Date('2026-12-03T20:00:00Z'); // 01:30 on 4 Dec in India
  assert.equal(lateUtc.toISOString().slice(0, 10), '2026-12-03');
  assert.equal(localDateKey(lateUtc), '2026-12-04');
  assert.equal(localDateKey(new Date(2026, 0, 5)), '2026-01-05');
});

test('due at or after the scheduled time, never before', () => {
  assert.equal(isScheduleDue(base, at(5, 59)), false);
  assert.equal(isScheduleDue(base, at(6, 0)), true);
  assert.equal(isScheduleDue(base, at(14, 30)), true, 'a missed run (PC asleep) still starts later that day');
  assert.equal(nextScheduledTime(base, at(5, 0)).getTime(), at(6, 0).getTime());
});

test('not due again after a successful run today; next run is tomorrow', () => {
  const done = recordScheduleAttempt(base, at(6, 0), { success: true });
  assert.equal(done.lastScheduledRunDate, '2026-12-04');
  assert.equal(done.scheduleState.lastResult, 'success');
  assert.equal(isScheduleDue(done, at(23, 0)), false);
  assert.equal(nextScheduledTime(done, at(7, 0)).getTime(), at(6, 0, 5).getTime());
  assert.equal(isScheduleDue(done, at(6, 0, 5)), true, 'a new day is due again');
  assert.equal(base.scheduleState, undefined, 'the input config is not mutated');
});

test('a failed attempt retries after 30 minutes, at most 3 attempts a day', () => {
  let config = recordScheduleAttempt(base, at(6, 0), { success: false, error: 'Seller Hub sign-in required' });
  assert.equal(config.lastScheduledRunDate, undefined);
  assert.deepEqual({ ...config.scheduleState, lastAttemptAt: undefined },
    { date: '2026-12-04', attempts: 1, lastAttemptAt: undefined, lastResult: 'failed', lastError: 'Seller Hub sign-in required' });
  assert.equal(isScheduleDue(config, at(6, 29)), false);
  assert.equal(nextScheduledTime(config, at(6, 10)).getTime(), at(6, 30).getTime());
  assert.equal(isScheduleDue(config, at(6, 30)), true);
  config = recordScheduleAttempt(config, at(6, 30), { success: false, error: 'x' });
  config = recordScheduleAttempt(config, at(7, 0), { success: false, error: 'x' });
  assert.equal(config.scheduleState.attempts, 3);
  assert.equal(isScheduleDue(config, at(12, 0)), false, 'capped at 3 attempts');
  assert.equal(nextScheduledTime(config, at(12, 0)).getTime(), at(6, 0, 5).getTime());
  const nextDay = recordScheduleAttempt(config, at(6, 0, 5), { success: false });
  assert.equal(nextDay.scheduleState.attempts, 1, 'attempts reset on a new day');
});

test('disabled or invalid schedules are never due', () => {
  assert.equal(isScheduleDue({ ...base, scheduleEnabled: false }, at(7)), false);
  assert.equal(nextScheduledTime({ ...base, scheduleEnabled: false }, at(7)), null);
  for (const bad of [{ scheduledHour: 24, scheduledMinute: 0 }, { scheduledHour: -1, scheduledMinute: 0 },
    { scheduledHour: '6', scheduledMinute: 0 }, { scheduledHour: 6.5, scheduledMinute: 0 }, { scheduledHour: 6, scheduledMinute: 60 }, {}]) {
    assert.equal(isScheduleDue(bad, at(23, 59)), false, JSON.stringify(bad));
    assert.equal(nextScheduledTime(bad, at(1)), null);
  }
});

test('hour 0 means midnight, not the 06:00 default', () => {
  const midnight = { scheduledHour: 0, scheduledMinute: 0 };
  assert.equal(isScheduleDue(midnight, at(0, 0)), true);
  assert.equal(isScheduleDue(midnight, at(0, 5)), true);
  const ran = recordScheduleAttempt(midnight, at(0, 1), { success: true });
  assert.equal(nextScheduledTime(ran, at(0, 2)).getTime(), at(0, 0, 5).getTime());
});

test('a saved 06:00 schedule moves to the 12:00 default once; an hour the operator chose is kept', () => {
  const legacy = { scheduledHour: 6, scheduledMinute: 0, scheduleEnabled: true };
  const moved = migrateScheduleTime(legacy);
  assert.equal(moved.scheduledHour, 12);
  assert.equal(moved.scheduledMinute, 0);
  assert.equal(moved.scheduleTimeMigration, SCHEDULE_TIME_MIGRATION);
  assert.equal(migrateScheduleTime(moved), moved, 'a migrated config is returned unchanged, so nothing is saved again');
  assert.equal(legacy.scheduledHour, 6, 'the input config is not mutated');
  assert.equal(migrateScheduleTime({ scheduledHour: 9, scheduledMinute: 30 }).scheduledHour, 9);
  assert.equal(migrateScheduleTime({ scheduledHour: 6 }).scheduledHour, 12, 'a saved hour without a minute uses the 00 default');
  assert.equal(migrateScheduleTime({ scheduledHour: 6, scheduledMinute: 30 }).scheduledHour, 6, 'only 06:00 is the old default');
  assert.equal(migrateScheduleTime({ scheduledHour: 6, scheduledMinute: 0, scheduleTimeMigration: 1 }).scheduledHour, 6,
    'after the migration an operator may pick 06:00 again');
  assert.equal(migrateScheduleTime(undefined), undefined);
});
