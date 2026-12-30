import crypto from 'node:crypto';
import { getPool } from '../db/index.js';
import { publicApiError } from '../utils/apiError.js';
import { API_KEY_REQUESTS_PER_MINUTE, apiKeyCanCall } from './apiCatalog.js';
import { featureUnavailable } from './featureReadiness.js';

export const API_KEY_ROLES = ['viewer', 'analyst', 'operator'];
const FAILED_ATTEMPTS_PER_MINUTE = 20;
const KEY_PATTERN = /^rck_[A-Za-z0-9_-]{43}$/;
const PUBLIC_COLUMNS = `id, name, key_prefix, role, created_by, created_at, expires_at, last_used_at,
  request_count::int AS request_count, revoked_at, revoked_by`;

const sha256 = key => crypto.createHash('sha256').update(key).digest('hex');
const badRequest = message => Object.assign(new Error(message), { status: 400 });

/** Every key starts with this, so authMiddleware can tell one from a Firebase ID token. */
export const isApiKey = token => token.startsWith('rck_');

// shortcut: counted in this process and reset on restart; move the counters to Redis when the API runs as more than one instance.
let windowEndsAt = 0;
const counts = new Map();
function countFor(key, add = 1) {
  if (Date.now() >= windowEndsAt) {
    counts.clear();
    windowEndsAt = Date.now() + 60_000;
  }
  const count = (counts.get(key) || 0) + add;
  if (add) counts.set(key, count);
  return count;
}
export function resetApiKeyLimits() {
  windowEndsAt = 0;
}

export function apiKeyInput(body) {
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 80 || /\p{Cc}/u.test(name)) throw badRequest('Give the key a name of 1 to 80 characters.');
  if (!API_KEY_ROLES.includes(body.role)) throw badRequest(`Role must be one of: ${API_KEY_ROLES.join(', ')}.`);
  const expiresInDays = body.expiresInDays === undefined ? 90 : body.expiresInDays;
  if (expiresInDays !== null && !(Number.isInteger(expiresInDays) && expiresInDays >= 1 && expiresInDays <= 365)) {
    throw badRequest('expiresInDays must be a whole number from 1 to 365, or null for a key that does not expire.');
  }
  return { name, role: body.role, expiresInDays };
}

export async function listApiKeys(pool) {
  const { rows } = await pool.query(`SELECT ${PUBLIC_COLUMNS} FROM api_keys ORDER BY revoked_at IS NOT NULL, created_at DESC, id DESC`);
  return rows;
}

/** The returned `key` is the only copy there will ever be. */
export async function createApiKey(pool, body, createdBy) {
  const { name, role, expiresInDays } = apiKeyInput(body);
  const key = `rck_${crypto.randomBytes(32).toString('base64url')}`;
  const { rows } = await pool.query(
    `INSERT INTO api_keys (name, key_prefix, key_hash, role, created_by, expires_at)
     VALUES ($1, $2, $3, $4, $5, NOW() + $6::int * INTERVAL '1 day') RETURNING ${PUBLIC_COLUMNS}`,
    [name, key.slice(0, 10), sha256(key), role, createdBy, expiresInDays],
  );
  return { ...rows[0], key };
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

function tooMany(res, error) {
  res.setHeader('Retry-After', String(Math.max(1, Math.ceil((windowEndsAt - Date.now()) / 1000))));
  return res.status(429).json({ error, code: 'RATE_LIMITED' });
}

/** authMiddleware's branch for a request that carries an API key instead of a Firebase ID token. */
export async function authenticateApiKey(req, res, next, key) {
  const invalid = () => {
    countFor(`failed:${req.ip}`);
    return res.status(401).json({ error: 'This API key is not valid. It may have expired or been revoked.', code: 'INVALID_API_KEY' });
  };
  // Both limits come before the lookup, so a flood of requests never reaches PostgreSQL.
  if (countFor(`failed:${req.ip}`, 0) >= FAILED_ATTEMPTS_PER_MINUTE) return tooMany(res, 'Too many requests with an invalid API key. Try again in a minute.');
  if (!KEY_PATTERN.test(key)) return invalid();
  const hash = sha256(key);
  if (countFor(hash) > API_KEY_REQUESTS_PER_MINUTE) return tooMany(res, `This API key is limited to ${API_KEY_REQUESTS_PER_MINUTE} requests a minute.`);
  const unavailable = featureUnavailable('api-keys');
  if (unavailable) return res.status(503).json({ error: unavailable, code: 'API_KEYS_UNAVAILABLE' });

  let record;
  try {
    ({ rows: [record] } = await getPool().query(
      `UPDATE api_keys SET last_used_at = NOW(), request_count = request_count + 1
       WHERE key_hash = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())
       RETURNING id, name, role`,
      [hash],
    ));
  } catch (error) {
    console.error('[api keys] lookup failed:', error.message);
    const response = publicApiError(error);
    return res.status(response.status).json(response.body);
  }
  if (!record) return invalid();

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
