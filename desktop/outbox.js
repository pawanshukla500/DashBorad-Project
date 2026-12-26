// Durable delivery queue: what was scraped is written to disk before anything is sent, and stays there
// until the server accepts it. One file per delivery, so a crash or a half-written file never takes the
// others with it.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const RETRY_FIRST_MS = 60 * 1000;
export const RETRY_MAX_MS = 30 * 60 * 1000;

const folder = dir => path.join(dir, 'outbox');
const fileOf = (dir, id) => path.join(folder(dir), `${id}.json`);

function write(dir, entry) {
  fs.mkdirSync(folder(dir), { recursive: true, mode: 0o700 });
  const temp = `${fileOf(dir, entry.id)}.tmp`;
  const fd = fs.openSync(temp, 'w', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(entry)); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  fs.renameSync(temp, fileOf(dir, entry.id));
  flushFolder(folder(dir));
  return entry;
}

// The rename has to survive a power cut too. Best effort: the entry is already queued, and Windows cannot flush a folder.
function flushFolder(target) {
  if (process.platform === 'win32') return;
  try {
    const fd = fs.openSync(target, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch { /* a filesystem that cannot flush a folder */ }
}

let sequence = 0; // keeps entries queued within one millisecond in order

export function enqueueDelivery(dir, { kind, payload }, now = new Date()) {
  return write(dir, {
    id: `${now.getTime()}-${String(sequence++).padStart(9, '0')}-${randomUUID()}`, kind, payload,
    createdAt: now.toISOString(), attempts: 0, nextAttemptAt: null, lastError: null
  });
}

// A file that cannot be read is left on disk for inspection, never deleted, and counted so it is reported.
function readDeliveries(dir) {
  let names = [];
  try { names = fs.readdirSync(folder(dir)).filter(name => name.endsWith('.json')).sort(); } catch { /* nothing queued yet */ }
  const entries = names.flatMap(name => {
    try {
      const entry = JSON.parse(fs.readFileSync(path.join(folder(dir), name), 'utf8'));
      return entry?.id && entry.kind && entry.payload ? [entry] : [];
    } catch { return []; }
  });
  return { entries, unreadable: names.length - entries.length };
}

/** Oldest first. */
export const listDeliveries = dir => readDeliveries(dir).entries;

export const dueDeliveries = (dir, now = Date.now()) =>
  listDeliveries(dir).filter(entry => !entry.nextAttemptAt || Date.parse(entry.nextAttemptAt) <= now);

/** Delivery is retried for as long as it takes: only the wait between attempts is capped. */
export function recordDeliveryFailure(dir, entry, error, now = Date.now()) {
  const attempts = (Number(entry.attempts) || 0) + 1;
  const delay = Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** Math.min(attempts - 1, 10));
  return write(dir, { ...entry, attempts, lastError: String(error || 'Delivery failed.').slice(0, 500),
    nextAttemptAt: new Date(now + delay).toISOString() });
}

export function removeDelivery(dir, id) {
  fs.rmSync(fileOf(dir, id), { force: true });
}

export function outboxSummary(dir) {
  const { entries, unreadable } = readDeliveries(dir);
  return {
    pending: entries.length + unreadable,
    oldestAt: entries[0]?.createdAt || null,
    lastError: unreadable
      ? `${unreadable} queued result file(s) cannot be read and will not be sent. They are kept in the outbox folder.`
      : entries.map(entry => entry.lastError).filter(Boolean).pop() || null
  };
}
