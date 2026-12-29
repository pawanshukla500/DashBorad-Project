// Optional shared Redis connection (REDIS_DATABASE_URL). Redis only holds
// copies that can be rebuilt from PostgreSQL, so every caller must work
// without it: no URL, an invalid URL or an unreachable server all mean "no
// cache", never an error and never a localhost fallback.
import { once } from 'events';
import { createClient } from 'redis';

const CONNECT_TIMEOUT_MS = 5_000;
const COMMAND_TIMEOUT_MS = 400;
const LOG_EVERY_MS = 60_000;

let client = null;
let lastLoggedAt = 0;

/** Never returns or logs the URL itself in `reason`. */
export function redisConfig(env = process.env) {
  const url = String(env.REDIS_DATABASE_URL || '').trim();
  const namespace = String(env.REDIS_NAMESPACE || '').trim()
    || `reconcentral:${env.NODE_ENV || 'development'}`;
  const disabled = reason => ({ enabled: false, reason, namespace });
  if (!url) return disabled('REDIS_DATABASE_URL is not set');
  if (String(env.REDIS_CACHE_ENABLED || '').trim().toLowerCase() === 'false') {
    return disabled('REDIS_CACHE_ENABLED is false');
  }
  let protocol;
  try { ({ protocol } = new URL(url)); } catch { return disabled('REDIS_DATABASE_URL is not a valid URL'); }
  if (protocol !== 'redis:' && protocol !== 'rediss:') {
    return disabled('REDIS_DATABASE_URL must start with redis:// or rediss://');
  }
  // A private CA (self-signed Redis certificate) is pinned, never skipped.
  const ca = String(env.REDIS_TLS_CA || '').trim().replace(/\\n/g, '\n');
  return { enabled: true, url, tls: protocol === 'rediss:', ca, namespace };
}

export function redisClientOptions(config, socket = {}) {
  return { url: config.url, socket: { ...(config.tls && config.ca ? { tls: true, ca: config.ca } : {}), ...socket } };
}

/** An error's code or class, which carries no host or credential. */
export function redisErrorCode(error) {
  const code = error?.code || /^[A-Z]{4,}/.exec(error?.message || '')?.[0];
  return String(code || error?.name || 'Error');
}

function logError(error) {
  if (Date.now() - lastLoggedAt < LOG_EVERY_MS) return;
  lastLoggedAt = Date.now();
  console.warn(`[redis] unavailable (${redisErrorCode(error)}); serving without the shared cache.`);
}

/** The connected client, or null. Starts connecting on first use and never waits. */
export function getRedis() {
  if (!client) {
    const config = redisConfig();
    if (!config.enabled) return null;
    try {
      client = createClient({
        ...redisClientOptions(config, {
          connectTimeout: CONNECT_TIMEOUT_MS,
          reconnectStrategy: retries => Math.min(500 * (retries + 1), 30_000),
        }),
        // Fail at once while disconnected instead of queueing behind a reconnect.
        disableOfflineQueue: true,
      });
    } catch (error) {
      logError(error);
      return null;
    }
    client.on('error', logError);
    client.connect().catch(logError);
  }
  return client.isReady ? client : null;
}

/** Connect and ping once at start-up: the log says whether Redis is in use, and the first request finds it ready. */
export async function verifyRedis() {
  const config = redisConfig();
  if (!config.enabled) return console.log(`[redis] off: ${config.reason}`);
  getRedis();
  if (!client) return undefined;
  try {
    if (!client.isReady) await once(client, 'ready', { signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS) });
    await client.ping();
    console.log(`[redis] connected, TLS ${config.tls ? 'on' : 'off'}; report caches and upload progress are shared.`);
  } catch (error) {
    logError(error);
  }
  return undefined;
}

/** 'off' (not configured), 'connected' or 'unavailable': nothing that names the server. */
export function redisStatus(env = process.env) {
  if (!redisConfig(env).enabled) return 'off';
  return client?.isReady ? 'connected' : 'unavailable';
}

/** True once this process has tried to use Redis. */
export function redisStarted() {
  return client !== null;
}

/** Run one Redis command; `fallback` when Redis is off, slow or failing. */
export async function redisCall(command, fallback = null, timeoutMs = COMMAND_TIMEOUT_MS) {
  const ready = getRedis();
  if (!ready) return fallback;
  let timer;
  try {
    return await Promise.race([
      command(ready),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'REDIS_TIMEOUT' })), timeoutMs);
      }),
    ]);
  } catch (error) {
    logError(error);
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

export function closeRedis() {
  try { client?.destroy(); } catch { /* already closed */ }
  client = null;
}
