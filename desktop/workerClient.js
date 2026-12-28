/**
 * Desktop Worker HTTPS API Client
 * 
 * Manages all communication with ReconCentral backend over secure HTTPS.
 * Eliminates direct desktop PostgreSQL credentials.
 * Hardened to prevent token leakage to untrusted local HTTP servers or non-allowlisted origins.
 */

import { workerRequest, isTransientTransportError, isRetryableStatus, retryDelayMs, describeTransportFailure, reportTransportEvent } from './workerTransport.js';

let cachedActiveServer = null;

export const OFFICIAL_PRODUCTION_SERVERS = [
  'https://payments.youthnic.shop',
  'https://reconcentral.srv1845788.hstgr.cloud',
  'https://recon.srv1845788.hstgr.cloud'
];

export const ALLOWED_BACKEND_HOSTNAMES = new Set([
  'payments.youthnic.shop',
  'reconcentral.srv1845788.hstgr.cloud',
  'recon.srv1845788.hstgr.cloud'
]);

/**
 * Validates that an API URL targets official ReconCentral infrastructure over secure HTTPS,
 * or localhost only under explicit test / debug environment gates.
 */
export function isAllowedBackendUrl(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return false;
  try {
    const parsed = new URL(urlStr);
    const isTestOrLocalDebug = (
      process.env.NODE_ENV === 'test' ||
      process.env.ALLOW_INSECURE_LOCAL_API === 'true'
    );

    if (isTestOrLocalDebug && parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
      return true;
    }

    return (
      parsed.protocol === 'https:' &&
      !parsed.port &&
      ALLOWED_BACKEND_HOSTNAMES.has(parsed.hostname)
    );
  } catch {
    return false;
  }
}

export function getCandidateServers() {
  const envUrl = process.env.API_SERVER_URL;
  const list = [];
  if (envUrl && isAllowedBackendUrl(envUrl)) {
    list.push(envUrl);
  }
  list.push(...OFFICIAL_PRODUCTION_SERVERS);
  return list;
}

export async function getActiveBackendUrl(forceProbe = false) {
  if (cachedActiveServer && !forceProbe && isAllowedBackendUrl(cachedActiveServer)) {
    return cachedActiveServer;
  }

  // Probe in parallel, without credentials. A dead alias must not hold startup
  // behind three serial timeouts. Each deadline includes response-body reading.
  const candidates = [...new Set(getCandidateServers())].filter(isAllowedBackendUrl);
  try {
    cachedActiveServer = await Promise.any(candidates.map(async server => {
      const normalized = server.replace(/\/+$/, '');
      const res = await fetch(`${normalized}/api/health`, {
        signal: AbortSignal.timeout(5000), redirect: 'error', headers: { Accept: 'application/json' }
      });
      const data = await res.json();
      if (!res.ok || data?.dataSource !== 'sql') throw new Error('Backend is not ready.');
      return normalized;
    }));
    return cachedActiveServer;
  } catch { return OFFICIAL_PRODUCTION_SERVERS[0]; }
}

export function clearCachedActiveServer() {
  cachedActiveServer = null;
}

export function getHeaders(token, targetUrl) {
  const headers = {
    'Accept': 'application/json',
    'Content-Type': 'application/json'
  };

  // Bearer tokens are strictly isolated to verified, allowlisted HTTPS endpoints
  if (token && targetUrl && isAllowedBackendUrl(targetUrl)) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  return headers;
}

async function safeFetch(url, { timeoutMs = 10000, idempotent, ...options } = {}) {
  if (!isAllowedBackendUrl(url)) throw new Error('Untrusted backend URL.');
  const method = String(options.method || 'GET').toUpperCase();
  try {
    const res = await workerRequest(url, { timeoutMs, idempotent: idempotent ?? ['GET', 'HEAD'].includes(method), ...options });
    if (res.status >= 502 && res.status <= 504) {
      clearCachedActiveServer();
    }
    return res;
  } catch (err) {
    clearCachedActiveServer();
    throw err;
  }
}

export async function fetchConfiguredVerticals(session, marketplace = 'both', selected = [], sellerAccount = 'default', effectiveDate = new Date().toISOString().slice(0, 10)) {
  const baseUrl = await getActiveBackendUrl();
  const normalizedMarketplace = String(marketplace || 'both').trim().toLowerCase();
  const normalizedSellerAccount = String(sellerAccount || 'default').trim() || 'default';
  const channels = normalizedMarketplace === 'flipkart' ? ['flipkart'] : normalizedMarketplace === 'shopsy' ? ['shopsy'] : ['flipkart', 'shopsy'];
  // The merged /config/categories endpoint also includes vb_export_category
  // values from orders. Those master taxonomy labels are not the exact
  // Seller Hub/rate-card verticals used by FSN searches, so discover configured
  // categories from the existing typed rate-card APIs instead.
  const configTypes = ['commission', 'fixed_fee', 'collection_fee', 'pick_pack', 'reverse_shipping', 'franchise_fee'];
  const lists = await Promise.all(channels.map(async channel => {
    const tables = await Promise.all(configTypes.map(async type => {
      const query = new URLSearchParams({ marketplace: channel, seller_account: normalizedSellerAccount,
        active_only: 'true', active_date: effectiveDate });
      if (normalizedSellerAccount !== 'default') query.set('include_defaults', 'true');
      const res = await safeFetch(`${baseUrl}/api/rate-card/config/${type}?${query}`, {
        headers: getHeaders(session?.idToken, baseUrl)
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !Array.isArray(body.rows)) {
        throw new Error(`Configured ${channel} rate-card table '${type}' unavailable (HTTP ${res.status}). Extraction was not started because full category coverage cannot be verified.`);
      }
      return body.rows.map(row => String(row?.category || '').trim()).filter(Boolean);
    }));
    return [...new Set(tables.flat())]
      .filter(category => channel !== 'flipkart' || !category.toLowerCase().startsWith('shopsy_'))
      .map(category => channel === 'shopsy' && !category.toLowerCase().startsWith('shopsy_') ? `shopsy_${category}` : category);
  }));
  // Seeded verticals: FSN-backed categories with real orders but no published
  // rows yet (shopsy_dress has a sold order with a valid FSN). Seeding puts
  // them in the configured scope so extraction can publish their first rows;
  // the server accepts FSN-backed new categories on publish.
  const seeded = channels.includes('shopsy') ? ['shopsy_dress'] : [];
  const result = [...new Set([...selected, ...lists.flat(), ...seeded])];
  if (!result.every(v => typeof v === 'string' && v.trim())) throw new Error('Invalid configured vertical.');
  return result;
}

export async function registerWorkerWithBackend(session, workerInfo) {
  const baseUrl = await getActiveBackendUrl();
  const res = await safeFetch(`${baseUrl}/api/workers/register`, {
    method: 'POST',
    headers: getHeaders(session?.idToken, baseUrl),
    body: JSON.stringify(workerInfo)
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody.error || `Worker registration failed with HTTP ${res.status}`);
  }
  return await res.json();
}

export async function sendWorkerHeartbeat(session, workerId, status = 'online', metadata = null) {
  const baseUrl = await getActiveBackendUrl();
  const res = await safeFetch(`${baseUrl}/api/workers/heartbeat`, { idempotent: true,
    method: 'POST',
    headers: getHeaders(session?.idToken, baseUrl),
    body: JSON.stringify(metadata ? { id: workerId, status, metadata } : { id: workerId, status })
  });

  if (!res.ok) throw new Error(`Heartbeat failed: HTTP ${res.status}`);
  return await res.json();
}

export async function claimNextWorkerJob(session, workerId) {
  const baseUrl = await getActiveBackendUrl();
  const res = await safeFetch(`${baseUrl}/api/workers/jobs/claim`, {
    method: 'POST',
    headers: getHeaders(session?.idToken, baseUrl),
    body: JSON.stringify({ worker_id: workerId })
  });

  if (!res.ok) throw new Error(`Claim job failed: HTTP ${res.status}`);
  return await res.json();
}

export async function releaseClaimedWorkerJob(session, job, workerId) {
  if (!job?.id || !workerId) throw new Error('Job and worker identifiers are required to release a claim.');
  const baseUrl = await getActiveBackendUrl();
  const res = await safeFetch(`${baseUrl}/api/workers/jobs/release`, {
    method: 'POST',
    headers: getHeaders(session?.idToken, baseUrl),
    body: JSON.stringify({ job_id: job.id, worker_id: workerId })
  });
  if (!res.ok) throw new Error(`Release claimed job failed: HTTP ${res.status}`);
  return await res.json();
}

export async function reportJobProgress(session, jobId, progressPct, progressMessage) {
  const baseUrl = await getActiveBackendUrl();
  const res = await safeFetch(`${baseUrl}/api/worker-jobs/${jobId}/progress`, { idempotent: true,
    method: 'POST',
    headers: getHeaders(session?.idToken, baseUrl),
    body: JSON.stringify({ progress_pct: progressPct, progress_message: progressMessage })
  });

  if (!res.ok) throw new Error(`Progress report failed: HTTP ${res.status}`);
  return await res.json();
}

export async function reportJobFailure(session, jobId, errorMessage, errorCode = 'SCRAPE_ERROR', workerId = null) {
  const baseUrl = await getActiveBackendUrl();
  const res = await safeFetch(`${baseUrl}/api/worker-jobs/${jobId}/fail`, { idempotent: true,
    method: 'POST',
    headers: getHeaders(session?.idToken, baseUrl),
    body: JSON.stringify({ error_message: errorMessage, error_code: errorCode, worker_id: workerId })
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody.error || `Report failure failed: HTTP ${res.status}`);
  }
  return await res.json();
}

export async function getWorkerJobStatus(session, jobId, baseUrl = null) {
  const base = baseUrl || await getActiveBackendUrl();
  const res = await safeFetch(`${base}/api/worker-jobs/${jobId}`, { timeoutMs: 15000, headers: getHeaders(session?.idToken, base) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.error || `Job status unavailable: HTTP ${res.status}`), { status: res.status });
  return body.job?.status ?? null;
}

const RESULTS_OPEN_STATES = new Set(['queued', 'claimed', 'running']);

// A single-attempt rejection keeps the server's own message; a failure after retries says what was tried.
function resultsFailure(error, attempts, bytes) {
  const failure = error instanceof Error ? error : new Error(String(error));
  Object.assign(failure, { attempts, bytes });
  if (attempts > 1) {
    const parts = [`after ${attempts} attempts`];
    if (failure.status) parts.push(`HTTP ${failure.status}`);
    if (failure.code) parts.push(failure.code);
    if (!failure.status && failure.transport) parts.push(failure.transport);
    parts.push(`payload ${Math.round(bytes / 1024)} KB`);
    failure.message = `${failure.message} (${parts.join(', ')})`;
  }
  return failure;
}

/**
 * Submit one job's results without ever sending them blindly twice. After a lost
 * connection, a 5xx or a 409, the server's job state decides: a job it already
 * completed is a success (the answer was lost, not the work), an open job is
 * submitted again, and any other failure is final. Every retry is reported.
 */
export async function submitJobResultsTo(baseUrl, session, jobId, results, workerId = null, isCurrent = () => true, {
  maxAttempts = 4, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), random = Math.random, observer = null
} = {}) {
  if (!isCurrent()) throw new Error('The account changed during extraction. Results were not submitted.');
  const url = `${baseUrl}/api/worker-jobs/${jobId}/results`;
  const body = JSON.stringify({ results, worker_id: workerId });
  const bytes = Buffer.byteLength(body);
  const headers = getHeaders(session?.idToken, baseUrl);
  const report = event => {
    try { (observer || reportTransportEvent)(event); } catch { /* diagnostics only */ }
  };
  let failure = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const started = Date.now();
    let res = null;
    failure = null;
    try {
      res = await safeFetch(url, { timeoutMs: 120000, method: 'POST', headers, body });
    } catch (error) {
      failure = error;
    }
    if (!isCurrent()) {
      await discardWorkerJobResults(session, jobId, workerId, 'Signed-in account changed while extraction results were being submitted');
      throw new Error('The account changed during extraction. Results were discarded and cannot be published.');
    }
    let errBody = {};
    if (res && res.ok) return await res.json();
    if (res) {
      errBody = await res.json().catch(() => ({}));
      // A 500's cause is only in `details`; kept short so the outbox and the Desktop Agent page can still show it.
      const reason = res.status === 500 && typeof errBody.details === 'string' ? `: ${errBody.details.slice(0, 180)}` : '';
      failure = Object.assign(new Error(`${errBody.error || `Submit results failed: HTTP ${res.status}`}${reason}`), {
        status: res.status, code: errBody.code, details: errBody.details
      });
    }
    const transport = !res;
    const retryable = transport
      ? isTransientTransportError(failure)
      : isRetryableStatus(res.status) || (res.status === 409 && errBody.code === 'JOB_NOT_ACTIVE');
    if (!retryable) throw resultsFailure(failure, attempt, bytes);
    const state = await getWorkerJobStatus(session, jobId, baseUrl).catch(() => null);
    if (state === 'completed') {
      report({ event: 'worker.results.recovered', jobId, attempt, bytes, elapsedMs: Date.now() - started });
      return { success: true, recovered: true, jobId, attempts: attempt };
    }
    if (state && !RESULTS_OPEN_STATES.has(state)) throw resultsFailure(failure, attempt, bytes);
    report({
      event: 'worker.results.retry', jobId, attempt, maxAttempts, bytes, jobStatus: state,
      reason: failure.status ? `HTTP ${failure.status}${failure.code ? ` ${failure.code}` : ''}` : describeTransportFailure(failure),
      elapsedMs: Date.now() - started
    });
    if (attempt === maxAttempts) break;
    await sleep(retryDelayMs(attempt, { random }));
  }
  failure.transport = failure.status ? undefined : describeTransportFailure(failure);
  throw resultsFailure(failure, maxAttempts, bytes);
}

export async function submitJobResults(session, jobId, results, workerId = null, isCurrent = () => true, options = {}) {
  const baseUrl = await getActiveBackendUrl();
  return submitJobResultsTo(baseUrl, session, jobId, results, workerId, isCurrent, options);
}

export async function discardWorkerJobResults(session, jobId, workerId = null, reason = 'Desktop extraction was not accepted') {
  const baseUrl = await getActiveBackendUrl();
  const res = await safeFetch(`${baseUrl}/api/worker-jobs/${jobId}/discard-results`, { idempotent: true,
    method: 'POST', headers: getHeaders(session?.idToken, baseUrl),
    body: JSON.stringify({ worker_id: workerId, reason })
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody.error || `Discard results failed: HTTP ${res.status}`);
  }
  return await res.json();
}

export async function fetchBrandCatalogFromApi(session, { marketplace, sellerAccount } = {}) {
  const baseUrl = await getActiveBackendUrl();
  const query = new URLSearchParams();
  const normalizedMarketplace = String(marketplace || '').trim().toLowerCase();
  if (normalizedMarketplace === 'flipkart' || normalizedMarketplace === 'shopsy') {
    query.set('marketplace', normalizedMarketplace);
  }
  if (sellerAccount !== undefined && sellerAccount !== null) {
    query.set('seller_account', String(sellerAccount || 'default').trim() || 'default');
  }
  const suffix = query.toString();
  const res = await safeFetch(`${baseUrl}/api/rate-card/brand-fsn-catalog${suffix ? `?${suffix}` : ''}`, {
    timeoutMs: 30000,
    method: 'GET',
    headers: getHeaders(session?.idToken, baseUrl)
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody.error || `Fetch catalog failed: HTTP ${res.status}`);
  }
  return await res.json();
}

export async function detectRateChangesViaApi(session, scrapedObservations, marketplace = 'flipkart', sellerAccount = 'default') {
  const baseUrl = await getActiveBackendUrl();
  const res = await safeFetch(`${baseUrl}/api/rate-card/detect-changes`, { idempotent: true,
    timeoutMs: 30000,
    method: 'POST',
    headers: getHeaders(session?.idToken, baseUrl),
    body: JSON.stringify({ scrapedData: scrapedObservations, marketplace, seller_account: sellerAccount })
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody.error || `Detect changes failed: HTTP ${res.status}`);
  }
  return await res.json();
}

export async function reviewRatesViaApi(session, cards, sellerAccount = 'default') {
  if (!Array.isArray(cards) || cards.length === 0) throw new Error('No staged rate cards are available for PostgreSQL comparison.');
  const cardAccounts = [...new Set(cards.map(card => card.seller_account).filter(Boolean))];
  if (cardAccounts.length > 1 || (cardAccounts.length === 1 && cardAccounts[0] !== sellerAccount)) {
    throw new Error('Review one seller account at a time, matching the account on the rate cards.');
  }
  const changes = [], fingerprints = {}, missingFingerprintMarketplaces = [];
  const types = { rc_commission: 'commission', rc_fixed_fee: 'fixed_fee', rc_collection_fee: 'collection_fee', rc_reverse_shipping: 'reverse_shipping', rc_pick_pack: 'pick_pack' };
  const marketplaces = [...new Set(cards.map(c => c.marketplace))];
  for (const marketplace of marketplaces) {
    const result = await detectRateChangesViaApi(session, cards.filter(c => c.marketplace === marketplace), marketplace, sellerAccount);
    if (typeof result.fingerprint === 'string' && /^[a-f\d]{64}$/i.test(result.fingerprint)) fingerprints[marketplace] = result.fingerprint;
    else missingFingerprintMarketplaces.push(marketplace);
    if (!Array.isArray(result.diffs)) throw new Error('Backend comparison response is invalid; no rates were published.');
    for (const diff of result.diffs) {
      if (!diff || typeof diff !== 'object' || Array.isArray(diff) || !Object.prototype.hasOwnProperty.call(types, diff.table)) {
        throw new Error('Backend comparison response contains an unsupported rate table; no rates were published.');
      }
      const periodNote = diff.nextPeriodStart ? `; next scheduled period starts ${diff.nextPeriodStart}` : '';
      changes.push({ ...diff, marketplace, brand: diff.brand_name || 'General', type: types[diff.table], reason: `${diff.details || 'Rate change'}${periodNote}`,
        fulfilmentType: diff.fulfilment_type, weightSlab: (diff.newRow || diff.oldRow)?.weight_slab,
        priceMin: (diff.newRow || diff.oldRow)?.price_min, priceMax: (diff.newRow || diff.oldRow)?.price_max,
        weightMin: (diff.newRow || diff.oldRow)?.weight_min, weightMax: (diff.newRow || diff.oldRow)?.weight_max,
        effectiveDate: diff.effectiveDate || result.effectiveDate || cards[0]?.effectiveDate || new Date().toISOString().slice(0, 10),
        difference: diff.difference || '—',
        financialImpact: diff.financialImpact || (diff.anomaly ? 'cost_increase' : 'neutral'),
        recommendation: diff.recommendation || '' });
    }
  }
  return {
    changes, fingerprints,
    changesCount: changes.length,
    anomaliesCount: changes.filter(c => c.anomaly).length,
    summary: {
      added: changes.filter(c => c.changeType === 'ADDED').length,
      modified: changes.filter(c => c.changeType === 'MODIFIED').length,
      removed: changes.filter(c => c.changeType === 'REMOVED').length,
      anomalies: changes.filter(c => c.anomaly).length,
      costIncreases: changes.filter(c => c.financialImpact === 'cost_increase').length,
      costDecreases: changes.filter(c => c.financialImpact === 'cost_decrease').length
    },
    publishable: marketplaces.length > 0 && missingFingerprintMarketplaces.length === 0,
    missingFingerprintMarketplaces
  };
}

/** Only a date the marketplace documented may start a rate card version; the scrape date is never assumed. */
export function assertDocumentedEffectiveDate(value) {
  const text = String(value || '').trim();
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(text) ? new Date(`${text}T00:00:00Z`) : null;
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) {
    throw new Error('Enter the effective date the marketplace documented (YYYY-MM-DD) before publishing.');
  }
  return text;
}

export async function publishReviewedRatesViaApi(session, cards, fingerprints, sellerAccount = 'default', isCurrent = () => true, effectiveDate) {
  if (!isCurrent()) throw new Error('The signed-in account changed. Rate publication was cancelled.');
  if (session?.user?.role !== 'admin') throw new Error('An admin must approve publication.');
  const channels = [...new Set(cards.map(c => c.marketplace))];
  if (channels.length !== 1) throw new Error('Review and publish one marketplace at a time.');
  const marketplace = channels[0];
  if (!fingerprints?.[marketplace]) throw new Error('Review the current PostgreSQL comparison before publication.');
  const documentedDate = assertDocumentedEffectiveDate(effectiveDate);
  const base = await getActiveBackendUrl();
  const created = await safeFetch(`${base}/api/worker-jobs`, { method: 'POST', headers: getHeaders(session.idToken, base),
    body: JSON.stringify({ marketplace, seller_account: sellerAccount, job_type: 'RATE_CARD_SYNC',
      parameters: { verticals: cards.map(c => c.category), reviewFingerprint: fingerprints[marketplace] } }) });
  const body = await created.json();
  if (!created.ok || !body.job) throw new Error(body.error || 'Review job could not be created.');
  try {
    await submitJobResults(session, body.job.id, cards, null, isCurrent);
    if (!isCurrent()) throw new Error('The signed-in account changed before rate publication.');
  } catch (error) {
    try {
      await discardWorkerJobResults(session, body.job.id, null, 'Reviewed rate submission failed; cancel unused sync job');
    } catch (cleanupError) {
      throw new Error(`${error.message}; the unused sync job could not be cancelled: ${cleanupError.message}`);
    }
    throw error;
  }
  const result = await publishJobViaApi(session, body.job.id, documentedDate, isCurrent);
  return { updated: result.publishResult.published, changesCount: result.publishResult.diffCount,
    versionName: result.publishResult.versionName, message: result.publishResult.message };
}

export async function publishJobViaApi(session, jobId, effectiveDate, isCurrent = () => true) {
  const baseUrl = await getActiveBackendUrl();
  // Backend discovery is asynchronous: the account may have changed since the caller's last check.
  if (!isCurrent()) throw new Error('The signed-in account changed before rate publication.');
  const res = await safeFetch(`${baseUrl}/api/worker-jobs/${jobId}/publish`, {
    timeoutMs: 65000,
    method: 'POST',
    headers: getHeaders(session?.idToken, baseUrl),
    body: JSON.stringify({ effectiveDate })
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody.error || `Publish failed: HTTP ${res.status}`);
  }
  return await res.json();
}

export async function fetchLastValidatedExtractionViaApi(session, { marketplace = 'flipkart', sellerAccount = 'default', beforeDate = null } = {}) {
  const baseUrl = await getActiveBackendUrl();
  const query = new URLSearchParams({ marketplace, seller_account: sellerAccount });
  if (beforeDate) query.set('before_date', beforeDate);
  const res = await safeFetch(`${baseUrl}/api/rate-card/daily-validation/last?${query}`, {
    timeoutMs: 15000,
    headers: getHeaders(session?.idToken, baseUrl)
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody.error || `Failed to fetch last validated extraction: HTTP ${res.status}`);
  }
  const body = await res.json();
  return body.extraction || null;
}

export async function evaluateDailyValidationViaApi(session, payload = {}) {
  const baseUrl = await getActiveBackendUrl();
  const res = await safeFetch(`${baseUrl}/api/rate-card/daily-validation/evaluate`, { idempotent: true,
    timeoutMs: 30000,
    method: 'POST',
    headers: getHeaders(session?.idToken, baseUrl),
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody.error || `Daily validation evaluation failed: HTTP ${res.status}`);
  }
  const body = await res.json();
  return body.report;
}

export async function saveDailyValidationExtractionViaApi(session, record = {}) {
  const baseUrl = await getActiveBackendUrl();
  const res = await safeFetch(`${baseUrl}/api/rate-card/daily-validation/save`, {
    timeoutMs: 25000,
    method: 'POST',
    headers: getHeaders(session?.idToken, baseUrl),
    body: JSON.stringify(record)
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody.error || `Failed to save extraction record: HTTP ${res.status}`);
  }
  const body = await res.json();
  return body.saved;
}

const FLIPKART_LOGIN_CHANNELS = new Set(['flipkart', 'shopsy', 'flipkart_shopsy', 'both']);

/**
 * The saved Seller Hub login for a Flipkart-family channel (Shopsy shares the Flipkart login): the desktop's
 * configured seller account, then 'default' if it holds a login, then the first row that holds one. initDb seeds
 * an empty 'default' row on every install, so an empty 'default' is only the last fallback ("nothing saved").
 */
export function pickFlipkartLoginAccount(accounts, marketplace = 'flipkart', sellerAccount = 'default') {
  if (!FLIPKART_LOGIN_CHANNELS.has(String(marketplace || '').trim().toLowerCase())) return null;
  const flipkart = (Array.isArray(accounts) ? accounts : [])
    .filter(account => account?.is_active === true && String(account.marketplace || '').toLowerCase() === 'flipkart');
  const configured = String(sellerAccount || 'default').trim() || 'default';
  const saved = account => Boolean(String(account.login_id || '').trim()) || account.has_password === true;
  const configuredRow = configured !== 'default' && flipkart.find(account => account.account_id === configured);
  const defaultRow = flipkart.find(account => account.account_id === 'default');
  return configuredRow || (defaultRow && saved(defaultRow) ? defaultRow : null) || flipkart.find(saved) || defaultRow || null;
}

/** Login ID only; the password is fetched separately, and only when the user asks for it. */
export async function fetchSavedFlipkartLoginViaApi(session, marketplace = 'flipkart', sellerAccount = 'default') {
  const baseUrl = await getActiveBackendUrl();
  const res = await safeFetch(`${baseUrl}/api/marketplace-accounts`, { timeoutMs: 10000, headers: getHeaders(session?.idToken, baseUrl) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Saved marketplace accounts could not be loaded (HTTP ${res.status}).`);
  const account = pickFlipkartLoginAccount(body.accounts, marketplace, sellerAccount);
  if (!account) return null;
  return { id: account.id, label: account.display_name || `Flipkart (${account.account_id})`, loginId: String(account.login_id || ''), hasPassword: account.has_password === true };
}

/**
 * Marketplace account ids are BIGINT (19 digits in production), above JavaScript's safe integer
 * range, so they stay strings. Same rule as the server: a positive whole number up to the BIGINT maximum.
 */
const BIGINT_MAX = 9223372036854775807n;
export function isMarketplaceAccountId(value) {
  const text = String(value ?? '');
  return /^[1-9]\d{0,18}$/.test(text) && BigInt(text) <= BIGINT_MAX;
}

/** The server allows operators and admins only and audits every reveal (REVEAL_CREDENTIAL). */
export async function revealMarketplacePasswordViaApi(session, accountId) {
  if (!isMarketplaceAccountId(accountId)) throw new Error('Invalid marketplace account.');
  const baseUrl = await getActiveBackendUrl();
  const res = await safeFetch(`${baseUrl}/api/marketplace-accounts/${String(accountId)}/reveal`, { timeoutMs: 10000, headers: getHeaders(session?.idToken, baseUrl) });
  const body = await res.json().catch(() => ({}));
  if (res.status === 403) throw Object.assign(new Error('Only an operator or admin can see the saved password.'), { code: 'FORBIDDEN' });
  if (!res.ok) throw new Error(body.error || `The saved password could not be loaded (HTTP ${res.status}).`);
  return String(body.password || '');
}

async function agentRequest(session, path, { method = 'GET', payload } = {}) {
  const base = await getActiveBackendUrl();
  const res = await safeFetch(`${base}/api/agent${path}`, { method, idempotent: true, timeoutMs: 60000,
    headers: getHeaders(session?.idToken, base), ...(payload ? { body: JSON.stringify(payload) } : {}) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.error || `ReconCentral answered HTTP ${res.status}`), { status: res.status });
  return body;
}

/** Dates the server has no committed rate-card run for. */
export const fetchAgentGapsViaApi = (session, sellerAccount = 'default', marketplaces = ['flipkart', 'shopsy']) =>
  agentRequest(session, `/gaps?${new URLSearchParams({ seller_account: sellerAccount, marketplaces: marketplaces.join(',') })}`);

/** Records one run. Repeating the same run_key changes nothing, so it is safe to send again. */
export const reportAgentRunViaApi = (session, run) => agentRequest(session, '/runs', { method: 'POST', payload: run });

/** Stores one captured portal document. The same bytes for the same account are stored once. */
export const uploadAgentDocumentViaApi = (session, document) => agentRequest(session, '/documents', { method: 'POST', payload: document });

/** A manual run covers the whole account only with all brands, no chosen verticals and coverage not marked incomplete. */
export function isFullManualRunScope({ brand = 'all', verticals = [], coverage = null } = {}) {
  return String(brand || 'all').trim().toLowerCase() === 'all' && !(Array.isArray(verticals) && verticals.length > 0) && coverage?.complete !== false;
}

/**
 * Report one desktop run (scheduled, or manual with source 'desktop_manual') to the server: one RATE_CARD_SYNC
 * job per marketplace, then its results, or /fail so the server's monitoring alerts on a failed run.
 * Never throws: the caller only logs the returned per-marketplace summary.
 * With `retryLater` (a queued delivery) a failed send leaves the job open and returns 'retry', so the same
 * results are sent again later under the same job key instead of being reported as a failed run.
 */
export async function reportScheduledExtractionViaApi(session, { marketplaceCards = [], error = null, localDate, attempt = 1, sellerAccount = 'default', marketplaces, runStartedAt = new Date().toISOString(), source = 'desktop_schedule', scope, retryLater = false } = {}, isCurrent = () => true) {
  const manual = source === 'desktop_manual';
  const cards = Array.isArray(marketplaceCards) ? marketplaceCards : [];
  const account = String(sellerAccount || 'default').trim() || 'default';
  const targets = [...new Set(marketplaces?.length ? marketplaces : cards.length ? cards.map(card => card.marketplace) : ['flipkart', 'shopsy'])];
  // The server checks every reported run for full coverage, so a scoped manual run would raise a false failed-run alert.
  if (manual && !isFullManualRunScope(scope)) return targets.map(marketplace => ({ marketplace, jobId: null, status: 'kept_local', error: null }));
  const summary = [];
  for (const marketplace of targets) {
    const entry = { marketplace, jobId: null, status: 'skipped', error: null };
    summary.push(entry);
    if (!isCurrent()) { entry.error = 'The signed-in account changed; nothing was reported.'; continue; }
    const mpCards = error ? [] : cards.filter(card => card.marketplace === marketplace);
    try {
      const base = await getActiveBackendUrl();
      if (!isCurrent()) { entry.error = 'The signed-in account changed; nothing was reported.'; continue; }
      const created = await safeFetch(`${base}/api/worker-jobs`, { method: 'POST', headers: getHeaders(session?.idToken, base),
        body: JSON.stringify({ marketplace, seller_account: account, job_type: 'RATE_CARD_SYNC',
          // Unique per run: a schedule state that could not be saved must not reuse a key (the server refuses repeats).
          idempotency_key: `${manual ? 'manual' : 'schedule'}:${marketplace}:${account}:${localDate}:${attempt}:${runStartedAt}`,
          parameters: { source: manual ? 'desktop_manual' : 'desktop_schedule' } }) });
      const body = await created.json().catch(() => ({}));
      if (!created.ok || !body.job?.id) throw new Error(body.error || `Run report job could not be created (HTTP ${created.status}).`);
      entry.jobId = body.job.id;
      // The same delivery sent before: a job the server already closed is not sent again.
      if (body.existing && ['completed', 'failed', 'cancelled'].includes(body.job.status)) {
        entry.status = { completed: 'submitted', failed: 'failure_reported', cancelled: 'rejected_by_server' }[body.job.status];
        // Someone cancelled it on ReconCentral: that stands, but the results never went in.
        if (body.job.status === 'cancelled') entry.error = 'The job was cancelled on ReconCentral, so its results were not sent.';
        continue;
      }
      let failure = error || (mpCards.length ? null : `No rate cards were extracted for ${marketplace}.`);
      if (!failure) {
        try {
          await submitJobResults(session, entry.jobId, mpCards, null, isCurrent);
          entry.status = 'submitted';
          continue;
        } catch (submitError) {
          if (!isCurrent()) throw submitError;
          // 400: the server validated the results, rejected them and already recorded and alerted the failed run.
          if (submitError.status === 400) {
            entry.status = 'rejected_by_server';
            entry.error = submitError.message;
            continue;
          }
          if (retryLater) {
            entry.status = 'retry';
            entry.error = submitError.message;
            continue;
          }
          failure = `${manual ? 'Manual' : 'Scheduled'} results could not be submitted: ${submitError.message}`;
        }
      }
      if (!isCurrent()) throw new Error('The signed-in account changed; the failure was not reported.');
      await reportJobFailure(session, entry.jobId, String(failure).slice(0, 1000), manual ? 'MANUAL_RUN_FAILED' : 'SCHEDULED_RUN_FAILED');
      entry.status = 'failure_reported';
      entry.error = failure;
    } catch (reportError) {
      entry.status = 'error';
      entry.error = reportError.message;
      // Never leave a job this run created queued forever: no worker claims RATE_CARD_SYNC jobs.
      // A queued delivery keeps its job and finishes it on a later attempt.
      if (entry.jobId != null && !retryLater) {
        await discardWorkerJobResults(session, entry.jobId, null, `${manual ? 'Manual' : 'Scheduled'} run report incomplete: ${reportError.message}`.slice(0, 500))
          .then(() => { entry.discarded = true; })
          .catch(discardError => { entry.error = `${entry.error}; the job could not be cancelled: ${discardError.message}`; });
      }
    }
  }
  return summary;
}
