/**
 * Transport for worker-API calls.
 *
 * A connection that drops while the response is still arriving ("Connection lost
 * while reading the response", ECONNRESET, "socket connection was closed
 * unexpectedly", "other side closed") is a transient network failure, not a
 * rejected request. Idempotent calls are retried on a fresh connection, and the
 * response body is read inside the retry boundary, so a drop mid-body is retried
 * too instead of escaping to the caller as a raw fetch error. Calls that are not
 * idempotent are attempted once; their callers check the server state first.
 */

const TRANSIENT_CODES = new Set([
  'ECONNRESET', 'EPIPE', 'ECONNABORTED', 'ETIMEDOUT', 'ENETRESET', 'EAI_AGAIN',
  'UND_ERR_SOCKET', 'UND_ERR_CLOSED', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
]);
const TRANSIENT_MESSAGE = /connection lost|socket connection was closed|other side closed|socket hang up|connection reset|connection (?:was )?closed|connection terminated|terminated|fetch failed|timed? ?out|network (?:error|is unreachable)/i;
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

export function isTransientTransportError(error) {
  if (!error || error.name === 'AbortError' || error.transient === false) return false;
  if ([error.code, error.cause?.code, error.cause?.cause?.code].some(code => TRANSIENT_CODES.has(code))) return true;
  return [error.message, error.cause?.message].some(message => TRANSIENT_MESSAGE.test(String(message || '')));
}

export function isRetryableStatus(status) {
  return RETRYABLE_STATUS.has(Number(status));
}

export function retryDelayMs(attempt, { baseMs = 500, maxMs = 8000, random = Math.random } = {}) {
  const exponential = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(exponential * (0.8 + 0.4 * random()));
}

export function describeTransportFailure(error) {
  if (!error) return 'unknown failure';
  const code = error.code || error.cause?.code || error.cause?.cause?.code;
  const detail = error.cause?.message && error.cause.message !== error.message ? ` (${error.cause.message})` : '';
  return `${code ? `${code}: ` : ''}${error.message || 'request failed'}${detail}`.slice(0, 400);
}

let transportObserver = null;
export function setWorkerTransportObserver(observer) {
  transportObserver = typeof observer === 'function' ? observer : null;
}

export function reportTransportEvent(event) {
  try {
    transportObserver?.(event);
  } catch {
    // Diagnostics must never change the request outcome.
  }
}

const pathOf = url => {
  try {
    return new URL(url).pathname;
  } catch {
    return String(url).slice(0, 120);
  }
};

/**
 * An answer from the proxy or from the server's start-up gate: the request never reached a handler, so it is
 * safe to send again even when the call is not idempotent. Traefik answers a plain-text 404 while a deploy
 * replaces the container; the API's own 404s are JSON.
 */
export function neverReachedHandler(status, contentType, text) {
  if (Number(status) === 404) return !/json/i.test(String(contentType || ''));
  return Number(status) === 503 && /"DATABASE_STARTING"/.test(String(text || ''));
}

function responseLike(res, text) {
  return {
    ok: res.ok,
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

/**
 * fetch with a per-attempt timeout. Idempotent requests are retried on transient
 * transport errors and on 408/425/429/5xx answers; the final answer is returned as
 * is, so callers keep handling `res.ok` themselves. Errors carry `attempts`,
 * `method`, `path`, `elapsedMs` and `transient` for diagnostics.
 */
export async function workerRequest(url, options = {}) {
  const {
    timeoutMs = 3000,
    idempotent = false,
    maxAttempts = 4,
    fetchImpl = globalThis.fetch,
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
    random = Math.random,
    observer = null,
    ...init
  } = options;
  const attempts = Math.max(1, Number(maxAttempts) || 1);
  const method = String(init.method || 'GET').toUpperCase();
  const path = pathOf(url);
  const started = Date.now();
  const report = event => {
    try {
      (observer || transportObserver)?.({ event: 'worker.request.retry', method, path, ...event });
    } catch {
      // Diagnostics must never change the request outcome.
    }
  };
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let failure;
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), ...init, redirect: 'error' });
      const text = await res.text();
      const unreached = neverReachedHandler(res.status, res.headers?.get?.('content-type'), text);
      if (!(attempt < attempts && (unreached || (idempotent && isRetryableStatus(res.status))))) return responseLike(res, text);
      failure = Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
    } catch (error) {
      if (!(idempotent && attempt < attempts && isTransientTransportError(error))) {
        Object.assign(error, { attempts: attempt, method, path, elapsedMs: Date.now() - started, transient: isTransientTransportError(error) });
        throw error;
      }
      failure = error;
    }
    report({ attempt, attempts, reason: describeTransportFailure(failure), elapsedMs: Date.now() - started });
    await sleep(retryDelayMs(attempt, { random }));
  }
  throw new Error(`Worker request ${method} ${path} exhausted its attempts.`);
}
