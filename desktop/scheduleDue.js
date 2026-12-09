// Pure daily-schedule rules for the desktop worker. All times use the local
// calendar of this PC: the operator sets the hour in their own time zone.
export const SCHEDULE_RETRY_MS = 30 * 60 * 1000;
export const SCHEDULE_MAX_ATTEMPTS = 3;
export const SCHEDULE_TIME_MIGRATION = 1;

const pad = value => String(value).padStart(2, '0');

export function localDateKey(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function isValidScheduleTime(hour, minute) {
  return Number.isInteger(hour) && hour >= 0 && hour <= 23 && Number.isInteger(minute) && minute >= 0 && minute <= 59;
}

/**
 * Saved configs from before the noon default still hold the old 06:00 time.
 * Move that one time to 12:00, once; any hour the operator chose is kept.
 */
export function migrateScheduleTime(config) {
  if (!config || config.scheduleTimeMigration >= SCHEDULE_TIME_MIGRATION) return config;
  const legacy = config.scheduledHour === 6 && (config.scheduledMinute ?? 0) === 0;
  return { ...config, ...(legacy ? { scheduledHour: 12 } : {}), scheduleTimeMigration: SCHEDULE_TIME_MIGRATION };
}

function scheduledAt(config, day) {
  if (!isValidScheduleTime(config?.scheduledHour, config?.scheduledMinute)) return null;
  const at = new Date(day);
  at.setHours(config.scheduledHour, config.scheduledMinute, 0, 0);
  return at;
}

function stateFor(config, today) {
  const state = config?.scheduleState;
  return state && state.date === today ? state : null;
}

export function isScheduleDue(config, now = new Date()) {
  if (config?.scheduleEnabled === false) return false;
  const at = scheduledAt(config, now);
  if (!at || now < at) return false;
  const today = localDateKey(now);
  if (config.lastScheduledRunDate === today) return false;
  const state = stateFor(config, today);
  if (!state) return true;
  if ((Number(state.attempts) || 0) >= SCHEDULE_MAX_ATTEMPTS) return false;
  const last = Date.parse(state.lastAttemptAt);
  return !Number.isFinite(last) || now.getTime() >= last + SCHEDULE_RETRY_MS;
}

/** The next time the schedule will start a run, or null when it is off or misconfigured. */
export function nextScheduledTime(config, now = new Date()) {
  if (config?.scheduleEnabled === false) return null;
  const todayAt = scheduledAt(config, now);
  if (!todayAt) return null;
  if (isScheduleDue(config, now)) return new Date(now);
  if (now < todayAt) return todayAt;
  const today = localDateKey(now);
  const state = stateFor(config, today);
  if (config.lastScheduledRunDate !== today && state && (Number(state.attempts) || 0) < SCHEDULE_MAX_ATTEMPTS) {
    return new Date(Date.parse(state.lastAttemptAt) + SCHEDULE_RETRY_MS);
  }
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  return scheduledAt(config, tomorrow);
}

/** Returns a new config recording one scheduled attempt started at `now`. */
export function recordScheduleAttempt(config, now = new Date(), { success = false, error = null } = {}) {
  const today = localDateKey(now);
  const previous = stateFor(config, today);
  const scheduleState = {
    date: today,
    attempts: (Number(previous?.attempts) || 0) + 1,
    lastAttemptAt: now.toISOString(),
    lastResult: success ? 'success' : 'failed',
    lastError: success ? null : String(error || 'Scheduled extraction failed.').slice(0, 500)
  };
  return { ...config, scheduleState, ...(success ? { lastScheduledRunDate: today } : {}) };
}
