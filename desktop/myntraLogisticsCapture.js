// Myntra Logistics & Other Charges capture from the signed-in partner portal.
// Sequence proven against the live portal (2026-12-18): boot asserts the
// seller, the rate-card doc list is filtered per account store, and each PDF
// downloads through the portal's own getDownloadUrl endpoint. Fail closed on
// every mismatch: a wrong-account session, a missing store, a non-PDF body or
// a missing doc throws instead of staging partial evidence.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadEncryptedCookies, saveEncryptedCookies, getCookieVaultGeneration, getResolvedUserDataDir, captureAllCookies } from './cookieVault.js';

export const MYNTRA_PORTAL_API = 'https://partnersapi.myntrainfo.com';

// Seller IDs mirror backend MYNTRA_SELLER_IDS; a backend drift test
// (myntraLogisticsCaptureDrift.test.js) fails if the two copies diverge.
export const MYNTRA_LOGISTICS_ACCOUNTS = {
  myntra_vb: { sellerId: '10708' },
  myntra_ej: { sellerId: '45833' },
};

export function selectLogisticsDocs(docs) {
  return (Array.isArray(docs) ? docs : [])
    .filter(doc => doc?.enabled && /logistics & other charges/i.test(doc.name || ''))
    .sort((a, b) => (b.createdOn || 0) - (a.createdOn || 0))
    .slice(0, 2);
}

export function verifyBootSeller(boot, expectedSellerId) {
  const sellerId = String(boot?.session?.sellerId || '');
  if (sellerId !== String(expectedSellerId)) {
    throw new Error(`wrong_account: expected seller ${expectedSellerId}, portal session is ${sellerId || 'none'}. Sign in the ${expectedSellerId} account first.`);
  }
  const storeId = boot.session?.storeList?.[0]?.newId;
  if (!storeId) throw new Error('Portal boot session carries no store id; refusing to guess the store.');
  return { sellerId, storeId };
}

export function isPdfBytes(bytes) {
  return Boolean(bytes?.length > 5) && Buffer.from(bytes.subarray(0, 5)).toString('latin1') === '%PDF-';
}

export const sha256Hex = bytes => createHash('sha256').update(bytes).digest('hex');

async function fetchJson(fetchFn, url, headers, stage) {
  const res = await fetchFn(url, { headers });
  if (!res?.ok) throw new Error(`${stage} failed (HTTP ${res?.status || 'none'}).`);
  return res.json();
}

export async function captureMyntraLogistics({ fetchFn = fetch, headers = {}, account } = {}) {
  const expected = MYNTRA_LOGISTICS_ACCOUNTS[account];
  if (!expected) throw new Error(`Unknown Myntra logistics account "${account}".`);
  const boot = await fetchJson(fetchFn, `${MYNTRA_PORTAL_API}/api/boot/partners`, headers, 'boot');
  const { sellerId, storeId } = verifyBootSeller(boot, expected.sellerId);
  const docsBody = await fetchJson(fetchFn, `${MYNTRA_PORTAL_API}/api/partners/rate-cards/ratecard/user?storeId=${storeId}`, headers, 'rate-card docs');
  const selected = selectLogisticsDocs(docsBody?.data);
  if (selected.length < 2) throw new Error(`Expected the two latest enabled Logistics & Other Charges docs; found ${selected.length}. Refusing a partial capture.`);
  const captures = [];
  for (const doc of selected) {
    const url = `${MYNTRA_PORTAL_API}/api/file-manager/getDownloadUrl?url=${encodeURIComponent(doc.documentURL)}`;
    const res = await fetchFn(url, { headers, redirect: 'follow' });
    if (!res?.ok) throw new Error(`Logistics PDF download failed for doc ${doc.id} (HTTP ${res?.status || 'none'}).`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (!isPdfBytes(bytes)) throw new Error(`Logistics download for doc ${doc.id} is not a PDF; refusing to stage it.`);
    captures.push({
      id: doc.id, name: doc.name, description: doc.description, createdOn: doc.createdOn,
      checksum: sha256Hex(bytes), size: bytes.length, bytes,
    });
  }
  return { account, sellerId, storeId, captures };
}

export function myntraBootSellerId(boot) {
  return String(boot?.session?.sellerId || '');
}

export function isExpectedMyntraBoot(boot, expectedSellerId) {
  return myntraBootSellerId(boot) === String(expectedSellerId || '');
}

function classifyCaptureError(err) {
  const msg = String(err?.message || err);
  if (msg.startsWith('wrong_account')) return 'WRONG_ACCOUNT';
  if (/is not a PDF/.test(msg)) return 'MALFORMED_PDF';
  if (/two latest enabled/.test(msg)) return 'MISSING_DOCS';
  if (/Unknown Myntra logistics account/.test(msg)) return 'UNKNOWN_ACCOUNT';
  if (/failed \(HTTP|download failed/.test(msg)) return 'PORTAL_HTTP';
  return 'CAPTURE_FAILED';
}

/**
 * Refresh the vault snapshot from the account's persistent browser profile
 * (the Flipkart pattern: the profile stays signed in, so an expired vault
 * snapshot can be re-saved from the live browser without re-typing the
 * password). Returns the fresh cookies, or null when the profile holds no
 * session for the expected seller. Never prints cookie values.
 */
export async function refreshMyntraCookiesFromProfile({ account, cookiesPath, launchBrowser } = {}) {
  const expected = MYNTRA_LOGISTICS_ACCOUNTS[account];
  if (!expected || !cookiesPath) return null;
  // Capture the vault generation before the long profile check: if the
  // vault changes meanwhile (e.g. a fresh sign-in), the save below fails
  // on generation mismatch instead of clobbering the newer snapshot.
  const vaultGeneration = getCookieVaultGeneration(cookiesPath);
  const profileDir = path.join(getResolvedUserDataDir(), 'browser-profiles', account);
  const launch = launchBrowser || (async () => {
    const [{ getBrowserRuntime, requireChromeExecutable }, { acquireBrowserProfileOwnership, registerBrowserProfileProcess }] = await Promise.all([
      import('./browserRuntime.js'), import('./browserProfileOwnership.js'),
    ]);
    const puppeteer = getBrowserRuntime();
    const release = await acquireBrowserProfileOwnership(profileDir);
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    let browser;
    try {
      browser = await puppeteer.launch({
        executablePath: requireChromeExecutable(), headless: 'new', userDataDir: profileDir,
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
      });
    } catch (err) { await release().catch(() => {}); throw err; }
    registerBrowserProfileProcess(release, browser);
    return { browser, release };
  });
  let browser, release;
  try {
    ({ browser, release } = await launch());
    const page = await browser.newPage();
    await page.goto('https://partnerportal.myntra.com/', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    const deadline = Date.now() + 30000;
    let matched = false;
    while (!matched && Date.now() < deadline) {
      try {
        matched = await page.evaluate(async (api, exp) => {
          try {
            const res = await fetch(`${api}/api/boot/partners`, { credentials: 'include', signal: AbortSignal.timeout(10000) });
            if (!res.ok) return false;
            const boot = await res.json();
            return String(boot?.session?.sellerId || '') === exp;
          } catch { return false; }
        }, MYNTRA_PORTAL_API, expected.sellerId);
      } catch { matched = false; }
      if (!matched) await new Promise(r => setTimeout(r, 1000));
    }
    if (!matched) {
      console.warn(`[myntra-refresh] ${account}: signed-in profile session did not match seller ${expected.sellerId} within 30s (url: ${page.url()}).`);
      return null;
    }
    const cookies = await captureSettledCookies(page);
    saveEncryptedCookies(cookiesPath, cookies, { expectedGeneration: vaultGeneration });
    return cookies;
  } catch (err) {
    console.warn(`[myntra-refresh] ${account}: ${String(err?.message || err).slice(0, 200)}`);
    return null;
  } finally {
    await browser?.close().catch(() => {});
    await release?.().catch(() => {});
  }
}

/**
 * Stage one account's logistics capture for review: load the encrypted
 * cookie vault snapshot, capture through the portal APIs, verify, and write
 * the PDFs + comparison report (0600) under stagingDir. Expected failures
 * return {success:false, code, error} and write nothing; cookie values and
 * signed download URLs are never logged or returned.
 */
export async function stageMyntraLogisticsCapture({
  account, cookiesPath, stagingDir,
  loadCookies = p => loadEncryptedCookies(p),
  fetchFn = fetch, onProgress = () => {}, now = () => new Date(),
  refreshCookies = null,
} = {}) {
  if (!MYNTRA_LOGISTICS_ACCOUNTS[account]) {
    return { success: false, code: 'UNKNOWN_ACCOUNT', error: `Unknown Myntra logistics account "${account}".` };
  }
  let cookies = [];
  try { cookies = loadCookies(cookiesPath) || []; } catch { cookies = []; }
  const buildHeader = cs => cs
    .filter(c => String(c.domain || '').includes('myntra'))
    .map(c => `${c.name}=${c.value}`)
    .join('; ');
  const failed = err => ({ success: false, code: classifyCaptureError(err), error: String(err?.message || err) });
  const tryRefresh = async () => {
    if (!refreshCookies) return null;
    onProgress(`Saved Myntra sign-in for ${account} is not an active portal session; refreshing cookies from the signed-in browser profile...`);
    const fresh = await refreshCookies(account).catch(() => null);
    return fresh?.length ? buildHeader(fresh) : null;
  };
  let header = buildHeader(cookies);
  if (!header) {
    header = await tryRefresh();
    if (!header) {
      return {
        success: false, code: 'SIGNIN_REQUIRED',
        error: `No saved Myntra sign-in for ${account}. Use the ${account} 2FA Login button and complete sign-in manually, then run again.`,
      };
    }
  }
  let captured;
  try {
    captured = await captureMyntraLogistics({ fetchFn, headers: { Cookie: header }, account });
  } catch (err) {
    // Expired vault snapshot but possibly live profile session: refresh
    // once from the browser profile and retry. A wrong-seller session
    // (portal session is another id) never refreshes.
    const refreshed = /portal session is none/.test(String(err?.message || '')) ? await tryRefresh() : null;
    if (!refreshed) return failed(err);
    try {
      captured = await captureMyntraLogistics({ fetchFn, headers: { Cookie: refreshed }, account });
    } catch (retryErr) { return failed(retryErr); }
  }
  const { sellerId, storeId, captures } = captured;
  onProgress(`Verified Myntra logistics session for ${account}: seller ${sellerId}, store ${storeId}.`);
  const reportName = `myntra-logistics-${account}-last.json`;
  const reportPath = path.join(stagingDir, reportName);
  let previous = [];
  try { previous = JSON.parse(fs.readFileSync(reportPath, 'utf8'))?.captures || []; } catch {}
  fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
  for (const c of captures) {
    fs.writeFileSync(path.join(stagingDir, `myntra-${account}-${c.id}.pdf`), c.bytes, { mode: 0o600 });
    onProgress(`Staged logistics PDF doc ${c.id} (${c.size} bytes, sha256 ${c.checksum.slice(0, 12)}…).`);
  }
  const comparisons = compareCaptures(captures, previous);
  for (const c of comparisons) onProgress(`Doc ${c.id}: ${c.status}.`);
  const report = {
    account, sellerId, storeId, capturedAt: now().toISOString(),
    captures: captures.map(({ bytes, ...rest }) => rest), comparisons,
  };
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), { mode: 0o600 });
  const files = [...captures.map(c => path.join(stagingDir, `myntra-${account}-${c.id}.pdf`)), reportPath];
  return { success: true, account, sellerId, storeId, reportPath, comparisons, captures: report.captures, files };
}

// Boot detection can fire while the login redirect is still setting the
// partnersapi session cookie; an immediate snapshot then misses every auth
// cookie (VB acceptance 2026-12-18 saved 5 analytics-only cookies and the
// capture failed WRONG_ACCOUNT). page.cookies() also filters to the page
// URL, hiding host-only partnersapi cookies, so read all cookies via CDP
// Network.getAllCookies and poll until the session cookie appears.
export async function captureSettledCookies(page, { attempts = 10, delayMs = 2000, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  const read = () => captureAllCookies(page);
  let cookies = await read();
  for (let i = 0; i < attempts && !cookies.some(c => c.name === 'session'); i++) {
    await sleep(delayMs);
    cookies = await read();
  }
  if (!cookies.some(c => c.name === 'session')) {
    throw new Error('Sign-in detected but the Myntra session cookie never appeared; refusing to save an incomplete session. Complete sign-in again and retry.');
  }
  return cookies;
}

// Callers that must discard a just-staged capture (account changed
// mid-run) remove its files before reporting the discard; the previous
// report is already overwritten, so the next run compares as new.
export function removeStagedCapture(files) {
  for (const f of files || []) {
    try { fs.rmSync(f, { force: true }); } catch {}
  }
}

// Daily data verification: classify each captured doc against the previous
// staged report by sha256. Unchanged means no re-seed is needed; changed/new
// means the card was republished and must be parsed and reviewed.
export function compareCaptures(current, previous) {
  const prev = new Map((Array.isArray(previous) ? previous : []).map(c => [String(c.id), c.checksum]));
  return (Array.isArray(current) ? current : []).map(c => ({
    id: c.id,
    checksum: c.checksum,
    status: !prev.has(String(c.id)) ? 'new' : (prev.get(String(c.id)) === c.checksum ? 'unchanged' : 'changed'),
  }));
}
