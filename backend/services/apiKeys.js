import crypto from 'node:crypto';
import { getPool } from '../db/index.js';
import { publicApiError } from '../utils/apiError.js';
import { API_KEY_MAX_REQUESTS_PER_MINUTE, API_KEY_REQUESTS_PER_MINUTE, apiKeyCanCall } from './apiCatalog.js';
import { featureUnavailable } from './featureReadiness.js';

export const API_KEY_ROLES = ['viewer', 'analyst', 'operator'];
const FAILED_ATTEMPTS_PER_MINUTE = 20;
const KEY_PATTERN = /^rck_[A-Za-z0-9_-]{43}$/;
const PUBLIC_COLUMNS = `id, name, key_prefix, role, requests_per_minute, created_by, created_at, expires_at, last_used_at,
  request_count::int AS request_count, revoked_at, revoked_by`;

const sha256 = key => crypto.createHash('sha256').update(key).digest('hex');
const badRequest = message => Object.assign(new Error(message), { status: 400 });

/** Every key starts with this, so authMiddleware can tell one from a Firebase ID token. */
export const isApiKey = token => token.startsWith('rck_');

// shortcut: counted in this process and reset on restart; move the counters to Redis when the API runs as more than one instance.
let windowEndsAt = 0;
const counts = new Map();
const limits = new Map(); // Each key's own limit, by hash. Forgotten with the counts, so a changed limit applies within a minute.
function countFor(key, add = 1) {
  if (Date.now() >= windowEndsAt) {
    counts.clear();
    limits.clear();
    windowEndsAt = Date.now() + 60_000;
  }
  const count = (counts.get(key) || 0) + add;
  if (add) counts.set(key, count);
  return count;
}
export function resetApiKeyLimits() {
  windowEndsAt = 0;
}

// At most this many API key requests run at once, all keys together; the others wait in line. The pool has 20 connections and
// the server 2 CPUs: without this, one key at full speed held every connection and people in the app waited 12 seconds.
export const API_KEY_REQUESTS_AT_ONCE = 4;
let running = 0;
const waiting = [];
/** Resolves true when it is this request's turn, or false when the caller left first. The turn ends when the answer is sent. */
function turn(res) {
  return new Promise(resolve => {
    if (res.destroyed) return resolve(false);
    const start = () => { running += 1; resolve(true); };
    res.once('close', () => {
      const place = waiting.indexOf(start);
      if (place >= 0) {
        waiting.splice(place, 1);
        return resolve(false);
      }
      running -= 1;
      return waiting.shift()?.();
    });
    return running < API_KEY_REQUESTS_AT_ONCE ? start() : waiting.push(start);
  });
}

export function requestsPerMinuteInput(value) {
  if (Number.isInteger(value) && value >= 1 && value <= API_KEY_MAX_REQUESTS_PER_MINUTE) return value;
  throw badRequest(`requestsPerMinute must be a whole number from 1 to ${API_KEY_MAX_REQUESTS_PER_MINUTE}.`);
}

export function apiKeyInput(body) {
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 80 || /\p{Cc}/u.test(name)) throw badRequest('Give the key a name of 1 to 80 characters.');
  if (!API_KEY_ROLES.includes(body.role)) throw badRequest(`Role must be one of: ${API_KEY_ROLES.join(', ')}.`);
  const expiresInDays = body.expiresInDays === undefined ? 90 : body.expiresInDays;
  if (expiresInDays !== null && !(Number.isInteger(expiresInDays) && expiresInDays >= 1 && expiresInDays <= 365)) {
    throw badRequest('expiresInDays must be a whole number from 1 to 365, or null for a key that does not expire.');
  }
  const requestsPerMinute = requestsPerMinuteInput(body.requestsPerMinute === undefined ? API_KEY_REQUESTS_PER_MINUTE : body.requestsPerMinute);
  return { name, role: body.role, expiresInDays, requestsPerMinute };
}

export async function listApiKeys(pool) {
  const { rows } = await pool.query(`SELECT ${PUBLIC_COLUMNS} FROM api_keys ORDER BY revoked_at IS NOT NULL, created_at DESC, id DESC`);
  return rows;
}

/** The returned `key` is the only copy there will ever be. */
export async function createApiKey(pool, body, createdBy) {
  const { name, role, expiresInDays, requestsPerMinute } = apiKeyInput(body);
  const key = `rck_${crypto.randomBytes(32).toString('base64url')}`;
  const { rows } = await pool.query(
    `INSERT INTO api_keys (name, key_prefix, key_hash, role, created_by, expires_at, requests_per_minute)
     VALUES ($1, $2, $3, $4, $5, NOW() + $6::int * INTERVAL '1 day', $7) RETURNING ${PUBLIC_COLUMNS}`,
    [name, key.slice(0, 10), sha256(key), role, createdBy, expiresInDays, requestsPerMinute],
  );
  return { ...rows[0], key };
}

/** Null when there is no such key. */
export async function setApiKeyLimit(pool, id, requestsPerMinute) {
  const { rows } = await pool.query(`UPDATE api_keys SET requests_per_minute = $2 WHERE id = $1 RETURNING ${PUBLIC_COLUMNS}`, [id, requestsPerMinuteInput(requestsPerMinute)]);
  return rows[0] || null;
}

/** Null when there is no such key. Revoking twice keeps the first revocation. */
export async function revokeApiKey(pool, id, revokedBy) {
  const { rows } = await pool.query(
    `UPDATE api_keys SET revoked_at = COALESCE(revoked_at, NOW()), revoked_by = COALESCE(revoked_by, $2)
     WHERE id = $1 RETURNING ${PUBLIC_COLUMNS}`,
    [id, revokedBy],
  );
  return rows[0] || null;
}

const secondsLeft = () => String(Math.max(1, Math.ceil((windowEndsAt - Date.now()) / 1000)));

function tooMany(res, error) {
  res.setHeader('Retry-After', secondsLeft());
  return res.status(429).json({ error, code: 'RATE_LIMITED' });
}

/** Tells the caller where it stands, so a program can slow down before it is refused. True when this request was refused. */
function overLimit(res, count, limit) {
  res.setHeader('RateLimit-Limit', String(limit));
  res.setHeader('RateLimit-Remaining', String(Math.max(0, limit - count)));
  res.setHeader('RateLimit-Reset', secondsLeft());
  if (count <= limit) return false;
  tooMany(res, `This API key is limited to ${limit} requests a minute.`);
  return true;
}

/** authMiddleware's branch for a request that carries an API key instead of a Firebase ID token. */
export async function authenticateApiKey(req, res, next, key) {
  const invalid = () => {
    countFor(`failed:${req.ip}`);
    return res.status(401).json({ error: 'This API key is not valid. It may have expired or been revoked.', code: 'INVALID_API_KEY' });
  };
  // Both limits come before the lookup, so a flood of requests never reaches PostgreSQL. A key's own limit is known from its
  // first lookup of the minute; until then the highest one applies.
  if (countFor(`failed:${req.ip}`, 0) >= FAILED_ATTEMPTS_PER_MINUTE) return tooMany(res, 'Too many requests with an invalid API key. Try again in a minute.');
  if (!KEY_PATTERN.test(key)) return invalid();
  const hash = sha256(key);
  const count = countFor(hash);
  const knownLimit = limits.get(hash) ?? API_KEY_MAX_REQUESTS_PER_MINUTE;
  if (count > knownLimit && overLimit(res, count, knownLimit)) return undefined;
  const unavailable = featureUnavailable('api-keys');
  if (unavailable) return res.status(503).json({ error: unavailable, code: 'API_KEYS_UNAVAILABLE' });

  if (!(await turn(res))) return undefined;

  let record;
  try {
    ({ rows: [record] } = await getPool().query(
      `UPDATE api_keys SET last_used_at = NOW(), request_count = request_count + 1
       WHERE key_hash = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())
       RETURNING id, name, role, requests_per_minute`,
      [hash],
    ));
  } catch (error) {
    console.error('[api keys] lookup failed:', error.message);
    const response = publicApiError(error);
    return res.status(response.status).json(response.body);
  }
  if (!record) return invalid();
  limits.set(hash, record.requests_per_minute);
  if (overLimit(res, count, record.requests_per_minute)) return undefined;

  const id = `api-key:${record.id}`;
  req.user = {
    id,
    firebase_uid: id,
    email: `API key: ${record.name} (#${record.id})`,
    username: `API key: ${record.name}`,
    role: record.role,
    authentication_provider: 'api_key',
  };
  if (!apiKeyCanCall(req.method, req.baseUrl + req.path)) {
    return res.status(403).json({ error: 'This endpoint cannot be called with an API key. See /docs for the ones that can.', code: 'API_KEY_NOT_ALLOWED' });
  }
  return next();
}
