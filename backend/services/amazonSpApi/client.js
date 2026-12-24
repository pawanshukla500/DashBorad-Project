import { gunzipSync } from 'node:zlib';

/**
 * Amazon SP-API client (LWA only: AWS SigV4/IAM has not been required since
 * 2 Oct 2023). Credentials come from `getCredentials()` (see ./secrets.js);
 * this file never reads process.env and never logs headers, bodies or tokens.
 */
export const LWA_TOKEN_URL = 'https://api.amazon.com/auth/o2/token';
export const INDIA_MARKETPLACE_ID = 'A21TJRUUN4KGV';
// Amazon.in is served by the Europe endpoint.
export const DEFAULT_ENDPOINT = 'https://sellingpartnerapi-eu.amazon.com';

// Documented usage plans, [requests/second, burst], from github.com/amzn/selling-partner-api-models.
// Each operation has its own token bucket that refills at, and holds, only USAGE_SHARE of its plan,
// so the sync never uses more than that share of Amazon's quota. A 429 is still retried below.
const USAGE_SHARE = 0.5;
const USAGE_PLANS = Object.freeze({
  searchOrders: [0.0056, 20],
  createReport: [0.0167, 15],
  getReportDocument: [0.0167, 15],
  getReports: [0.0222, 10],
  getReport: [2, 15],
  listFinancialEventGroups: [0.5, 30],
  listFinancialEventsByGroupId: [0.5, 30],
  listTransactions: [0.5, 10],
});
const UNLISTED_PLAN = Object.freeze([0.5, 2]); // an operation with no plan above goes slowly, one call at a time
const MAX_ATTEMPTS = 8;
const MAX_BACKOFF_MS = 240_000; // searchOrders refills one call per ~3 minutes
const MAX_REPORT_BYTES = 200 * 1024 * 1024; // keeps a runaway document inside the 1 GB container
const SECRET_KEYS = /(token|secret|authorization|x-amz-access-token)/i;

export class SpApiError extends Error {
  constructor(message, { status = null, code = null, retriable = false } = {}) {
    super(message);
    this.name = 'SpApiError';
    this.status = status;
    this.code = code;
    this.retriable = retriable;
  }
}

/** Short, secret-free description of an upstream error body. */
function describeBody(body) {
  const first = Array.isArray(body?.errors) ? body.errors[0] : body;
  const code = String(first?.code ?? first?.error ?? '').slice(0, 80);
  const message = String(first?.message ?? first?.error_description ?? '').slice(0, 200);
  return { code: code || null, text: [code, message].filter(Boolean).join(': ') };
}

export function redactForLog(value) {
  if (Array.isArray(value)) return value.map(redactForLog);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SECRET_KEYS.test(k) ? '[redacted]' : redactForLog(v)]));
  }
  return value;
}

export function createSpApiClient({
  getCredentials,
  endpoint = DEFAULT_ENDPOINT,
  marketplaceId = INDIA_MARKETPLACE_ID,
  fetchImpl = globalThis.fetch,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = () => Date.now(),
  maxReportBytes = MAX_REPORT_BYTES,
  // A pause after EVERY request, whatever the operation (AMAZON_SPAPI_PAUSE_MS, 0 only in tests).
  pauseMs = Number.isFinite(Number(process.env.AMAZON_SPAPI_PAUSE_MS)) && process.env.AMAZON_SPAPI_PAUSE_MS !== undefined ? Number(process.env.AMAZON_SPAPI_PAUSE_MS) : 1_000,
} = {}) {
  if (typeof getCredentials !== 'function') throw new Error('getCredentials is required');
  const host = String(endpoint).replace(/\/+$/, '');
  if (!/^https:\/\/sellingpartnerapi-[a-z]+\.amazon\.com$/.test(host)) {
    throw new Error('SP-API endpoint must be an https://sellingpartnerapi-*.amazon.com host');
  }

  let token = null; // { value, expiresAt }
  let tokenRefresh = null; // one in-flight LWA refresh; concurrent callers share it
  const buckets = new Map(); // op -> { tokens, at }

  async function accessToken() {
    if (token && token.expiresAt - 60_000 > now()) return token.value;
    if (tokenRefresh) return tokenRefresh;
    tokenRefresh = refreshAccessToken().finally(() => { tokenRefresh = null; });
    return tokenRefresh;
  }

  async function refreshAccessToken() {
    if (token && token.expiresAt - 60_000 > now()) return token.value;
    const { clientId, clientSecret, refreshToken } = await getCredentials();
    const res = await fetchImpl(LWA_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: clientId,
        client_secret: clientSecret,
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.access_token) {
      const { code, text } = describeBody(body);
      // invalid_client / invalid_grant: a rotated client secret or revoked refresh token. Not retriable.
      throw new SpApiError(`LWA token request failed (${res.status})${text ? ` ${text}` : ''}`, { status: res.status, code, retriable: res.status >= 500 });
    }
    token = { value: body.access_token, expiresAt: now() + (Number(body.expires_in) || 3600) * 1000 };
    return token.value;
  }

  let lastAnyCall = -Infinity;
  const learnedRate = new Map(); // from Amazon's x-amzn-RateLimit-Limit header: never plan above what it says

  async function throttle(op) {
    const [documented, burst] = USAGE_PLANS[op] || UNLISTED_PLAN;
    const rate = Math.min(documented, learnedRate.get(op) ?? Infinity) * USAGE_SHARE;
    const capacity = Math.max(1, Math.floor(burst * USAGE_SHARE));
    const bucket = buckets.get(op) || { tokens: capacity, at: now() };
    buckets.set(op, bucket);
    const tokens = Math.min(capacity, bucket.tokens + ((now() - bucket.at) / 1000) * rate);
    const wait = Math.max(Math.ceil(((1 - tokens) / rate) * 1000), lastAnyCall + pauseMs - now());
    // Take the token before sleeping (it may go negative), so concurrent callers queue one behind another.
    bucket.tokens = tokens - 1;
    bucket.at = now();
    if (wait > 0) await sleep(wait);
  }

  /** Called after every response (success or not): starts the global pause and learns the operation's real rate. */
  function noteResponse(op, res) {
    lastAnyCall = now();
    const limit = Number(res?.headers?.get?.('x-amzn-ratelimit-limit'));
    if (Number.isFinite(limit) && limit > 0) learnedRate.set(op, limit);
    if (res?.status === 429) buckets.set(op, { tokens: Math.min(0, buckets.get(op)?.tokens ?? 0), at: now() }); // Amazon's bucket is empty, so is ours
  }

  /** One SP-API call with throttling and retry/backoff on 429, 5xx and network errors. */
  async function request(op, method, path, { query, body, raw = false } = {}) {
    const url = new URL(host + path);
    for (const [k, v] of Object.entries(query || {})) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, Array.isArray(v) ? v.join(',') : String(v));
    }
    let lastError;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      await throttle(op);
      try {
        const res = await fetchImpl(url, {
          method,
          headers: {
            'x-amz-access-token': await accessToken(),
            'content-type': 'application/json',
            'user-agent': 'ReconCentral-SpApiSync/1.0 (Language=JavaScript)',
          },
          body: body ? JSON.stringify(body) : undefined,
        });
        noteResponse(op, res);
        if (res.ok) return raw ? res : await res.json();
        const parsed = await res.json().catch(() => ({}));
        const { code, text } = describeBody(parsed);
        const retriable = res.status === 429 || res.status >= 500;
        if (res.status === 401 || res.status === 403) token = null; // refresh once on a stale token
        lastError = new SpApiError(`${op} failed (${res.status})${text ? ` ${text}` : ''}`, { status: res.status, code, retriable: retriable || res.status === 401 });
        if (!lastError.retriable) throw lastError;
        const retryAfter = Number(res.headers?.get?.('retry-after'));
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : Math.min(2 ** attempt * 1000, MAX_BACKOFF_MS));
      } catch (error) {
        if (error instanceof SpApiError && !error.retriable) throw error;
        lastAnyCall = now();
        lastError = error instanceof SpApiError ? error : new SpApiError(`${op} network error: ${error.message}`, { retriable: true });
        if (attempt < MAX_ATTEMPTS) await sleep(Math.min(2 ** attempt * 1000, MAX_BACKOFF_MS));
      }
    }
    throw lastError;
  }

  // ---- Reports API v2021-06-30 ----
  const REPORTS = '/reports/2021-06-30';
  const reports = {
    create: ({ reportType, dataStartTime, dataEndTime, reportOptions }) => request('createReport', 'POST', `${REPORTS}/reports`, {
      body: { reportType, marketplaceIds: [marketplaceId], dataStartTime, dataEndTime, reportOptions },
    }),
    get: reportId => request('getReport', 'GET', `${REPORTS}/reports/${encodeURIComponent(reportId)}`),
    list: params => request('getReports', 'GET', `${REPORTS}/reports`, { query: params }),
    document: documentId => request('getReportDocument', 'GET', `${REPORTS}/documents/${encodeURIComponent(documentId)}`),
  };

  /** Poll a report until DONE. CANCELLED means "no data", which is a valid empty result. */
  async function waitForReport(reportId, { pollMs = 15_000, timeoutMs = 30 * 60_000 } = {}) {
    const deadline = now() + timeoutMs;
    for (;;) {
      const report = await reports.get(reportId);
      if (report.processingStatus === 'DONE') return report;
      if (report.processingStatus === 'CANCELLED') return report;
      if (report.processingStatus === 'FATAL') throw new SpApiError(`report ${reportId} ended FATAL`, { code: 'REPORT_FATAL' });
      if (now() > deadline) throw new SpApiError(`report ${reportId} still ${report.processingStatus} after ${timeoutMs} ms`, { code: 'REPORT_TIMEOUT', retriable: true });
      await sleep(pollMs);
    }
  }

  /** Download a report document into memory (never to disk) and gunzip it. Returns a Buffer. */
  async function downloadReport(reportDocumentId) {
    const doc = await reports.document(reportDocumentId);
    const res = await fetchImpl(doc.url); // pre-signed URL: no auth header, valid 5 minutes
    if (!res.ok) throw new SpApiError(`report document download failed (${res.status})`, { status: res.status, retriable: res.status >= 500 });
    const declared = Number(res.headers?.get?.('content-length'));
    if (declared > maxReportBytes) throw new SpApiError('report document exceeds the size limit', { code: 'REPORT_TOO_LARGE' });
    let buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length > maxReportBytes) throw new SpApiError('report document exceeds the size limit', { code: 'REPORT_TOO_LARGE' });
    if (doc.compressionAlgorithm === 'GZIP') {
      // The cap applies to the decompressed size too: a small gzip can expand far beyond it.
      try { buffer = gunzipSync(buffer, { maxOutputLength: maxReportBytes }); }
      catch (error) {
        const tooLarge = error.code === 'ERR_BUFFER_TOO_LARGE';
        throw new SpApiError(tooLarge ? 'report document exceeds the size limit' : `report document is not valid gzip: ${error.message}`, { code: tooLarge ? 'REPORT_TOO_LARGE' : 'REPORT_BAD_GZIP' });
      }
    }
    return buffer;
  }

  /** createReport -> wait -> download. Returns { status, buffer|null, reportId }. */
  async function fetchReport(params, pollOpts) {
    const { reportId } = await reports.create(params);
    const report = await waitForReport(reportId, pollOpts);
    if (report.processingStatus === 'CANCELLED' || !report.reportDocumentId) return { status: 'CANCELLED', buffer: null, reportId };
    return { status: 'DONE', buffer: await downloadReport(report.reportDocumentId), reportId };
  }

  // Finances v0 still builds settlements older than the 90-day V2 window.
  // v2024-06-19 listTransactions is the current order-wise read.
  const finances = {
    groups: params => request('listFinancialEventGroups', 'GET', '/finances/v0/financialEventGroups', { query: params }),
    eventsByGroup: (groupId, params) => request('listFinancialEventsByGroupId', 'GET', `/finances/v0/financialEventGroups/${encodeURIComponent(groupId)}/financialEvents`, { query: params }),
    transactions: params => request('listTransactions', 'GET', '/finances/2024-06-19/transactions', { query: params }),
  };

  const flexReturns = {
    list: params => request('listReturns', 'GET', '/external-fulfillment/2024-09-11/returns', { query: params }),
  };

  // ---- Orders API v2026-01-01 ----
  const orders = {
    search: params => request('searchOrders', 'GET', '/orders/2026-01-01/orders', { query: { marketplaceIds: marketplaceId, ...params } }),
  };

  return { request, reports, waitForReport, downloadReport, fetchReport, finances, orders, flexReturns, marketplaceId };
}

/** Collect every page of a nextToken-paginated call. `step(token)` returns { items, next }. */
export async function collectPages(step, { maxPages = 10_000 } = {}) {
  const items = [];
  let token = null;
  for (let page = 0; page < maxPages; page += 1) {
    const result = await step(token);
    items.push(...result.items);
    token = result.next || null;
    if (!token) return items;
  }
  throw new SpApiError(`pagination did not finish within ${maxPages} pages`, { code: 'PAGINATION_LIMIT' });
}
