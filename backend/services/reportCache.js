// Cache for read-only report endpoints: a process-local copy, plus the same
// entries in Redis (when REDIS_DATABASE_URL is set) for restarts and other
// API processes.
//
// Report responses are pure functions of the query string (no per-user data),
// and each one costs 0.5-6 s of aggregate SQL over the full order history. The
// data only changes when something writes to PostgreSQL, so a cached body stays
// valid until then. Two mechanisms detect that:
//
//  1. invalidateReportCache() — called synchronously after every successful
//     API mutation (routes/index.js) and at the end of background import jobs.
//  2. A data version read from PostgreSQL's own per-table write counters
//     (pg_stat_user_tables). It changes within ~1 s of ANY committed write,
//     including ones this process never sees: background jobs, another API
//     instance or a developer backend pointed at the same database, scripts.
//     A cache hit is only served when the version still matches.
//
// A request carrying a new non-empty `_refresh` token (the UI Refresh button)
// recomputes and replaces the entry once per token.
//
// The IST date is part of the version, because ageing and due figures change at
// midnight without any write.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPool } from '../db/index.js';
import { getRedis, redisCall, redisConfig, redisStarted } from './redisClient.js';

const DEFAULT_TTL_MS = 10 * 60_000;
// At most this many uncached reports compute at once; the rest queue. The
// production API shares 2 vCPUs with six other databases, and a page that
// fires ten full-history aggregates in parallel made every one of them slow
// enough to hit the 45 s statement timeout (a burst of 11 on 2026-12-01).
// Three at a time each finish in ~2 s, so total time to a full page drops.
const DEFAULT_MAX_CONCURRENCY = 3;
// Bodies are up to a few hundred KB; keep the worst case well inside the 1 GB
// container limit.
const MAX_ENTRIES = 150;
const MAX_TRACKED_KEYS = 5_000;
// Several report requests arrive together when a page opens; share one
// version lookup between them.
const VERSION_MEMO_MS = 1_500;
// Writes to these tables never change a report result. `workers` and
// `worker_jobs` are rewritten by every desktop-worker heartbeat (every 2 s);
// counting them made the version change constantly, so no cached report was
// ever served while a worker was online. The Meesho import job tables change
// on every progress update and hold no report data.
export const VERSION_IGNORED_TABLES = [
  'api_keys',
  'audit_events',
  'meesho_import_files',
  'meesho_import_jobs',
  'meesho_import_rejects',
  'omsguru_listings',
  'omsguru_skus',
  'omsguru_sync_runs',
  'rate_card_notification_log',
  // Derived from tables that are counted (services/reportStore.js).
  'report_order_facts',
  'report_settlement_days',
  'report_settlement_month_items',
  'report_store_dirty',
  'report_store_state',
  'schema_version',
  'upload_skipped_rows',
  'worker_jobs',
  'workers',
];

const entries = new Map();
const inFlight = new Map();
const keyGenerations = new Map();
// Browsers keep sending the last Refresh token with every later request (see
// frontend/src/api/client.js). Recompute once per token per report; repeats of
// the same token are served normally instead of bypassing the cache forever.
const honouredRefreshTokens = new Map();
let generation = 0;
let versionMemo = null;
let versionRequest = null;
// The last local `generation` that was also pushed to Redis.
let sharedSyncedGeneration = 0;
let codeHash = null;
// Larger bodies stay process-local.
const MAX_SHARED_CHARS = 1_000_000;
const IST_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' });

function ttlMs() {
  const parsed = Number.parseInt(process.env.REPORT_CACHE_TTL_MS, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_TTL_MS;
}

/** False when REPORT_CACHE_TTL_MS=0: nothing is stored. */
export function reportCacheEnabled() {
  return ttlMs() > 0;
}

function maxConcurrency() {
  const parsed = Number.parseInt(process.env.REPORT_MAX_CONCURRENCY, 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : DEFAULT_MAX_CONCURRENCY;
}

// ── Concurrency gate for cache misses ─────────────────────────────────────────
let activeComputations = 0;
const waitingComputations = [];

function acquireComputeSlot() {
  if (activeComputations < maxConcurrency()) {
    activeComputations += 1;
    return Promise.resolve();
  }
  return new Promise(resolve => waitingComputations.push(resolve));
}

function releaseComputeSlot() {
  const nextWaiter = waitingComputations.shift();
  // Hand the slot straight to the next waiter; the active count is unchanged.
  if (nextWaiter) nextWaiter();
  else activeComputations = Math.max(0, activeComputations - 1);
}

/** Run heavy background work under the same limit as uncached reports. */
export async function withComputeSlot(work) {
  await acquireComputeSlot();
  try {
    return await work();
  } finally {
    releaseComputeSlot();
  }
}

/** Current gate occupancy (for tests and diagnostics). */
export function reportGateStats() {
  return { active: activeComputations, waiting: waitingComputations.length, limit: maxConcurrency() };
}

export function reportCacheKey(req) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(req.query || {}).sort(([left], [right]) => left.localeCompare(right))) {
    if (key !== '_refresh' && value !== undefined && value !== '') {
      params.set(key, String(value));
    }
  }
  return `${req.baseUrl || ''}${req.path}?${params.toString()}`;
}

/** Bumped on every successful mutation; lets service-level memos expire with the cache. */
export function reportCacheGeneration() {
  return generation;
}

/** Drop every cached report and prevent in-flight reads from repopulating it. */
export function invalidateReportCache() {
  generation += 1;
  entries.clear();
  inFlight.clear();
  keyGenerations.clear();
  versionMemo = null;
  // Scripts that never served a report must not open a connection here.
  if (redisStarted()) void syncSharedGeneration();
}

// ── Shared copy in Redis ─────────────────────────────────────────────────────
// An entry is served only while its data version and the shared generation both
// still match, so losing, delaying or flushing Redis only costs a recompute.
// shortcut: no cross-process single-flight lock; add one if several API
// instances ever stampede the same report.

// A release that computes reports differently must not serve the old bodies.
export function codeFingerprint() {
  if (!codeHash) {
    const hash = createHash('sha256');
    // Dependencies and the server entry can change a report as much as the code under these folders.
    for (const file of ['../package-lock.json', '../server.js']) {
      hash.update(fs.readFileSync(new URL(file, import.meta.url)));
    }
    for (const folder of ['../routes', '../services', '../utils', '../db']) {
      const root = fileURLToPath(new URL(folder, import.meta.url));
      for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })
        .filter(e => e.isFile())
        .map(e => path.join(e.parentPath, e.name))
        .sort()) {
        hash.update(path.relative(root, entry)).update(fs.readFileSync(entry));
      }
    }
    codeHash = hash.digest('hex').slice(0, 12);
  }
  return codeHash;
}

const generationKey = () => `${redisConfig().namespace}:report:generation`;
const entryKey = key => `${redisConfig().namespace}:report:${codeFingerprint()}:${createHash('sha256').update(key).digest('hex')}`;

/** Publish local invalidations; false while Redis has not confirmed them. */
async function syncSharedGeneration() {
  const target = generation;
  if (sharedSyncedGeneration === target) return true;
  const done = await redisCall(redis => redis.incr(generationKey()), null);
  if (done === null) return false;
  sharedSyncedGeneration = Math.max(sharedSyncedGeneration, target);
  return true;
}

/** `{ generation, entry }`, or null when Redis cannot vouch for anything. */
async function readShared(key) {
  if (!getRedis() || !(await syncSharedGeneration())) return null;
  const values = await redisCall(redis => redis.mGet([generationKey(), entryKey(key)]), null);
  if (!values) return null;
  let entry = null;
  try { entry = values[1] ? JSON.parse(values[1]) : null; } catch { /* unreadable entry: recompute */ }
  return { generation: values[0] || '0', entry };
}

function writeShared(key, sharedGeneration, entry, ttl) {
  const value = JSON.stringify({ ...entry, generation: sharedGeneration });
  if (value.length > MAX_SHARED_CHARS) return;
  void redisCall(redis => redis.pSetEx(entryKey(key), ttl, value), null);
}

/**
 * Current write-counter version of the business tables, or null when it cannot
 * be read (for example while the database is reconnecting).
 */
export async function currentDataVersion() {
  if (versionMemo && Date.now() - versionMemo.at < VERSION_MEMO_MS) return versionMemo.value;
  if (versionRequest) return versionRequest;
  const startedGeneration = generation;
  versionRequest = getPool().query(`
      SELECT COALESCE(SUM(n_tup_ins + n_tup_upd + n_tup_del), 0)::text AS version
      FROM pg_stat_user_tables
      WHERE schemaname = current_schema()
        AND relname <> ALL($1::text[])
    `, [VERSION_IGNORED_TABLES])
    .then(({ rows }) => {
      const value = rows[0]?.version ?? null;
      // An invalidation during the lookup means the answer may predate a
      // write this process just made; don't memoize it.
      if (generation === startedGeneration) versionMemo = { value, at: Date.now() };
      return value;
    })
    .catch(() => null)
    .finally(() => { versionRequest = null; });
  return versionRequest;
}

function remember(key, entry) {
  entries.delete(key);
  entries.set(key, entry);
  while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value);
}

/**
 * Express middleware. `shouldCache(req)` decides which GET requests are
 * cacheable; everything else passes straight through.
 */
export function reportCacheMiddleware(shouldCache) {
  return async function reportCache(req, res, next) {
    if (req.method !== 'GET' || !shouldCache(req)) return next();

    const key = reportCacheKey(req);
    const refreshToken = req.query?._refresh ? String(req.query._refresh) : '';
    const forceRefresh = Boolean(refreshToken) && honouredRefreshTokens.get(key) !== refreshToken;
    if (forceRefresh) {
      honouredRefreshTokens.delete(key);
      honouredRefreshTokens.set(key, refreshToken);
      if (honouredRefreshTokens.size > MAX_TRACKED_KEYS) {
        honouredRefreshTokens.delete(honouredRefreshTokens.keys().next().value);
      }
    }
    const startedGeneration = generation;
    // Losing this map only makes an in-flight read skip storing its result.
    if (keyGenerations.size > MAX_TRACKED_KEYS) keyGenerations.clear();
    const keyGeneration = (keyGenerations.get(key) || 0) + (forceRefresh ? 1 : 0);
    keyGenerations.set(key, keyGeneration);

    let version;
    try {
      version = await currentDataVersion();
    } catch {
      version = null;
    }
    if (version !== null) version = `${version}@${IST_DAY.format(new Date())}`;

    const cached = !forceRefresh && entries.get(key);
    if (cached && cached.expiresAt > Date.now()
      && (version === null || cached.version === null || cached.version === version)) {
      res.set('X-Report-Cache', 'HIT');
      return res.json(cached.body);
    }
    if (cached) entries.delete(key);

    // Read before computing: its generation is what a new shared entry is
    // stamped with, so a write during the computation retires that entry.
    const shared = version === null ? null : await readShared(key);
    const hit = !forceRefresh && shared?.entry;
    if (hit && hit.version === version && hit.generation === shared.generation
      && hit.expiresAt > Date.now() && generation === startedGeneration) {
      remember(key, { body: hit.body, version, expiresAt: hit.expiresAt });
      res.set('X-Report-Cache', 'SHARED_HIT');
      return res.json(hit.body);
    }

    // Identical concurrent requests share one computation.
    const inFlightKey = `${key}${keyGeneration}`;
    const existing = !forceRefresh && inFlight.get(inFlightKey);
    if (existing) {
      try {
        const result = await existing;
        res.set('X-Report-Cache', 'COALESCED');
        return res.status(result.statusCode).json(result.body);
      } catch {
        // The source request disconnected before producing JSON; compute
        // normally rather than waiting on a dead promise.
        return next();
      }
    }

    let settle;
    let reject;
    let completed = false;
    const pending = new Promise((resolve, rejectPromise) => {
      settle = resolve;
      reject = rejectPromise;
    });
    // Avoid an unhandled rejection when the originating client disconnects
    // and nobody else was waiting for the shared result.
    pending.catch(() => {});
    inFlight.set(inFlightKey, pending);

    const sendJson = res.json.bind(res);
    res.json = (body) => {
      completed = true;
      if (inFlight.get(inFlightKey) === pending) inFlight.delete(inFlightKey);
      const statusCode = res.statusCode;
      const stillCurrent = generation === startedGeneration && keyGenerations.get(key) === keyGeneration;
      if (statusCode >= 200 && statusCode < 300 && stillCurrent) {
        // services/reportWarmer.js keeps its answers longer; the version check still retires them on any write.
        const ttl = ttlMs() && (res.locals?.reportCacheTtlMs || ttlMs());
        // A route marks a partial result (res.locals.reportCacheSkip) so it is
        // not stored and served again until the TTL expires. A result computed
        // while the data version was unreadable (database down or still
        // reconnecting, e.g. an empty "not configured" answer) is never stored:
        // it could not be revalidated and would mask the real data for the
        // whole TTL once the database is back. Entries stored earlier are
        // still served during such an outage.
        if (ttl > 0 && version !== null && !res.locals?.reportCacheSkip) {
          const entry = { body, version, expiresAt: Date.now() + ttl };
          remember(key, entry);
          if (shared) writeShared(key, shared.generation, entry, ttl);
        }
        res.set('X-Report-Cache', forceRefresh ? 'REFRESHED' : 'MISS');
      }
      settle({ statusCode, body });
      return sendJson(body);
    };
    let clientGone = false;
    res.on('close', () => {
      if (!completed) clientGone = true;
      if (!completed && inFlight.get(inFlightKey) === pending) {
        inFlight.delete(inFlightKey);
        reject(new Error('Source request closed before producing a response'));
      }
    });

    await acquireComputeSlot();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      releaseComputeSlot();
    };
    // A client that gave up while queued must not cost a full aggregate.
    if (clientGone || res.writableEnded || res.destroyed) {
      release();
      return undefined;
    }
    res.once('finish', release);
    res.once('close', release);
    res.set('X-Report-Queue', String(waitingComputations.length));
    return next();
  };
}

// Exposed for tests.
export function reportCacheSize() {
  return entries.size;
}
