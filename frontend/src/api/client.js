import axios from 'axios';
import { auth, signOut } from './firebase';

const api = axios.create({
  baseURL: `${import.meta.env.VITE_API_BASE_URL || ''}/api`.replace(/([^:]\/)\/+/g, '$1'),
});

// Financial reports are read many times while a user moves between workspaces.
// Keep a very short, per-Firebase-user cache in memory so the browser can reuse
// a response from (for example) Dashboard on Sales, while still revalidating on
// focus and immediately clearing after a successful write.  This is deliberately
// not localStorage: report data must disappear on reload/sign-out and never be
// shared between browser users.
const READ_CACHE_TTL_MS = 12_000;
const readCache = new Map();
const inFlightReads = new Map();
const readVersions = new Map();
let readCacheGeneration = 0;

function stableSerialize(value) {
  if (value == null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableSerialize(value[key])}`).join(',')}}`;
}

function cloneCachedData(data) {
  // API responses are JSON. Cloning prevents one screen from mutating the
  // shared cached object that another screen will render.
  return typeof structuredClone === 'function' ? structuredClone(data) : data;
}

function cacheScope() {
  return auth.currentUser?.uid || 'anonymous';
}

function isCacheableRead(config = {}) {
  return config.cache !== false && !config.responseType;
}

function readCacheKey(url, config = {}) {
  const params = { ...(config.params || {}) };
  delete params._refresh;
  return `${cacheScope()}|${url}|${stableSerialize(params)}`;
}

// Pages attach the Refresh button's token as `_refresh` to every request they
// make afterwards, because the token lives in shared filter state. Honouring
// it on every request turned one Refresh click into "no browser cache, no
// server cache, no request de-duplication" for the rest of the session. A
// token is therefore honoured once per report, and only in the burst of
// requests right after it first appears; afterwards it is stripped so both
// caches work normally again.
const REFRESH_TOKEN_LIVE_MS = 10_000;
const MAX_TRACKED_REFRESH = 500;
const refreshTokenFirstSeen = new Map();
const honouredRefreshTokens = new Map();

function trackBounded(map, key, value) {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_TRACKED_REFRESH) map.delete(map.keys().next().value);
}

function refreshDirective(key, params) {
  if (!params || !Object.prototype.hasOwnProperty.call(params, '_refresh')) return { force: false, strip: false };
  const raw = params._refresh;
  if (raw === undefined || raw === null || raw === '' || raw === 0 || raw === false) return { force: false, strip: true };
  const token = String(raw);
  const now = Date.now();
  if (!refreshTokenFirstSeen.has(token)) trackBounded(refreshTokenFirstSeen, token, now);
  const live = now - refreshTokenFirstSeen.get(token) < REFRESH_TOKEN_LIVE_MS;
  if (!live || honouredRefreshTokens.get(key) === token) return { force: false, strip: true };
  trackBounded(honouredRefreshTokens, key, token);
  return { force: true, strip: false };
}

export function invalidateApiReadCache() {
  // Keep an invalidation generation even though the per-key version map is
  // cleared. Otherwise a pre-invalidation request and a new request for the
  // same key can both be version 0, allowing the old response to re-cache
  // financial data after a refresh or write.
  readCacheGeneration += 1;
  readCache.clear();
  inFlightReads.clear();
  readVersions.clear();
}

const rawGet = api.get.bind(api);
api.get = (url, config = {}) => {
  if (!isCacheableRead(config)) return rawGet(url, config);

  const key = readCacheKey(url, config);
  const { force: forceRefresh, strip } = refreshDirective(key, config.params);
  if (strip) {
    const params = { ...config.params };
    delete params._refresh;
    config = { ...config, params };
  }
  const generation = readCacheGeneration;
  const version = forceRefresh
    ? (readVersions.get(key) || 0) + 1
    : (readVersions.get(key) || 0);
  readVersions.set(key, version);
  if (forceRefresh) readCache.delete(key);

  const now = Date.now();
  const cached = readCache.get(key);
  if (!forceRefresh && cached && cached.expiresAt > now) {
    return Promise.resolve({ ...cached.response, data: cloneCachedData(cached.data) });
  }
  if (cached) readCache.delete(key);

  const existing = inFlightReads.get(key);
  if (!forceRefresh && existing) return existing.then(response => ({ ...response, data: cloneCachedData(response.data) }));

  const requestConfig = { ...config };
  delete requestConfig.cache;
  delete requestConfig.cacheTtlMs;
  const request = rawGet(url, requestConfig)
    .then(response => {
      const ttl = Number.isFinite(config.cacheTtlMs)
        ? Math.max(0, config.cacheTtlMs)
        : READ_CACHE_TTL_MS;
      if (ttl > 0 && readCacheGeneration === generation && readVersions.get(key) === version) {
        readCache.set(key, {
          data: cloneCachedData(response.data),
          // Keep headers/status only; the clone above is the cached payload.
          response: { ...response, data: undefined },
          expiresAt: Date.now() + ttl,
        });
      }
      return response;
    })
    .finally(() => {
      if (inFlightReads.get(key) === request) inFlightReads.delete(key);
    });
  inFlightReads.set(key, request);
  return request;
};

// Every API request uses a fresh Firebase ID token. There is no app-created
// JWT/session token in localStorage and PostgreSQL never authenticates a user.
api.interceptors.request.use(async config => {
  const token = auth.currentUser ? await auth.currentUser.getIdToken() : null;
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

// Response interceptor to handle errors inside Blob responses and automatic network retries
api.interceptors.response.use(
  response => {
    // A completed write can change any derived dashboard/report total. Clear
    // the short-lived read cache rather than trying to guess every affected URL.
    if (!['get', 'head', 'options'].includes(String(response.config?.method || 'get').toLowerCase())) {
      invalidateApiReadCache();
    }
    return response;
  },
  async error => {
    // The API revoked this session (role changed or account removed): sign
    // out so the user signs in again with a token that carries the new role.
    if (error.response?.status === 401) {
      let code = error.response.data?.code;
      // Template / report downloads receive the error body as a Blob.
      if (!code && error.response.data instanceof Blob) {
        try { code = JSON.parse(await error.response.data.text()).code; } catch { /* not JSON */ }
      }
      if (code === 'SESSION_REVOKED') {
        await signOut(auth).catch(() => {});
        return Promise.reject(error);
      }
    }
    // A development restart or a short VPS/database network interruption
    // should not turn a dashboard page into an error state. Retry only safe
    // reads: replaying a write after a broken connection could duplicate an
    // upload or configuration update.
    const method = String(error.config?.method || 'get').toLowerCase();
    const isRead = ['get', 'head', 'options'].includes(method);
    const isNetworkError = error.message === 'Network Error'
      || ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ERR_NETWORK'].includes(error.code);
    const databaseErrorMessage = String(error.response?.data?.error || '');
    const isDatabaseUnavailable = [500, 503].includes(error.response?.status)
      && (
        error.response?.data?.code === 'DB_UNAVAILABLE'
        || /database connection is temporarily unavailable/i.test(databaseErrorMessage)
      );
    const retryCount = Number(error.config?.__transientRetries || 0);
    // Retries replay through the request interceptor, which attaches the
    // CURRENT user's token. If the session changed during the wait (sign-out
    // or account switch), stop instead of executing under the wrong session.
    const currentUid = auth.currentUser?.uid ?? null;
    const transientUid = error.config?.__transientRetryUid ?? currentUid;
    if (isRead && (isNetworkError || isDatabaseUnavailable) && retryCount < 3 && transientUid === currentUid) {
      // 0.75s, 1.5s, then 3s. This covers nodemon's process hand-off without
      // repeatedly reissuing a failing request forever.
      await new Promise(resolve => setTimeout(resolve, 750 * (2 ** retryCount)));
      // Re-check after the wait: the session may have changed while sleeping,
      // and the replay would otherwise run under the new user's token.
      if ((auth.currentUser?.uid ?? null) !== transientUid) return Promise.reject(error);
      return api.request({ ...error.config, __transientRetries: retryCount + 1, __transientRetryUid: transientUid });
    }

    if (
      error.response &&
      error.response.data instanceof Blob &&
      error.response.data.type === 'application/json'
    ) {
      try {
        const text = await error.response.data.text();
        const parsed = JSON.parse(text);
        if (parsed && parsed.error) {
          // Override error message with the actual backend error message
          error.message = parsed.error;
        }
      } catch (e) {
        // Ignore JSON parse errors and proceed with original error
      }
    }

    // The backend intentionally holds business routes briefly while startup
    // schema checks finish, preventing lock queues and pool exhaustion. This
    // response is emitted before any mutation handler runs, so retrying it is
    // safe even for upload/save requests. The production startup pass on the
    // small VPS outlasts a few fixed retries (a single startup statement may
    // run 120s), so back off up to ~150s total instead of erroring pages that
    // opened during a deploy/restart.
    const startupRetryCount = Number(error.config?.__databaseStartupRetries || 0);
    const startupUid = error.config?.__startupRetryUid ?? currentUid;
    if (
      error.response?.status === 503
      && error.response?.data?.code === 'DATABASE_STARTING'
      && startupRetryCount < 32
      && startupUid === currentUid
    ) {
      await new Promise(resolve => setTimeout(resolve, Math.min(750 * (2 ** startupRetryCount), 5_000)));
      // Re-check after the wait (see transient retry above): never replay a
      // write under a session that changed while this request was sleeping.
      if ((auth.currentUser?.uid ?? null) !== startupUid) return Promise.reject(error);
      return api.request({ ...error.config, __databaseStartupRetries: startupRetryCount + 1, __startupRetryUid: startupUid });
    }
    return Promise.reject(error);
  }
);

function p(filters = {}) {
  const params = {};
  if (filters.startDate)   params.startDate   = filters.startDate;
  if (filters.endDate)     params.endDate     = filters.endDate;
  if (filters.category)    params.category    = filters.category;
  if (filters.region)      params.region      = filters.region;
  if (filters.status)      params.status      = filters.status;
  if (filters.marketplace) params.marketplace = filters.marketplace;
  if (filters.brand)       params.brand       = filters.brand;
  if (filters.sellerAccount || filters.seller_account) {
    params.seller_account = filters.sellerAccount || filters.seller_account;
  }
  // Used only by read-only report endpoints to bypass their short-lived cache
  // after an explicit user refresh. It is not a business filter.
  if (filters._refresh)    params._refresh    = filters._refresh;
  return params;
}

// Only these reports read groupBy (/sales-trend, /return-trend,
// /profit-analysis, /settlement/trend). Sending it to every report made each
// Daily/Weekly/Monthly switch miss both caches for reports it cannot change.
function pWithGroupBy(filters = {}) {
  const params = p(filters);
  if (filters.groupBy) params.groupBy = filters.groupBy;
  return params;
}

export const fetchData        = ()            => api.post('/fetch').then(r => r.data);
export const fetchAmazonFcMaster = ()         => api.get('/amazon-fc').then(r => r.data);
export const saveAmazonFc = (body)            => api.post('/amazon-fc', body).then(r => r.data);
export const removeAmazonFc = (code)          => api.delete(`/amazon-fc/${encodeURIComponent(code)}`).then(r => r.data);
export const fetchSummary            = (f) => api.get('/summary',             { params: p(f) }).then(r => r.data);
export const fetchSalesTrend  = (f)           => api.get('/sales-trend', { params: pWithGroupBy(f) }).then(r => r.data);
export const fetchReturnTrend = (f)           => api.get('/return-trend', { params: pWithGroupBy(f) }).then(r => r.data);
export const fetchTopProducts = (f, limit=10) => api.get('/top-products', { params: { ...p(f), limit } }).then(r => r.data);
export const fetchReturnReasons     = (f)       => api.get('/return-reasons',      { params: p(f) }).then(r => r.data);
export const fetchSkuReturnSummary  = (f, skuView = 'listing') => api.get('/sku-return-summary', { params: { ...p(f), skuView } }).then(r => r.data);
// skuView 'master': `sku` is a master SKU from the SKU summary's Master SKU view.
export const fetchSkuOrders         = (sku, page=1, skuView) => api.get('/sku-orders', { params: { sku, page, ...(skuView === 'master' ? { skuView } : {}) } }).then(r => r.data);
export const fetchReturnTypes   = (f)         => api.get('/return-types', { params: p(f) }).then(r => r.data);
export const fetchFeeBreakdown  = (f)         => api.get('/fee-breakdown', { params: p(f) }).then(r => r.data);
export const fetchFilters       = (refreshToken) => api.get('/filters', { params: refreshToken ? { _refresh: refreshToken } : {} }).then(r => r.data);
export const fetchOrders  = (f, page=1)       => api.get('/orders', { params: { ...p(f), page } }).then(r => r.data);
export const fetchReturns = (f, page=1)       => api.get('/returns', { params: { ...p(f), page } }).then(r => r.data);

// Single order detail (SQL order + return + settlement rows merged)
export const fetchOrderDetail = (orderItemId) => api.get(`/order/${encodeURIComponent(orderItemId)}`).then(r => r.data);

// Save reconciliation report snapshot to SQL
export const pushSettlementReport = () => api.post('/settlement/push-report').then(r => r.data);

// Monthly Statement (PDF upload + SQL save). Uploading only parses the PDF and
// returns a preview; nothing is written until the preview is committed.
export const uploadStatement      = (formData) => api.post('/statement/upload', formData, { headers: { 'Content-Type': 'multipart/form-data' } }).then(r => r.data);
// body: { previewId, replace?: true, acceptUnverified?: true }
export const commitStatement      = (body)      => api.post('/statement/commit', body).then(r => r.data);
export const fetchStatementData   = ()          => api.get('/statement/data').then(r => r.data);
// Monthly Statement computed from FK Settlement SQL tables
export const fetchMonthlyStatement = (filters = {})    => api.get('/settlement/monthly-statement', { params: p(filters) }).then(r => r.data);
// Sale Statement: order-date based view — sale, returns, FK fees, bank received, carry forward
export const fetchSaleStatement     = (filters = {})    => api.get('/settlement/sale-statement', { params: p(filters) }).then(r => r.data);
// Non-order NEFT charge drilldown (storage, ads, google_ads, spf) for a given payment month
export const fetchNonOrderDetail = (source, month, marketplace) =>
  api.get('/settlement/non-order-detail', { params: { source, month, ...(marketplace ? { marketplace } : {}) } }).then(r => r.data);

// Settlement
export const fetchSettlementSummary  = (f) => api.get('/settlement/summary', { params: p(f) }).then(r => r.data);
export const fetchSettlementTrend    = (f) => api.get('/settlement/trend',   { params: pWithGroupBy(f) }).then(r => r.data);
export const fetchUnsettledSummary   = (f) => api.get('/settlement/unsettled-summary', { params: p(f) }).then(r => r.data);

// Order Tracker — returns template, tracker list, unsettled orders
export const downloadReturnsTemplate = () =>
  api.get('/upload/returns/template', { responseType: 'blob' }).then(r => r.data);
export const fetchReturnsTracker = (filter = 'all', marketplace = null, page = 1, pageSize = 100) =>
  api.get('/upload/returns/tracker', { params: { filter, ...(marketplace ? { marketplace } : {}), page, pageSize } }).then(r => r.data);
export const fetchUnsettledOrders = (marketplace = null) =>
  api.get('/upload/unsettled-orders', { params: marketplace ? { marketplace } : {} }).then(r => r.data);

// Rate Card
export const fetchRateCardCategories = ()      => api.get('/rate-card/categories').then(r => r.data);
export const calculateRateCardFees   = (body)  => api.post('/rate-card/calculate', body).then(r => r.data);
export const compareMarketplaceFees  = (body)  => api.post('/rate-card/compare', body).then(r => r.data);
// The one order-grain fee audit (Payment Check). Explicit params only: the
// global category / brand filters never reach it.
export const fetchRateCardReconcile = ({
  marketplace, sellerAccount, startDate, endDate, status, issuesPage, issuesPageSize, exportAll, refreshToken,
  view, recoStatus, orderId,
} = {}) => api.get('/rate-card/reconcile', {
  params: {
    marketplace,
    ...(view ? { view } : {}),
    ...(recoStatus ? { recoStatus } : {}),
    ...(orderId ? { orderId } : {}),
    ...(sellerAccount && sellerAccount !== 'all' ? { seller_account: sellerAccount } : {}),
    ...(startDate ? { startDate } : {}),
    ...(endDate ? { endDate } : {}),
    ...(status ? { status } : {}),
    ...(issuesPage ? { issuesPage } : {}),
    ...(issuesPageSize ? { issuesPageSize } : {}),
    ...(exportAll ? { export: '1' } : {}),
    ...(refreshToken ? { _refresh: refreshToken } : {}),
  },
}).then(r => r.data);
export const refreshRateCard         = ()      => api.post('/rate-card/refresh').then(r => r.data);

// Disputes
export const updateDisputeStatus = (payload) => api.post('/disputes', payload).then(r => r.data);

// Exports
export const fetchMonthlyDetailedReport = (month, marketplace = 'flipkart', sellerAccount = '', { startDate = '', endDate = '' } = {}) =>
  api.get('/export/monthly-detailed', {
    params: {
      month, marketplace,
      ...(sellerAccount && sellerAccount !== 'all' ? { seller_account: sellerAccount } : {}),
      ...(startDate ? { startDate } : {}),
      ...(endDate ? { endDate } : {}),
    },
  }).then(r => r.data);
export const fetchSkuSettlementBenchmark = (marketplace = 'flipkart', month = '', refreshToken) =>
  api.get('/export/sku-settlement/benchmark', { params: { marketplace, ...(month ? { month } : {}), ...(refreshToken ? { _refresh: refreshToken } : {}) } }).then(r => r.data);
export const sendSkuSettlementBenchmarkNotification = (marketplace, month) =>
  api.post('/export/sku-settlement/notify', { marketplace, ...(month ? { month } : {}) }).then(r => r.data);

// Rate Cards account picker (read-only); accounts are managed under
// Administration → Marketplace Accounts (/marketplace-accounts below).
export const fetchMarketplaceAccounts = (marketplace) => api.get('/rate-card/accounts', { params: { marketplace } }).then(r => r.data);

// Rate Card Config CRUD (seller_account scoped)
export const fetchRateCardConfig       = (type, marketplace = 'flipkart', sellerAccount = 'default') =>
  api.get(`/rate-card/config/${type}`, { params: { marketplace, seller_account: sellerAccount } }).then(r => r.data);
export const fetchRateCardCategoryList = (marketplace = 'flipkart', sellerAccount = 'default', includeBrands = false) =>
  api.get('/rate-card/config/categories', { params: { marketplace, seller_account: sellerAccount, includeBrands } }).then(r => r.data);
export const downloadRateCardTemplate = (mp, sellerAccount, type = 'commission') => api.get('/rate-card/config/template', { params: { marketplace: mp, seller_account: sellerAccount, type }, responseType: 'blob' }).then(r => r.data);
export const addRateCardRow    = (type, body)       => api.post(`/rate-card/config/${type}`, body).then(r => r.data);
export const updateRateCardRow = (type, id, body)   => api.put(`/rate-card/config/${type}/${id}`, body).then(r => r.data);
export const deleteRateCardRow = (type, id, marketplace = 'flipkart', sellerAccount = 'default', notify = true) =>
  api.delete(`/rate-card/config/${type}/${id}`, { params: { marketplace, seller_account: sellerAccount, notify } }).then(r => r.data);
export const seedRateCard         = ()           => api.post('/rate-card/config/seed').then(r => r.data);
export const seedMyntraLogisticsText = (body)      => api.post('/rate-card/myntra-logistics/seed-text', body).then(r => r.data);
export const saveRateCardPeriod   = (type, body) => api.post(`/rate-card/config/${type}/save-period`, body).then(r => r.data);
export const closeRateCardPeriod  = (type, body) => api.post(`/rate-card/config/${type}/close-period`, body).then(r => r.data);
export const autoCloseSupersededPeriods = (type, marketplace = 'flipkart', sellerAccount = 'default') =>
  api.post(`/rate-card/config/${type}/auto-close-superseded`, { marketplace, seller_account: sellerAccount }).then(r => r.data);
// AI-powered rate card screenshot parser (uses Gemini Vision on backend)
export const parseRateCardImage   = (body)       => api.post('/rate-card/parse-image', body).then(r => r.data);
export const fetchRateCardVersions = (marketplace = 'flipkart', sellerAccount = 'default') =>
  api.get('/rate-card/versions', { params: { marketplace, seller_account: sellerAccount } }).then(r => r.data);
export const createRateCardVersion = (body) =>
  api.post('/rate-card/versions', body).then(r => r.data);
export const publishRateCardVersion = (id) =>
  api.post(`/rate-card/versions/${id}/publish`).then(r => r.data);
export const rollbackRateCardVersion = (id) =>
  api.post(`/rate-card/versions/${id}/rollback`).then(r => r.data);
export const fetchRateCardNotificationStatus = () =>
  api.get('/rate-card/notifications').then(r => r.data);
export const sendRateCardNotificationTest = () =>
  api.post('/rate-card/notifications/test').then(r => r.data);
// Fee monitoring: runs awaiting an administrator, and the approve / reject decisions (admin only).
export const fetchFeeMonitoringRuns = (status, limit) =>
  api.get('/rate-card/daily-validation/runs', { params: { ...(status ? { status } : {}), ...(limit ? { limit } : {}) } }).then(r => r.data);
export const approveFeeMonitoringRun = (id, effectiveDate) =>
  api.post(`/rate-card/daily-validation/${id}/approve`, effectiveDate ? { effectiveDate } : {}).then(r => r.data);
export const rejectFeeMonitoringRun = (id, reason) =>
  api.post(`/rate-card/daily-validation/${id}/reject`, { reason }).then(r => r.data);
export const fetchRateCardConfigStatus = (marketplace = 'flipkart', sellerAccount = 'default', refreshToken) =>
  api.get('/rate-card/config-status', { params: { marketplace, seller_account: sellerAccount, ...(refreshToken ? { _refresh: refreshToken } : {}) } }).then(r => r.data);

// Flipkart Rate Card Automation & Scraper Engine
export const fetchFlipkartSyncStatus      = () => api.get('/rate-card/sync-status').then(r => r.data);
export const fetchFlipkartVerticals       = () => api.get('/rate-card/verticals').then(r => r.data);
export const fetchUnconfiguredCategories  = () => api.get('/rate-card/unconfigured-categories').then(r => r.data);
export const checkCategoryRateCard        = (category, sync = false) => api.post('/rate-card/check-category', { category, sync }).then(r => r.data);
export const syncFlipkartRateCards        = (options = {}) => api.post('/rate-card/sync-flipkart', options).then(r => r.data);
export const fetchWorkers                  = () => api.get('/workers', { cache: false }).then(r => r.data);
export const fetchAgentStatus              = () => api.get('/agent/status', { cache: false }).then(r => r.data);
export const fetchAgentAlerts              = () => api.get('/agent/alerts', { cache: false }).then(r => r.data);
export const downloadAgentDocument         = (id) => api.get(`/agent/documents/${id}/download`, { responseType: 'blob' }).then(r => r.data);
export const fetchWorkerJobs               = (params = {}) => api.get('/worker-jobs', { params, cache: false }).then(r => r.data);
export const fetchWorkerJob                = (id) => api.get(`/worker-jobs/${id}`, { cache: false }).then(r => r.data);
export const createWorkerJob               = (data) => api.post('/worker-jobs', data).then(r => r.data);
export const publishWorkerJob              = (id) => api.post(`/worker-jobs/${id}/publish`).then(r => r.data);
export const cancelWorkerJob               = (id) => api.post(`/worker-jobs/${id}/cancel`).then(r => r.data);



// RC Entry Reconciliation (RC entry → matching orders with expected vs actual fee)

// Disputes

// Exports

// Marketplace account management

// Rate Card Config CRUD (seller_account scoped)
// AI-powered rate card screenshot parser (uses Gemini Vision on backend)

// Upload Management
export const fetchUploadStatus   = ()         => api.get('/upload/status', { cache: false }).then(r => r.data);
export const fetchUploadHistory  = (params = {}) => api.get('/upload/history', { params, cache: false }).then(r => r.data);
// sku_master.{master_sku, cogs}.
//   filters: { settlement_id?, month? (YYYY-MM), order_id?, sku?, fulfilment? (FBA|Flex),
//              only_multi_settlement?, only_with_refund?, page?, pageSize? }
//
//   Each row aggregates ACROSS ALL settlement payouts (SUMIF-style) for the
//   same (order_id, sku) — so an order settled in May and refunded in June
//   shows as ONE row with both halves netted, plus settlement_count=2.
//
//   only_multi_settlement=true  → only rows where settlement_count > 1
//                                 (the trickiest to reconcile manually)
//   only_with_refund=true       → only rows that have at least one Refund or
//                                 Fulfillment Fee Refund line
export const fetchAmazonSettlementPivot = (filters = {}) => {
  const {
    settlement_id, month, order_id, sku, fulfilment,
    only_multi_settlement, only_with_refund,
    page = 1, pageSize = 100,
  } = filters;
  return api.get('/upload/amazon-settlement/pivot', {
    params: {
      ...(settlement_id          ? { settlement_id } : {}),
      ...(month                  ? { month         } : {}),
      ...(order_id               ? { order_id      } : {}),
      ...(sku                    ? { sku           } : {}),
      ...(fulfilment             ? { fulfilment    } : {}),
      ...(only_multi_settlement  ? { only_multi_settlement: 'true' } : {}),
      ...(only_with_refund       ? { only_with_refund:      'true' } : {}),
      page, pageSize,
    },
  }).then(r => r.data);
};

// Reconciliation (Marketplace Settlement line-by-line analysis)
export const fetchReconcileSummary  = (f)           => api.get('/reconcile/summary',   { params: p(f) }).then(r => r.data);
export const fetchReconcileItems    = (f, page=1, pageSize=50) =>
  api.get('/reconcile/items', { params: { ...p(f), page, pageSize } }).then(r => r.data);
export const fetchUnsettledItems    = (f, page=1, pageSize=50) => {
  const params = typeof f === 'object' && f !== null ? { ...p(f), page, pageSize } : { page: f || 1, pageSize: page || 50 };
  return api.get('/reconcile/unsettled', { params }).then(r => r.data);
};
export const fetchNonOrderDeductions = (f) => api.get('/reconcile/non-order', { params: p(f) }).then(r => r.data);
export const fetchMyntraMonthlySummary = (f) => api.get('/mp-settlement/monthly-summary', { params: p(f) }).then(r => r.data);
// p() only keeps filter fields; paging must be passed through explicitly or
// "Next" keeps returning page 1.
export const fetchUnifiedLinkup = (f = {}) => api.get('/reconcile/unified-linkup', {
  params: { ...p(f), ...(f.page ? { page: f.page } : {}), ...(f.pageSize ? { pageSize: f.pageSize } : {}) },
}).then(r => r.data);

// Aliases
export const fetchReconciliationSummary = fetchReconcileSummary;
export const fetchReconciliationItems   = fetchReconcileItems;

// Charges Config
export const fetchCharges       = ()              => api.get('/charges').then(r => r.data);
export const updateCharge       = (key, body)     => api.put(`/charges/${key}`, body).then(r => r.data);
export const addCustomCharge    = (body)          => api.post('/charges', body).then(r => r.data);
export const deleteCustomCharge = (key)           => api.delete(`/charges/${key}`).then(r => r.data);

// SKU Master (listing SKU → master SKU + COGS mapping)
export const fetchSkuMaster      = (marketplace, search, page = 1) =>
  api.get('/upload/sku-master', { params: { marketplace, search, page } }).then(r => r.data);
export const fetchUnmappedSkus   = () =>
  api.get('/upload/sku-master/unmapped').then(r => r.data);
export const uploadSkuMasterFile = (formData) =>
  api.post('/upload/sku-master', formData, { headers: { 'Content-Type': 'multipart/form-data' } }).then(r => r.data);
export const addSkuMasterRow     = (body) => api.post('/upload/sku-master/row', body).then(r => r.data);
export const updateSkuMasterRow  = (id, body) => api.put(`/upload/sku-master/${id}`, body).then(r => r.data);
export const deleteSkuMasterRow  = (id) => api.delete(`/upload/sku-master/${id}`).then(r => r.data);
export const clearSkuMaster      = (marketplace) =>
  api.delete('/upload/sku-master', { params: { marketplace } }).then(r => r.data);

// VB EXPORT SKU Master & Unmerged System
export const mergeSingleSku     = (body) => api.post('/upload/sku-master/merge-single', body).then(r => r.data);
export const fetchVbExportSkus  = (params = {}) => api.get('/upload/vb-export-skus', { params }).then(r => r.data);
export const updateVbExportSku  = (sku, body) => api.put(`/upload/vb-export-sku/${encodeURIComponent(sku)}`, body).then(r => r.data);
export const fetchUnmergedSkus  = (f) => api.get('/profit-analysis/unmerged-skus', { params: p(f) }).then(r => r.data);

// Brand backfill — propagate sku_master.brand_name to all orders
export const backfillBrands = (force = false) => api.post('/upload/backfill-brands', { force }).then(r => r.data);

// Brand-wise Sales Analysis
export const fetchBrandSales    = (f) => api.get('/brand-sales',    { params: p(f) }).then(r => r.data);
export const fetchBrandTopSkus  = (f) => api.get('/brand-top-skus', { params: p(f) }).then(r => r.data);

// Profit Analysis (revenue – FK fees – COGS = gross profit, by category/month/SKU/brand)
export const fetchProfitAnalysis = (f, sellerAccount) =>
  api.get('/profit-analysis', { params: { ...pWithGroupBy(f), ...(sellerAccount ? { sellerAccount } : {}) } }).then(r => r.data);

// VB Export SKU prefilled template download
export const downloadVbExportPrefilledTemplate = () =>
  api.get('/upload/template/vb-export-prefilled', { responseType: 'blob' }).then(r => r.data);

// Insights & Intelligence
export const fetchInsightsMarketplaceSummary = (f = {}) => api.get('/insights/marketplace-summary', { params: { startDate: f.startDate, endDate: f.endDate, ...(f._refresh ? { _refresh: f._refresh } : {}) } }).then(r => r.data);
export const fetchReturnHeatmap   = (f = {}, mp) => api.get('/insights/return-heatmap', { params: { startDate: f.startDate, endDate: f.endDate, marketplace: mp, ...(f._refresh ? { _refresh: f._refresh } : {}) } }).then(r => r.data);
export const fetchRtoRisk         = (f = {}, mp) => api.get('/insights/rto-risk',      { params: { startDate: f.startDate, endDate: f.endDate, marketplace: mp, ...(f._refresh ? { _refresh: f._refresh } : {}) } }).then(r => r.data);
export const fetchFulfilmentPl    = (f = {}, mp) => api.get('/insights/fulfilment-pl', { params: { startDate: f.startDate, endDate: f.endDate, marketplace: mp, ...(f._refresh ? { _refresh: f._refresh } : {}) } }).then(r => r.data);
export const fetchCashFlow        = (mp, refreshToken) => api.get('/insights/cash-flow', { params: { marketplace: mp, ...(refreshToken ? { _refresh: refreshToken } : {}) } }).then(r => r.data);

// Order / item ID search across orders, settlements, returns
export const searchOrder = (q) => api.get('/search-order', { params: { q } }).then(r => r.data);

// Returns received upload
export const uploadReturnsReceived    = (formData) => api.post('/upload/returns-received', formData, { headers: { 'Content-Type': 'multipart/form-data' }, timeout: 900000 }).then(r => r.data);
export const fetchReturnsReceivedSummary = ()       => api.get('/upload/returns-received/summary').then(r => r.data);
export const fetchReturnsMismatch       = (page=1)   => api.get('/upload/returns-received/mismatches', { params: { page } }).then(r => r.data);

// SPF tracking
export const fetchSpfSummary   = () => api.get('/upload/spf-summary').then(r => r.data);
export const fetchSpfTracking  = (page=1) => api.get('/upload/spf-tracking', { params: { page } }).then(r => r.data);
export const markSpfReceived   = (body)   => api.post('/upload/spf-mark-received', body).then(r => r.data);

// Multi-marketplace settlement (invoice + ledger based)
export const fetchMpConfig          = ()              => api.get('/mp-settlement/config').then(r => r.data);
export const updateMpConfig         = (mp, body)      => api.patch(`/mp-settlement/config/${mp}`, body).then(r => r.data);
export const addMpConfig            = (body)          => api.post('/mp-settlement/config', body).then(r => r.data);

// rate_audit in the response covers every matching invoice; it is sent only with includeRateAudit or rateStatus.
export const fetchMpInvoices        = (mp, status = '', page = 1, pageSize = 50, sellerAccount = '', refreshToken, { rateStatus = '', includeRateAudit = false } = {}) =>
  api.get('/mp-settlement/invoices', { params: { marketplace: mp, status, page, pageSize, ...(sellerAccount ? { seller_account: sellerAccount } : {}), ...(rateStatus ? { rate_status: rateStatus } : {}), ...(includeRateAudit ? { includeRateAudit: '1' } : {}), ...(refreshToken ? { _refresh: refreshToken } : {}) } }).then(r => r.data);
// Every matching invoice for an export, 500 per request (the route's page cap).
export const fetchAllMpInvoices = (mp, { sellerAccount = '', status = '', rateStatus = '' } = {}) =>
  fetchAllPages('/mp-settlement/invoices', {
    marketplace: mp,
    ...(sellerAccount ? { seller_account: sellerAccount } : {}),
    ...(status ? { status } : {}),
    ...(rateStatus ? { rate_status: rateStatus } : {}),
  }, 500);
export const fetchMpInvoiceSummary  = (mp, sellerAccount = '') => api.get('/mp-settlement/invoices/summary', { params: { ...(mp ? { marketplace: mp } : {}), ...(sellerAccount ? { seller_account: sellerAccount } : {}) } }).then(r => r.data);
export const addMpInvoice           = (body)          => api.post('/mp-settlement/invoices', body).then(r => r.data);
export const updateMpInvoice        = (id, body)      => api.put(`/mp-settlement/invoices/${id}`, body).then(r => r.data);
export const deleteMpInvoice        = (id)            => api.delete(`/mp-settlement/invoices/${id}`).then(r => r.data);
export const clearMpInvoices        = (mp, sellerAccount = '') => api.delete('/mp-settlement/invoices', { params: { marketplace: mp, ...(sellerAccount ? { seller_account: sellerAccount } : {}) } }).then(r => r.data);
export const uploadMpInvoices       = (mp, formData, sellerAccount = '')  => api.post('/mp-settlement/invoices/upload', formData, { params: { marketplace: mp, ...(sellerAccount ? { seller_account: sellerAccount } : {}) }, headers: { 'Content-Type': 'multipart/form-data' }, timeout: 900000 }).then(r => r.data);
export const downloadMpInvoiceTemplate = (mp)        => api.get(`/mp-settlement/invoices/template`, { params: { marketplace: mp }, responseType: 'blob' }).then(r => r.data);
export const uploadMyntraData       = (type, formData, sellerAccount) =>
  api.post(`/upload/myntra/${type}`, formData, { params: { seller_account: sellerAccount }, headers: { 'Content-Type': 'multipart/form-data' }, timeout: 900000 }).then(r => r.data);
export const downloadMyntraTemplate = (type) =>
  api.get(`/upload/myntra/template/${type}`, { responseType: 'blob' }).then(r => r.data);

// Links Myntra payment totals onto orders. Goes through the authenticated
// client; the route reads `seller_account`.
export const backfillMyntraOrders   = (sellerAccount) =>
  api.post('/mp-settlement/invoices/backfill-myntra', sellerAccount ? { seller_account: sellerAccount } : {}).then(r => r.data);

export const fetchMpLedger          = (mp, type, page = 1, pageSize = 50, refreshToken) =>
  api.get('/mp-settlement/ledger', { params: { marketplace: mp, entry_type: type, page, pageSize, ...(refreshToken ? { _refresh: refreshToken } : {}) } }).then(r => r.data);
export const fetchMpLedgerSummary   = (mp, refreshToken) => api.get('/mp-settlement/ledger/summary', { params: { ...(mp ? { marketplace: mp } : {}), ...(refreshToken ? { _refresh: refreshToken } : {}) } }).then(r => r.data);
export const clearMpLedger          = (mp)            => api.delete('/mp-settlement/ledger', { params: { marketplace: mp } }).then(r => r.data);
export const patchMpLedgerEntry     = (id, body)      => api.patch(`/mp-settlement/ledger/${id}`, body).then(r => r.data);

// Export helpers intentionally walk every page instead of assuming that one
// very large response contains the full report. The previous 99,999-row
// request silently truncated workspaces with more historical rows than that.
// Keep export responses out of the short-lived report cache: retaining several
// 50k-row payloads can otherwise make a normal browser session memory-heavy.
// Matches the API list cap (LIST_MAX_PAGE_SIZE in backend/routes/data.js).
const EXPORT_PAGE_SIZE = 10_000;
const EXCEL_MAX_DATA_ROWS = 1_048_575;

// pageSize must not exceed the route's own cap, or the short-page check fails.
async function fetchAllPages(url, params, pageSize = EXPORT_PAGE_SIZE) {
  const first = await api.get(url, {
    params: { ...params, page: 1, pageSize },
    cache: false,
  });
  const firstPayload = first.data || {};
  if (!Array.isArray(firstPayload.data)) {
    throw new Error('The export response did not include a row list. No partial file was created.');
  }

  const total = Number(firstPayload.total);
  const expectedRows = Number.isSafeInteger(total) && total >= 0 ? total : firstPayload.data.length;
  if (expectedRows > EXCEL_MAX_DATA_ROWS) {
    throw new Error(`This export has ${expectedRows.toLocaleString()} rows, above Excel's ${EXCEL_MAX_DATA_ROWS.toLocaleString()}-row worksheet limit. Narrow the filters and export in parts.`);
  }

  // Pages are separate requests over OFFSET; rows added or removed between them
  // shift later pages, repeating or skipping rows silently. Every page reports
  // the filtered total, so a changed total (or a short page before the end)
  // means the set moved: fail without creating a file rather than export a
  // shifted list. A same-total swap (one row leaves the filter, another
  // enters) keeps the total unchanged, so every row's identity is also
  // tracked: a row seen twice means OFFSET drift repeated it. Identity is
  // the stable row id when present, so two legitimate adjacent rows with
  // identical content do not false-trigger.
  const changed = () => new Error('The report changed while the export was being collected. No partial file was created; please retry.');
  const rows = [...firstPayload.data];
  const fingerprintOf = (row) => {
    if (!row || typeof row !== 'object') return JSON.stringify(row);
    const ids = [row.id, row.order_id ?? row.orderId, row.order_item_id ?? row.orderItemId]
      .filter(value => value != null);
    if (!ids.length) return JSON.stringify(row);
    // Distinct return rows can share one orderItemId (and order rows share
    // the order id), so the date/amount of the row itself discriminates
    // them; an exact repeat of the same row still fingerprints identically.
    const moment = [row.return_requested_date, row.order_date, row.return_date, row.created_at]
      .find(value => value != null) ?? '';
    const money = [row.return_amount, row.settlement_amount, row.amount]
      .find(value => value != null) ?? '';
    return `id:${ids.join(':')}|${moment}|${money}`;
  };
  const seen = new Set(rows.map(fingerprintOf));
  if (rows.length < expectedRows && rows.length !== pageSize) throw changed();
  for (let page = 2; rows.length < expectedRows; page += 1) {
    const next = await api.get(url, {
      params: { ...params, page, pageSize },
      cache: false,
    });
    const batch = next.data?.data;
    if (!Array.isArray(batch) || batch.length === 0) throw changed();
    const pageTotal = Number(next.data?.total);
    if (Number.isSafeInteger(total) && Number.isSafeInteger(pageTotal) && pageTotal !== total) throw changed();
    if (rows.length + batch.length < expectedRows && batch.length !== pageSize) throw changed();
    for (const row of batch) {
      const fp = fingerprintOf(row);
      if (seen.has(fp)) throw changed();
      seen.add(fp);
    }
    rows.push(...batch);
  }
  return rows.slice(0, expectedRows);
}

export const fetchAllOrders = (filters) =>
  fetchAllPages('/orders', { ...p(filters), includeRc: 'false' });
export const fetchAllReturns = (filters) =>
  fetchAllPages('/returns', p(filters));

// ── Return Tracking ────────────────────────────────────────────────────────────
export const fetchReturnTracking  = (f = {})     => api.get('/returns/tracking', {
  params: { ...p(f), page: f.page || 1, limit: f.limit || 50 },
}).then(r => r.data);
export const updateReturnTracking = (body)       => api.post('/returns/tracking', body).then(r => r.data);
export const downloadReturnTrackingData = (marketplace) => api.get(`/returns/tracking/download?marketplace=${marketplace}`, { responseType: 'blob' }).then(r => r.data);

// ── User Authentication & Management APIs ────────────────────────────────────
export const syncUser         = (payload)         => api.post('/auth/sync-user', payload).then(r => r.data);
export const fetchMe          = ()                => api.get('/auth/me').then(r => r.data);
export const fetchUsers       = ()                => api.get('/auth/users').then(r => r.data);
export const createUser      = (userData)        => api.post('/auth/users', userData).then(r => r.data);
export const updateUserRole   = (id, role)        => api.put(`/auth/users/${id}/role`, { role }).then(r => r.data);
export const deleteUser       = (id)              => api.delete(`/auth/users/${id}`).then(r => r.data);

// ── API keys and the public API documentation ────────────────────────────────
export const fetchApiKeys     = ()                => api.get('/api-keys', { cache: false }).then(r => r.data);
export const createApiKey     = (body)            => api.post('/api-keys', body).then(r => r.data);
export const setApiKeyLimit   = (id, requestsPerMinute) => api.patch(`/api-keys/${id}`, { requestsPerMinute }).then(r => r.data);
export const revokeApiKey     = (id)              => api.delete(`/api-keys/${id}`).then(r => r.data);
export const fetchOpenApi     = ()                => api.get('/openapi.json').then(r => r.data);

// Exception inbox and audit history
export const fetchExceptions = ({ includeResolved = false, marketplace } = {}) =>
  api.get('/exceptions', { params: { ...(includeResolved ? { includeResolved: 'true' } : {}), ...(marketplace ? { marketplace } : {}) } }).then(r => r.data);
export const updateExceptionStatus = (key, status, note = '') =>
  api.post(`/exceptions/${encodeURIComponent(key)}/status`, { status, note }).then(r => r.data);
export const fetchAuditEvents = ({ page = 1, pageSize = 50, action = '', actor = '' } = {}) =>
  api.get('/audit', { params: { page, pageSize, ...(action ? { action } : {}), ...(actor ? { actor } : {}) } }).then(r => r.data);

export const fetchCatalogCogs = (marketplace, search, page = 1) =>
  api.get('/upload/catalog-cogs', { params: { marketplace, search, page } }).then(r => r.data);
export const fetchUnmappedCatalogs = (marketplace) =>
  api.get('/upload/catalog-cogs/unmapped', { params: marketplace ? { marketplace } : {} }).then(r => r.data);
export const addCatalogCogsRow = (body) => api.post('/upload/catalog-cogs/row', body).then(r => r.data);
export const updateCatalogCogsRow = (id, body) => api.put(`/upload/catalog-cogs/${id}`, body).then(r => r.data);
export const deleteCatalogCogsRow = (id) => api.delete(`/upload/catalog-cogs/${id}`).then(r => r.data);
export const clearCatalogCogs = (marketplace) =>
  api.delete('/upload/catalog-cogs', { params: { marketplace } }).then(r => r.data);

// ── AI APIs ──────────────────────────────────────────────────────────────────
export const fetchLinkageHealth  = (marketplace) =>
  api.get('/upload/linkage-health', { params: marketplace ? { marketplace } : {} }).then(r => r.data);
// Amazon SP-API sync: progress of the first fetch from 1 April, a manual run, and everything stored for one Amazon order id.
export const fetchOmsguruSyncStatus = () => api.get('/omsguru-sync/status', { cache: false }).then(r => r.data);
export const runOmsguruSync = () => api.post('/omsguru-sync/run').then(r => r.data);
export const fetchOmsguruListings = params => api.get('/omsguru-sync/listings', { params, cache: false }).then(r => r.data);
export const downloadOmsguruNeedsCategory = () => api.get('/omsguru-sync/needs-category.xlsx', { responseType: 'blob', cache: false }).then(r => r.data);
export const fetchAmazonSyncStatus = () => api.get('/amazon-sync/status', { cache: false }).then(r => r.data);
export const runAmazonSync = (body = { mode: 'first-fetch' }) => api.post('/amazon-sync/run', body).then(r => r.data);
export const fetchAmazonOrderTrail = (orderId) => api.get(`/amazon-sync/order/${encodeURIComponent(orderId)}`, { cache: false }).then(r => r.data);
// Stored data showing the marks of old parsing bugs, and what to re-upload.
export const fetchDataHealth     = () => api.get('/upload/data-health', { cache: false }).then(r => r.data);
export const repairMyntraPaymentColumns = () =>
  api.post('/upload/data-health/repair/myntra-payment-columns').then(r => r.data);
export const saveUploadRemark    = (id, remark) => api.post(`/upload/log/${id}/remark`, { remark }).then(r => r.data);
export const fetchSkippedRows    = (id, page=1) => api.get(`/upload/log/${id}/skipped`, { params: { page } }).then(r => r.data);
export const clearUploadData     = (type, marketplace, reason) =>
  api.delete(`/upload/clear/${type}`, {
    params: marketplace ? { marketplace } : {},
    data: { reason },
  }).then(r => r.data);
export const downloadTemplate    = (type)     => api.get(`/upload/template/${type}`, { responseType: 'blob' }).then(r => r.data);
export const uploadDataFile      = (type, formData) =>
  api.post(`/upload/${type}`, formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: 300000,
  }).then(r => r.data);
export const uploadFkSettlement  = (formData) =>
  api.post('/upload/flipkart-settlement', formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: 30000,
  }).then(r => r.data);
// Progress/status polls must never come from the 12 s read cache: a cached
// poll froze the progress bar and delayed "done" by up to 12 s per upload.
export const pollFkProgress = (jobId) =>
  api.get(`/upload/flipkart-settlement/progress/${jobId}`, { cache: false }).then(r => r.data);

// Amazon Settlement

export const uploadMeeshoFile = (dataset, formData) =>
  api.post(`/upload/meesho/${dataset}`, formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: 120000,
  }).then(r => r.data);
export const uploadMeeshoSettlement = (formData) => uploadMeeshoFile('payment', formData);
export const pollMeeshoJob = (jobId, account) =>
  api.get(`/upload/meesho/jobs/${encodeURIComponent(jobId)}`, {
    params: account ? { account } : {},
    cache: false,
  }).then(r => r.data);
export const fetchMeeshoJobs = ({ dataset, account, active } = {}) =>
  api.get('/upload/meesho/jobs', {
    params: { ...(dataset ? { dataset } : {}), ...(account ? { account } : {}), ...(active ? { active: '1' } : {}) },
    cache: false,
  }).then(r => r.data);
export const retryMeeshoJob = (jobId, account) =>
  api.post(`/upload/meesho/jobs/${encodeURIComponent(jobId)}/retry`, {}, {
    params: account ? { account } : {},
  }).then(r => r.data);
export const downloadMeeshoRejects = (jobId, account) =>
  api.get(`/upload/meesho/jobs/${encodeURIComponent(jobId)}/rejects`, {
    params: account ? { account } : {},
    responseType: 'blob',
    cache: false,
  }).then(r => r.data);
export const fetchMeeshoSummary = (params = {}) =>
  api.get('/meesho/summary', { params }).then(r => r.data);
export const fetchMeeshoSuborders = (params = {}) =>
  api.get('/meesho/suborders', { params }).then(r => r.data);
export const fetchMeeshoSuborder = (suborderNo, params = {}) =>
  api.get(`/meesho/suborders/${encodeURIComponent(suborderNo)}`, { params }).then(r => r.data);
export const fetchMeeshoNonOrder = (params = {}) =>
  api.get('/meesho/non-order', { params }).then(r => r.data);
export const fetchMeeshoLinkage = (params = {}) =>
  api.get('/meesho/linkage', { params }).then(r => r.data);
export const downloadMeeshoExport = (params = {}) =>
  api.get('/meesho/export', { params, responseType: 'blob', timeout: 300000, cache: false }).then(r => r.data);

export const uploadAmazonSettlement    = (formData) =>
  api.post('/upload/amazon-settlement', formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: 900000,
  }).then(r => r.data);
export const pollAmazonSettlementProgress = (jobId) =>
  api.get(`/upload/amazon-settlement/progress/${jobId}`, { cache: false }).then(r => r.data);
export const fetchAmazonSettlementSummary = () =>
  api.get('/upload/amazon-settlement/summary').then(r => r.data);
export const fetchAmazonNonOrder = ({ settlement_id, month, page = 1, pageSize = 100 } = {}) =>
  api.get('/upload/amazon-settlement/non-order', {
    params: { ...(settlement_id ? { settlement_id } : {}), ...(month ? { month } : {}), page, pageSize },
  }).then(r => r.data);
export const resolveAmazonSettlementSkus = (settlement_id = null) =>
  api.post('/upload/amazon-settlement/resolve-skus', settlement_id ? { settlement_id } : {}).then(r => r.data);
export const backfillAmazonOrders = () =>
  api.post('/upload/amazon-settlement/backfill-orders').then(r => r.data);
export const fetchAmazonReconciliation = (filters = {}) =>
  api.get('/upload/amazon-settlement/reconciliation', { params: filters }).then(r => r.data);
export const fetchAmazonPublishedRateCard = (sellerAccount = 'default') =>
  api.get('/upload/amazon-settlement/published-rate-card', { params: { seller_account: sellerAccount } }).then(r => r.data);
export const loadAmazonPublishedRateCard = (body) =>
  api.post('/upload/amazon-settlement/published-rate-card', body).then(r => r.data);
export const fetchAmazonFeeWaivers = (sellerAccount = 'default') =>
  api.get('/upload/amazon-settlement/fee-waivers', { params: { seller_account: sellerAccount }, cache: false }).then(r => r.data);
export const importAmazonFeeWaivers = (body) =>
  api.post('/upload/amazon-settlement/fee-waivers', body).then(r => r.data);
export const deleteAmazonFeeWaiver = (id) =>
  api.delete(`/upload/amazon-settlement/fee-waivers/${id}`).then(r => r.data);
export const fetchAmazonRateRules = (sellerAccount = 'default') =>
  api.get('/upload/amazon-settlement/rate-rules', { params: { seller_account: sellerAccount } }).then(r => r.data);
export const createAmazonRateRule = (body) =>
  api.post('/upload/amazon-settlement/rate-rules', body).then(r => r.data);
export const updateAmazonRateRule = (id, body) =>
  api.put(`/upload/amazon-settlement/rate-rules/${id}`, body).then(r => r.data);
export const deleteAmazonRateRule = (id) =>
  api.delete(`/upload/amazon-settlement/rate-rules/${id}`).then(r => r.data);

export const fetchOutstandingSummary = (params = {}) =>
  api.get('/reconcile/outstanding/summary', { params }).then(r => r.data);
export const fetchOutstandingOrders = (params = {}) =>
  api.get('/reconcile/outstanding/orders', { params }).then(r => r.data);
export const fetchOutstandingInvoices = (params = {}) =>
  api.get('/reconcile/outstanding/invoices', { params }).then(r => r.data);
export const fetchOutstandingConfig = () =>
  api.get('/reconcile/outstanding/config').then(r => r.data);
export const updateOutstandingConfig = (channelKey, body) =>
  api.put(`/reconcile/outstanding/config/${channelKey}`, body).then(r => r.data);

// ── SOR (Sales Order Reconciliation) ────────────────────────────────────
// Per-portal invoice-grain outstanding ledger for Myntra Jabong, Zepto,
// Reliance Retail (AJIO), Cocoblu. Reads from the `sor_outstanding` view
// defined by `ensureSorLedgerSchema` in backend/db/initDb.js.
export const fetchSorOutstanding = (portal, params = {}) =>
  api.get(`/sor/${portal}/outstanding`, { params }).then(r => r.data);

export const fetchSorInvoices = (portal, params = {}) =>
  api.get(`/sor/${portal}/invoices`, { params }).then(r => r.data);

export const fetchSorInvoiceDetail = (portal, id) =>
  api.get(`/sor/${portal}/invoice/${id}`).then(r => r.data);

// SOR upload streams: invoice | payment | payment_advice | return | deduction.
export const uploadSorFile = (portal, stream, formData) =>
  api.post(`/sor/${portal}/upload/${stream}`, formData, { headers: { 'Content-Type': 'multipart/form-data' }, timeout: 600000 }).then(r => r.data);

export const downloadSorTemplate = (portal, stream) =>
  api.get(`/sor/${portal}/template/${stream}`, { responseType: 'blob' }).then(r => r.data);

// Ledger statement (opening / running / closing balance) and the XLSX report.
export const fetchSorStatement = (portal, params = {}) =>
  api.get(`/sor/${portal}/statement`, { params }).then(r => r.data);

export const downloadSorLedgerReport = (portal, params = {}) =>
  api.get(`/sor/${portal}/ledger-report`, { params, responseType: 'blob', timeout: 300000 }).then(r => r.data);

// ── Marketplace Accounts & Credentials Center ──────────────────────────
export const fetchMarketplaceCredentialAccounts = ({ includeInactive = false } = {}) =>
  api.get('/marketplace-accounts', { cache: false, params: includeInactive ? { include_inactive: 1 } : undefined }).then(r => r.data);

export const saveMarketplaceAccount = (body) =>
  api.post('/marketplace-accounts', body).then(r => r.data);

export const updateMarketplaceAccount = (id, body) =>
  api.put(`/marketplace-accounts/${id}`, body).then(r => r.data);

export const revealMarketplacePassword = (id) =>
  api.get(`/marketplace-accounts/${id}/reveal`, { cache: false }).then(r => r.data);

export const deactivateMarketplaceAccount = (id) =>
  api.delete(`/marketplace-accounts/${id}`).then(r => r.data);



// ── Marketplace Analysis (imported report library) ───────────────────────────
// Report ids are positive integers. The page takes them from a URL anyone can
// craft, so an id is refused (a rejected promise, no request) unless it is a
// canonical positive integer, and is encoded as one path segment. Encoding
// alone is not enough: '..' survives encodeURIComponent and the browser would
// resolve it into another endpoint, sent with the user's bearer token.
function mpAnalysisReportPath(id, suffix = '') {
  const text = typeof id === 'number' ? String(id) : typeof id === 'string' ? id : '';
  if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(Number(text))) {
    throw new Error('Invalid report id.');
  }
  return `/mp-analysis/reports/${encodeURIComponent(text)}${suffix}`;
}

export const fetchMpAnalysisMeta     = ()                => api.get('/mp-analysis/meta').then(r => r.data);
export const fetchMpAnalysisOverview = (marketplace = '') => api.get('/mp-analysis/overview', { params: marketplace ? { marketplace } : {} }).then(r => r.data);
export const fetchMpAnalysisReports  = (params = {})     => api.get('/mp-analysis/reports', { params }).then(r => r.data);
// async so an invalid id becomes a rejection the caller's .catch() sees.
export const fetchMpAnalysisReport   = async (id)              => api.get(mpAnalysisReportPath(id)).then(r => r.data);
export const fetchMpAnalysisRows     = async (id, params = {}) => api.get(mpAnalysisReportPath(id, '/rows'), { params }).then(r => r.data);
export const importMpAnalysisReport  = (formData)        => api.post('/mp-analysis/reports', formData, { headers: { 'Content-Type': 'multipart/form-data' }, timeout: 300000 }).then(r => r.data);
export const deleteMpAnalysisReport  = async (id)              => api.delete(mpAnalysisReportPath(id)).then(r => r.data);
