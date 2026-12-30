import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';
import { 
  decodeJwtPayload, 
  extractRoleFromToken, 
  isAuthorizedDesktopRole, 
  isAuthorizedMutationRole,
  validateDesktopTokenRole, 
  validateTokenRoleMatchesDatabase,
  filterRateCardsByChannel, 
  saveEncryptedCookies,
  captureAllCookies,
  loadEncryptedCookies,
  deleteEncryptedCookies,
  getCookieVaultGeneration,
  clearEncryptedCookieSnapshotsAsync,
  decryptMarketplaceCredential,
  AUTHORIZED_ROLES, 
  FIREBASE_ROLE_CLAIM 
} from './authValidation.js';
import { verifyDesktopTokenAuthorization } from './authValidation.js';
import { focusBrowserPage, getBrowserRuntime, requireChromeExecutable, withBrowserTask } from './browserRuntime.js';
import { createSessionAccess, publicSession } from './sessionAccess.js';
import { beginStagedRateReview, createStagedExtractionState, isCurrentStagedRateReview, normalizeScrapedCards, resolveSellerAccountForRateCards, selectStagedCards, stageRateReviewIfCurrent } from './scrapeResults.js';
import { isDesktopReachableDbUrl, sanitizeSavedDbUrl, selectDesktopDatabaseUrlForSession, storedDatabaseUrlForRole } from './dbUrlGuard.js';
import { closeDesktopPool, setDesktopDatabaseAccess } from './db.js';
import { createStructuredLogger } from './structuredLogger.js';
import { captureScrapeFailure } from './scrapeDiagnostics.js';
import { scrapeFlipkartRateCards } from './portalScraper.js';
import { stageMyntraLogisticsCapture, removeStagedCapture, captureSettledCookies, refreshMyntraCookiesFromProfile } from './myntraLogisticsCapture.js';
import { readSellerHubProfileState, writeSellerHubProfileState } from './portalProfileState.js';
import { invokeProgressSafely } from './safeProgress.js';
import { createWorkerEngine } from './workerEngine.js';
import { isPermanentScrapeError, permanentScrapeError } from './scrapeErrors.js';
import { portalPartition, isFlipkartAuthenticated, FLIPKART_MANUAL_LOGIN_URL } from './portalSession.js';
import { waitForFlipkartAuthenticatedPage } from './portalLoginWaiter.js';
import { createEmbeddedPage, createEmbeddedRuntime, DEFAULT_EDGE_USER_AGENT } from './embeddedBrowser.js';
import { createManualLoginWindowManager, normalizeElectronSessionCookies } from './manualLoginWindow.js';
import { createExternalBrowserSession, releaseOnClose } from './externalBrowserSession.js';
import { closeOtherPages } from './browserTabGuard.js';
import { withBrowserProfileOwnership } from './browserProfileOwnership.js';
import { blockingUncoveredCategoriesForMarketplace, describeCoverageBlockers, hasKnownMarketplaceFsnCoverage, missingFsnCategoriesForMarketplace, uncoveredCategoriesForMarketplace, resolveFsnBackedScrapeVerticals, resolveScrapeVerticals } from './fsnPlan.js';
import { persistDesktopUserDataDirChoice, resolveFlipkartBrowserProfileDir } from './userDataPaths.js';
import {
  getActiveBackendUrl,
  getCandidateServers,
  fetchConfiguredVerticals,
  registerWorkerWithBackend,
  sendWorkerHeartbeat,
  claimNextWorkerJob,
  releaseClaimedWorkerJob,
  reportJobProgress,
  reportJobFailure,
  submitJobResults,
  fetchBrandCatalogFromApi,
  detectRateChangesViaApi,
  publishJobViaApi,
  reviewRatesViaApi, publishReviewedRatesViaApi,
  reportScheduledExtractionViaApi,
  fetchAgentGapsViaApi, reportAgentRunViaApi, uploadAgentDocumentViaApi,
  fetchSavedFlipkartLoginViaApi, revealMarketplacePasswordViaApi,
  isFullManualRunScope
} from './workerClient.js';
import { createAgentRunner } from './agentRunner.js';
import { ACCOUNT_IDS, isMyntraSignInError, isSellerHubSignInError } from './agentState.js';
import { createLoginHelper, nextLoginHelperStep } from './loginHelperWindow.js';
import { isScheduleDue, isValidScheduleTime, localDateKey, migrateScheduleTime, nextScheduledTime, recordScheduleAttempt, SCHEDULE_RETRY_MS } from './scheduleDue.js';
import {
  getStagingDb,
  saveStagedJob,
  saveStagedObservations,
  getStagedObservations,
  markStagedJobStatus,
  clearStagedJob,
  stageReview, recoverReview, supersedeReviews
} from './localStaging.js';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const { app, BrowserWindow, ipcMain, dialog, Notification, shell, safeStorage, session: electronSession, Tray, Menu, nativeImage, powerMonitor, clipboard, screen } = require('electron');
const fs = require('fs');
const fsp = require('fs').promises;
const { Pool } = require('pg');

const sellerPortalCredentialEnvName = /^FK_(?:ID|PASSWORD)$/i;
for (const envName of Object.keys(process.env)) {
  if (sellerPortalCredentialEnvName.test(envName)) delete process.env[envName];
}

let mainWindow = null;
const smokeOutput = process.argv.find(arg => arg.startsWith('--ratecard-smoke-test='))?.slice('--ratecard-smoke-test='.length);
const userDataOverride = process.env.RECONCENTRAL_USER_DATA || process.env.RECON_USER_DATA_DIR;
if (smokeOutput) {
  const profile = path.resolve(`${smokeOutput}.profile`);
  fs.mkdirSync(profile, { recursive: true });
  app.setPath('userData', profile);
} else {
  app.setPath('userData', persistDesktopUserDataDirChoice());
}
const stagedExtraction = createStagedExtractionState();
import { backfillAsOfDate, backfillSummary, loadBackfillState, markBackfillRunning, nextBackfillItem, recoverInterruptedBackfill, recordBackfillResult, saveBackfillState, snapshotFingerprint, startBackfill, takeBackfillRequest, applyRefusals } from './historicalBackfill.js';
import { setWorkerTransportObserver } from './workerTransport.js';
import { restoreCookiesOnLivePage } from './cookieRestore.js';
import { readSellerHubSessionReport, writeSellerHubSessionReport } from './sellerHubSessionReport.js';
const USER_DATA_DIR = app.getPath('userData');
process.env.RECON_USER_DATA_DIR = USER_DATA_DIR;
const FLIPKART_BROWSER_PROFILE_DIR = resolveFlipkartBrowserProfileDir({
  userDataDir: USER_DATA_DIR,
  allowLegacyProfile: !smokeOutput && !userDataOverride
});
process.env.RECON_FLIPKART_PROFILE_DIR = FLIPKART_BROWSER_PROFILE_DIR;
const CONFIG_FILE = path.join(USER_DATA_DIR, 'worker-config.json');
const SESSION_FILE = path.join(USER_DATA_DIR, 'auth-session.json');
const COOKIES_PATH = path.join(USER_DATA_DIR, 'cookies.json');
process.env.RECON_COOKIES_PATH = COOKIES_PATH;

// The heartbeat reports the session as the web app shows it: states, cookie names and expiries, backfill counts.
function sellerHubHeartbeatMetadata() {
  const state = loadBackfillState(USER_DATA_DIR);
  const nextRunAt = nextScheduledTime(loadConfig(), new Date());
  return {
    sellerHub: { ...(readSellerHubSessionReport(USER_DATA_DIR) || {}), backfill: state ? backfillSummary(state) : null },
    agent: agent.summary({ nextRunAt: nextRunAt ? nextRunAt.toISOString() : null, version: app.getVersion() })
  };
}
const STAGING_DIR = path.join(USER_DATA_DIR, 'staging');
const DIAGNOSTICS_DIR = path.join(STAGING_DIR, 'diagnostics');
const desktopLogger = createStructuredLogger(DIAGNOSTICS_DIR);
setWorkerTransportObserver(event => desktopLogger.warn(event.event, 'A worker API call was retried after a transient network failure.', event));
desktopLogger.installConsoleBridge();
desktopLogger.info('app.started', 'Desktop worker started.', { version: app.getVersion(), platform: process.platform });
// An unattended worker logs a stray failure and keeps running instead of stopping on an error dialog.
process.on('uncaughtException', error => desktopLogger.error('app.uncaught_exception', error, {}));
process.on('unhandledRejection', reason => desktopLogger.error('app.unhandled_rejection', reason instanceof Error ? reason : new Error(String(reason)), {}));

const agent = createAgentRunner({
  dir: USER_DATA_DIR,
  api: {
    reportRuns: reportScheduledExtractionViaApi,
    reportRun: reportAgentRunViaApi,
    uploadDocument: uploadAgentDocumentViaApi,
    fetchGaps: fetchAgentGapsViaApi
  },
  authorize: () => authorizeSession(),
  workerId: () => WORKER_ID,
  log: (level, event, context) => (desktopLogger[level] || desktopLogger.info)(event, event, context),
  onSignInChange: handleSignInChange,
  onDelivered: entry => {
    // A scheduled day counts as done once the server has the run.
    if (entry.kind !== 'rate_card_run' || entry.payload.source !== 'desktop_schedule' || entry.payload.error || agent.rejectionOf(entry.id)) return;
    saveConfig({ ...loadConfig(), lastScheduledRunDate: entry.payload.localDate });
  }
});

// Sign-out of one account pauses only that account. It is shown in the app, the tray, a system
// notification and, through the heartbeat and run log, on the web dashboard.
function handleSignInChange({ account, label, signedIn }) {
  const waiting = agent.signInRequired();
  tray?.setToolTip(waiting.length ? `Sign-in needed: ${waiting.map(item => item.label).join(', ')}` : 'ReconCentral RateCard Worker');
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('agent-status', { signInRequired: waiting });
  if (signedIn) {
    // The paused work (today's run, then the missed dates) starts now instead of at its next slot.
    lastScheduleAttemptAt = 0;
    // Today's tries spent while signed out must not hold back the run for the renewed Seller Hub sign-in.
    const config = loadConfig();
    if (account === 'flipkart_shopsy' && config.scheduleState?.lastResult === 'failed') saveConfig({ ...config, scheduleState: null });
    setTimeout(runScheduleCheck, 5000);
    return;
  }
  if (Notification.isSupported()) {
    const notification = new Notification({
      title: `${label}: sign-in needed`,
      body: 'Scheduled work for this account is paused. Open ReconCentral and sign in; it resumes and recovers the missed dates.'
    });
    notification.on('click', showMainWindow);
    notification.show();
  }
}

const hasSavedSignIn = account => fs.existsSync(getMarketplaceCookiesPath(account))
  || fs.existsSync(getMarketplaceBrowserProfilePath(account));

function persistReview(cards, session, coverage = null) {
  const id = `review-${Date.now()}-${require('crypto').randomUUID()}`;
  stageReview(getStagingDb(USER_DATA_DIR), id, session.user.firebase_uid, cards[0].marketplace, cards,
    { coverage, seller_account: cards[0].seller_account || 'default' });
  stagedExtraction.cards = cards;
  stagedExtraction.coverage = coverage;
  stagedExtraction.invalidateReview();
}

const FIREBASE_API_KEY = process.env.VITE_FIREBASE_API_KEY || 'AIzaSyD3FSzQXK7MACZOJR9tz_N7tnQ40QLMchs';

async function authenticateWithFirebase(email, password) {
  const url = `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${FIREBASE_API_KEY}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true })
  });
  const data = await response.json();
  if (!response.ok) {
    const errorMsg = data?.error?.message || 'Authentication failed';
    throw new Error(errorMsg);
  }
  return data;
}

async function exchangeFirebaseCustomToken(customToken) {
  if (!customToken) return null;
  const url = `https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${FIREBASE_API_KEY}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: customToken, returnSecureToken: true })
  });
  if (response.ok) {
    const data = await response.json();
    return {
      idToken: data.idToken,
      refreshToken: data.refreshToken
    };
  }
  return null;
}

async function refreshFirebaseIdToken(refreshToken) {
  if (!refreshToken) return null;
  const url = `https://securetoken.googleapis.com/v1/token?key=${FIREBASE_API_KEY}`;
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(10000),
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(refreshToken)}`
    });
    if (response.ok) {
      const data = await response.json();
      return {
        idToken: data.id_token || data.access_token,
        // Keep the current refresh token when Google omits a rotation;
        // dropping it would strand the session at the next token expiry.
        refreshToken: data.refresh_token || refreshToken
      };
    }
  } catch {}
  return null;
}

function loadAuthSession() {
  try {
    if (fs.existsSync(SESSION_FILE)) {
      const raw = fs.readFileSync(SESSION_FILE, 'utf8');
      const stored = JSON.parse(raw);
      const session = stored.encrypted ? JSON.parse(safeStorage.decryptString(Buffer.from(stored.encrypted, 'base64'))) : stored;
      if (session && session.user && session.authenticated) {
        return session;
      }
    }
  } catch (err) {
    console.error('Failed to read auth session:', err);
  }
  return { authenticated: false, user: null };
}

function saveAuthSession(sessionData) {
  try {
    fs.mkdirSync(USER_DATA_DIR, { recursive: true });
    if (!safeStorage.isEncryptionAvailable()) throw new Error('OS credential encryption is unavailable. Authorization was not saved.');
    const encrypted = safeStorage.encryptString(JSON.stringify(sessionData)).toString('base64');
    fs.writeFileSync(SESSION_FILE, JSON.stringify({ encrypted }), { mode: 0o600 });
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// Staged extractions belong to the session that produced them. Any sign-out or
// sign-in drops them, and bumping the generation stops an in-flight scrape from
// staging results for a different account.
function clearAuthSession() {
  stagedExtraction.resetForAuthChange();
  try {
    if (fs.existsSync(SESSION_FILE)) {
      fs.unlinkSync(SESSION_FILE);
    }
    // Marketplace sign-ins are independent of the ReconCentral account: keep the snapshots of the
    // accounts the agent works on. Reset Cookies is the explicit action that clears one of them.
    const cookiesDir = path.join(USER_DATA_DIR, 'cookies');
    const keptSnapshots = ACCOUNT_IDS.map(getMarketplaceCookiesPath);
    if (fs.existsSync(cookiesDir)) {
      for (const name of fs.readdirSync(cookiesDir)) {
        const file = path.join(cookiesDir, name);
        if (!keptSnapshots.includes(file)) {
          try { fs.unlinkSync(file); } catch {}
        }
      }
    }
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// Default Configuration with Flipkart & Shopsy Verticals and Brands
// NOTE: Database credentials are never hardcoded in the installer bundle.
// They are securely provisioned over TLS upon successful Firebase authentication & role verification.
const CANDIDATE_API_SERVERS = getCandidateServers();

const SUPPORTED_MARKETPLACES = [
  {
    id: 'flipkart_shopsy',
    name: 'Flipkart & Shopsy',
    marketplace: 'flipkart',
    portalUrl: 'https://seller.flipkart.com',
    loginUrl: 'https://seller.flipkart.com/',
    dashboardUrl: 'https://seller.flipkart.com/index.html#dashboard/home-page',
    rateCardUrl: 'https://seller.flipkart.com/index.html#dashboard/payments/rate-card',
    defaultAccount: 'Vbexports@outlook.com',
    hasScraper: true,
    description: 'Flipkart Seller Hub fee tiers (Commission, Fixed, Collection, Reverse Shipping)'
  },
  {
    id: 'myntra_vb',
    name: 'Myntra (VB Exports - 10708)',
    marketplace: 'myntra',
    account_id: 'myntra_vb',
    sellerId: '10708',
    portalUrl: 'https://partnerportal.myntra.com',
    loginUrl: 'https://partnerportal.myntra.com/',
    dashboardUrl: 'https://partnerportal.myntra.com/dashboard',
    rateCardUrl: 'https://partnerportal.myntra.com/rate-card',
    defaultAccount: 'returnorders@vbexports.co.in',
    hasScraper: true,
    description: 'Myntra Partner Portal for VB Exports (Seller ID 10708) — 2FA sign-in, then Run Extraction stages the Charges & Policies logistics PDFs for review + seed'
  },
  {
    id: 'myntra_ej',
    name: 'Myntra (Ethnic Junction - 45833)',
    marketplace: 'myntra',
    account_id: 'myntra_ej',
    sellerId: '45833',
    portalUrl: 'https://partnerportal.myntra.com',
    loginUrl: 'https://partnerportal.myntra.com/',
    dashboardUrl: 'https://partnerportal.myntra.com/dashboard',
    rateCardUrl: 'https://partnerportal.myntra.com/rate-card',
    defaultAccount: 'listings2@vbexports.co.in',
    hasScraper: true,
    description: 'Myntra Partner Portal for Ethnic Junction (Seller ID 45833) — 2FA sign-in, then Run Extraction stages the Charges & Policies logistics PDFs for review + seed'
  },
  {
    id: 'meesho',
    name: 'Meesho Supplier Panel',
    marketplace: 'meesho',
    account_id: 'meesho',
    portalUrl: 'https://supplier.meesho.com',
    loginUrl: 'https://supplier.meesho.com/panel/v2/new/login',
    dashboardUrl: 'https://supplier.meesho.com/panel/v2/new/home',
    rateCardUrl: 'https://supplier.meesho.com/panel/v2/new/growth/rate-card',
    defaultAccount: 'returnorders@vbexports.co.in',
    hasScraper: false,
    description: 'Meesho Supplier Panel — 2FA Session Linked (Rate card scraping scheduled for Phase 2)'
  },
  {
    id: 'amazon',
    name: 'Amazon Seller Central',
    marketplace: 'amazon',
    account_id: 'amazon',
    portalUrl: 'https://sellercentral.amazon.in/',
    loginUrl: 'https://sellercentral.amazon.in/',
    dashboardUrl: 'https://sellercentral.amazon.in/',
    rateCardUrl: 'https://sellercentral.amazon.in/help/hub/reference/G200336920',
    defaultAccount: 'returnorders@vbexports.co.in',
    hasScraper: false,
    description: 'Amazon IN Seller Central'
  },
  {
    id: 'ajio',
    name: 'Reliance Retail (AJIO)',
    marketplace: 'ajio',
    account_id: 'ajio',
    portalUrl: 'https://supplier.ajio.com/',
    loginUrl: 'https://supplier.ajio.com/',
    dashboardUrl: 'https://supplier.ajio.com/',
    rateCardUrl: 'https://supplier.ajio.com/',
    defaultAccount: 'returnorders@vbexports.co.in',
    hasScraper: false,
    description: 'Reliance Retail (AJIO) Supplier Hub'
  },
  {
    id: 'cocoblu',
    name: 'Cocoblu Retails',
    marketplace: 'cocoblu',
    account_id: 'cocoblu',
    portalUrl: 'https://cocoblu.biz/',
    loginUrl: 'https://cocoblu.biz/',
    dashboardUrl: 'https://cocoblu.biz/',
    rateCardUrl: 'https://cocoblu.biz/',
    defaultAccount: 'returnorders@vbexports.co.in',
    hasScraper: false,
    description: 'Cocoblu Retails Portal'
  },
  {
    id: 'shopify',
    name: 'Shopify Admin',
    marketplace: 'shopify',
    account_id: 'shopify',
    portalUrl: 'https://admin.shopify.com/',
    loginUrl: 'https://admin.shopify.com/',
    dashboardUrl: 'https://admin.shopify.com/',
    rateCardUrl: 'https://admin.shopify.com/',
    defaultAccount: 'returnorders@vbexports.co.in',
    hasScraper: false,
    description: 'Shopify Admin Center'
  }
];

function getMarketplaceCookiesPath(marketplace = 'flipkart_shopsy') {
  if (['flipkart','shopsy','both','flipkart_shopsy'].includes(marketplace)) marketplace = 'flipkart_shopsy';
  const safeId = String(marketplace).toLowerCase().replace(/[^a-z0-9_]/g, '_');
  const dir = path.join(USER_DATA_DIR, 'cookies');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `cookies_${safeId}.json`);
}

function loadMarketplaceCookieSnapshot(filePath, marketplace, operation) {
  return loadEncryptedCookies(filePath, {
    onInvalidRecords: discardedRecords => desktopLogger.warn(
      'portal.cookies.invalid_records_skipped',
      'Ignored malformed saved cookie records before restoring the marketplace session.',
      { marketplace, operation, sourceFile: path.basename(filePath), discardedRecords }
    )
  });
}

function getMarketplaceBrowserProfilePath(marketplace = 'flipkart_shopsy') {
  const normalized = ['flipkart', 'shopsy', 'both', 'flipkart_shopsy'].includes(marketplace)
    ? 'flipkart_shopsy'
    : String(marketplace).toLowerCase().replace(/[^a-z0-9_]/g, '_');
  if (normalized === 'flipkart_shopsy') return FLIPKART_BROWSER_PROFILE_DIR;
  return path.join(USER_DATA_DIR, 'browser-profiles', normalized);
}

const DEFAULT_CONFIG = {
  marketplace: 'flipkart_shopsy', // 'flipkart_shopsy', 'myntra_vb', 'myntra_ej', 'meesho'
  email: 'Vbexports@outlook.com',
  apiServerUrl: process.env.API_SERVER_URL || 'https://payments.youthnic.shop',
  databaseUrl: process.env.DATABASE_URL || '',
  // Role that provisioned databaseUrl. An analyst-provisioned URL is bound to
  // a read-only principal and must never be reused by privileged sessions.
  databaseUrlRole: '',
  scheduledHour: 12, // 12:00 PM (noon, local time)
  scheduledMinute: 0,
  scheduleEnabled: true,
  startAtLogin: true,
  runInBackground: true,
  notificationEmail: 'payments@youthnic.shop',
  selectedBrands: ['Ethnic Junction', 'Youthnic', 'Sangria', 'Divastri', 'General'],
  // Category scope is discovered from the authenticated backend at run time.
  selectedVerticals: [],
  accounts: {
    flipkart_shopsy: { email: 'Vbexports@outlook.com', portalUrl: 'https://seller.flipkart.com' },
    myntra_vb: { email: 'returnorders@vbexports.co.in', sellerId: '10708', portalUrl: 'https://partnerportal.myntra.com' },
    myntra_ej: { email: 'listings2@vbexports.co.in', sellerId: '45833', portalUrl: 'https://partnerportal.myntra.com' },
    meesho: { email: 'returnorders@vbexports.co.in', portalUrl: 'https://supplier.meesho.com' }
  }
};

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const raw = fs.readFileSync(CONFIG_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      const hasLegacySellerPassword = Object.prototype.hasOwnProperty.call(parsed, 'password');
      delete parsed.password;
      // Auto-heal old typo in apiServerUrl
      if (parsed.apiServerUrl && parsed.apiServerUrl.includes('payment.youthnic.shop')) {
        parsed.apiServerUrl = parsed.apiServerUrl.replace('payment.youthnic.shop', 'payments.youthnic.shop');
      }
      // Drop container-internal database URLs provisioned by old server builds (e.g. postgres:5432)
      if (parsed.databaseUrl) {
        parsed.databaseUrl = sanitizeSavedDbUrl(parsed.databaseUrl);
      }
      // The environment-derived default is sanitized too: a container-internal
      // DATABASE_URL (postgres:5432) must never reach the pool logic, even
      // when the config file is missing or predates the databaseUrl key.
      const effectiveDatabaseUrl = ('databaseUrl' in parsed && parsed.databaseUrl)
        ? parsed.databaseUrl
        : sanitizeSavedDbUrl(DEFAULT_CONFIG.databaseUrl);
      const scheduled = migrateScheduleTime(parsed);
      const config = {
        ...DEFAULT_CONFIG,
        ...scheduled,
        databaseUrl: effectiveDatabaseUrl,
        accounts: { ...DEFAULT_CONFIG.accounts, ...(scheduled.accounts || {}) }
      };
      if (hasLegacySellerPassword && !saveConfig(config).success) {
        desktopLogger.warn('config.legacy_seller_password_scrub_failed', 'Could not remove the unused Seller Hub password from the local configuration file.');
      }
      if (scheduled !== parsed && !saveConfig(config).success) {
        desktopLogger.warn('config.schedule_migration_failed', 'The daily schedule moved to 12:00 but could not be saved; it will be migrated again at the next start.');
      }
      return config;
    }
  } catch (err) {
    console.error('Failed to read config:', err);
  }
  return { ...DEFAULT_CONFIG, databaseUrl: sanitizeSavedDbUrl(DEFAULT_CONFIG.databaseUrl) };
}

function saveConfig(config) {
  try {
    fs.mkdirSync(USER_DATA_DIR, { recursive: true, mode: 0o700 });
    const safeConfig = { ...config };
    delete safeConfig.password;
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(safeConfig, null, 2), { mode: 0o600 });
    try { fs.chmodSync(CONFIG_FILE, 0o600); } catch {}
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// ── Background presence: single instance, tray, start at login ─────────────
let isQuitting = false;
let tray = null;

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createTray() {
  if (tray || smokeOutput) return;
  try {
    tray = new Tray(nativeImage.createFromPath(path.join(__dirname, 'ui/icon.png')).resize({ width: 16, height: 16 }));
    tray.setToolTip('ReconCentral RateCard Worker');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open', click: showMainWindow },
      { label: 'Quit', click: () => { isQuitting = true; app.quit(); } }
    ]));
    tray.on('click', showMainWindow);
  } catch (err) {
    tray = null;
    desktopLogger.warn('app.tray_unavailable', `System tray icon could not be created: ${err.message}`);
  }
}

const desktopEntryQuote = value => `"${String(value).replace(/["`$\\]/g, '\\$&')}"`;

function applyStartAtLogin(config) {
  if (!app.isPackaged || smokeOutput) return;
  const openAtLogin = config?.startAtLogin !== false;
  try {
    if (process.platform === 'win32' || process.platform === 'darwin') {
      app.setLoginItemSettings({ openAtLogin, args: ['--hidden'] });
    } else if (process.platform === 'linux' && process.env.APPIMAGE) {
      const dir = path.join(process.env.XDG_CONFIG_HOME || path.join(app.getPath('home'), '.config'), 'autostart');
      const file = path.join(dir, 'reconcentral-ratecard-worker.desktop');
      if (openAtLogin) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(file, ['[Desktop Entry]', 'Type=Application', 'Name=ReconCentral RateCard Worker',
          `Exec=${desktopEntryQuote(process.env.APPIMAGE)} --hidden`, 'X-GNOME-Autostart-enabled=true', ''].join('\n'));
      } else {
        fs.rmSync(file, { force: true });
      }
    }
  } catch (err) {
    desktopLogger.warn('app.login_item_failed', `Start-at-login setting could not be applied: ${err.message}`);
  }
}

function createWindow({ hidden = false } = {}) {
  mainWindow = new BrowserWindow({
    show: !hidden,
    width: 1360,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#0f172a',
    title: 'ReconCentral Multi-Marketplace RateCard Automation & Scraper Worker',
    icon: path.join(__dirname, 'ui/icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    }
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  mainWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());
  mainWindow.loadFile(path.join(__dirname, 'ui/index.html'));

  // Closing the window keeps the scheduler running in the tray unless the user opted out.
  mainWindow.on('close', event => {
    if (isQuitting) return;
    if (loadConfig().runInBackground === false) {
      // The user opted out of background running: closing the window ends the app (and its
      // scheduler) on every platform, including macOS where closing a window normally keeps it alive.
      if (process.platform === 'darwin') setImmediate(() => app.quit());
      return;
    }
    if (!tray) return;
    event.preventDefault();
    mainWindow.hide();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    loginHelper.close(); // an open pop-up must not keep the app alive after its window closed
  });

  let lastFocusCheck = 0;
  mainWindow.on('focus', () => {
    const now = Date.now();
    if (now - lastFocusCheck > 15 * 60 * 1000) {
      lastFocusCheck = now;
      checkForAppUpdate(false);
    }
  });
}

// ── Auto-Update (GitHub Releases feed) ───────────────────────────────────────
// Keeps the installed desktop app on the latest published release: it checks
// shortly after launch and every 6 hours, then notifies through an in-app
// banner and a native toast. Nothing downloads or installs without
// explicit user approval; restart is blocked while a scrape or publish runs.
const UPDATE_STATUS_CHANNEL = 'update-status';
let autoUpdater = null;         // electron-updater instance (packaged builds only)
let pendingUpdateVersion = '';   // version of the update currently being downloaded
let lastUpdateStatus = { status: 'idle' };

function broadcastUpdateStatus(status) {
  lastUpdateStatus = status;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(UPDATE_STATUS_CHANNEL, status);
  }
}

/**
 * Creates or retrieves the rotating updater file logger.
 * Logs timestamped events to %APPDATA%/reconcentral-ratecard-worker/logs/updater.log.
 * @returns {{ info: Function, warn: Function, error: Function, debug: Function }}
 */
function getUpdaterLogger() {
  const logDir = path.join(app.getPath('userData'), 'logs');
  const logFile = path.join(logDir, 'updater.log');
  const write = (level, ...args) => {
    const timestamp = new Date().toISOString();
    const line = "[" + timestamp + "] [" + level.toUpperCase() + "] " + args.map(a => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ') + "\n";
    try {
      fs.mkdirSync(logDir, { recursive: true });
      fs.appendFileSync(logFile, line, 'utf8');
    } catch {}
    if (level === 'error') console.error("[AutoUpdate]", ...args);
    else if (level === 'warn') console.warn("[AutoUpdate]", ...args);
    else console.log("[AutoUpdate]", ...args);
  };
  return {
    info: (...args) => write('info', ...args),
    warn: (...args) => write('warn', ...args),
    error: (...args) => write('error', ...args),
    debug: (...args) => write('debug', ...args)
  };
}

/**
 * Inspects the updater cache directory for a setup installer downloaded in a prior session.
 * @returns {{ version: string, fileName: string, size: number, path: string } | null}
 */
function getPendingUpdateInfo() {
  try {
    const localAppData = process.env.LOCALAPPDATA || path.join(app.getPath('home'), 'AppData', 'Local');
    const pendingDir = path.join(localAppData, 'reconcentral-ratecard-worker-updater', 'pending');
    const infoFile = path.join(pendingDir, 'update-info.json');
    if (!fs.existsSync(infoFile)) return null;
    const info = JSON.parse(fs.readFileSync(infoFile, 'utf8'));
    if (!info?.fileName) return null;
    const installerFile = path.join(pendingDir, info.fileName);
    if (!fs.existsSync(installerFile)) return null;
    const stat = fs.statSync(installerFile);
    if (stat.size <= 0) return null;
    const match = info.fileName.match(/(\d+\.\d+\.\d+)/);
    const version = match ? match[1] : '';
    return { version, fileName: info.fileName, size: stat.size, path: installerFile };
  } catch {
    return null;
  }
}

/**
 * Loads and initializes electron-updater for the packaged Windows app and the Linux AppImage.
 * @returns {object|null} The electron-updater instance or null if unavailable.
 */
function loadAutoUpdater() {
  // Linux can only replace an AppImage file, which the runtime names in APPIMAGE.
  const updatable = process.platform === 'win32' || (process.platform === 'linux' && Boolean(process.env.APPIMAGE));
  if (!app.isPackaged || !updatable) return null;
  try {
    const updater = require('electron-updater').autoUpdater;
    updater.logger = getUpdaterLogger();
    return updater;
  } catch (err) {
    console.warn("[AutoUpdate] Unavailable: " + err.message);
    return null;
  }
}

let lastUpdateCheckTime = null;
let isLastCheckManual = false;

/**
 * Dispatches an asynchronous update check against GitHub Releases feed.
 * @param {boolean} [manual=false] Whether check was manually triggered by user action.
 * @returns {Promise<boolean>} True if update check initiated successfully.
 */
function checkForAppUpdate(manual = false) {
  if (!autoUpdater) return Promise.resolve(false);
  isLastCheckManual = Boolean(manual);
  lastUpdateCheckTime = new Date().toISOString();
  broadcastUpdateStatus({
    status: 'checking',
    manual: isLastCheckManual,
    currentVersion: app.getVersion(),
    checkedAt: lastUpdateCheckTime
  });
  return autoUpdater.checkForUpdates().then(() => true).catch((err) => {
    autoUpdater?.logger?.warn?.("[AutoUpdate] Check failed: " + err.message);
    broadcastUpdateStatus({
      status: 'error',
      message: err.message,
      manual: isLastCheckManual,
      currentVersion: app.getVersion(),
      checkedAt: lastUpdateCheckTime
    });
    return false;
  });
}

/**
 * Checks disk staging cache for a pre-downloaded installer and sets status if present.
 */
function checkStagedCachedUpdate() {
  const pendingInfo = getPendingUpdateInfo();
  if (pendingInfo && pendingInfo.version && pendingInfo.version !== app.getVersion()) {
    pendingUpdateVersion = pendingInfo.version;
    lastUpdateStatus = {
      status: 'downloaded',
      version: pendingInfo.version,
      currentVersion: app.getVersion(),
      cached: true,
      checkedAt: new Date().toISOString()
    };
    broadcastUpdateStatus(lastUpdateStatus);
  }
}

/**
 * Registers electron-updater lifecycle handlers and recurring check timers.
 */
function setupAutoUpdate() {
  autoUpdater = loadAutoUpdater();
  if (!autoUpdater) return;

  autoUpdater.autoDownload = false;         // download only after the user clicks Update Now
  autoUpdater.autoInstallOnAppQuit = false; // installs only run from the explicit Restart control

  autoUpdater.on('checking-for-update', () => broadcastUpdateStatus({ status: 'checking', currentVersion: app.getVersion() }));
  autoUpdater.on('update-available', (info) => {
    const version = info?.version || '';
    // The app usually sits hidden in the tray, so the banner alone is never seen. Once per version.
    if (version !== pendingUpdateVersion && Notification.isSupported()) {
      const notice = new Notification({ title: 'ReconCentral RateCard Worker — update available', body: 'Version ' + version + ' is available. Open the app and choose Update Now.' });
      notice.on('click', showMainWindow);
      notice.show();
    }
    pendingUpdateVersion = version;
    broadcastUpdateStatus({ status: 'available', version: pendingUpdateVersion, currentVersion: app.getVersion() });
  });
  autoUpdater.on('update-not-available', () => broadcastUpdateStatus({ status: 'not-available', manual: isLastCheckManual, version: app.getVersion(), currentVersion: app.getVersion() }));
  autoUpdater.on('download-progress', (progress) => broadcastUpdateStatus({ status: 'downloading', version: pendingUpdateVersion, currentVersion: app.getVersion(), percent: Math.round(progress?.percent || 0) }));
  autoUpdater.on('update-downloaded', (info) => {
    pendingUpdateVersion = info?.version || pendingUpdateVersion;
    broadcastUpdateStatus({ status: 'downloaded', version: pendingUpdateVersion, currentVersion: app.getVersion() });
    if (Notification.isSupported()) {
      new Notification({ title: 'ReconCentral RateCard Worker — update ready', body: 'Version ' + pendingUpdateVersion + ' is downloaded. Restart the app to apply it.' }).show();
    }
  });
  autoUpdater.on('error', (err) => broadcastUpdateStatus({ status: 'error', message: String(err?.message || err), currentVersion: app.getVersion() }));

  checkStagedCachedUpdate();

  setTimeout(() => { checkForAppUpdate(); }, 3 * 1000);
  setInterval(() => { checkForAppUpdate(); }, 30 * 60 * 1000);
}

app.setAppUserModelId('com.reconcentral.ratecardworker');

// One running worker per profile: a second launch focuses the existing window
// (a second login-item launch with --hidden stays in the tray). The smoke test
// uses its own profile and never takes the lock.
const hasInstanceLock = Boolean(smokeOutput) || app.requestSingleInstanceLock();
if (!hasInstanceLock) {
  app.quit();
} else if (!smokeOutput) {
  app.on('second-instance', (_event, argv = []) => {
    if (!argv.includes('--hidden')) showMainWindow();
  });
}

const runScheduleCheck = async () => {
  await agent.flush().catch((err) => console.warn(`[Delivery] Skipped: ${err.message}`));
  await checkDailySchedule().catch((err) => console.warn(`[Scheduler] Run skipped: ${err.message}`));
  await runMyntraTick().catch((err) => console.warn(`[Myntra] Run skipped: ${err.message}`));
  const config = loadConfig();
  await agent.recoverMissingDates({ sellerAccount: configuredSellerAccount(config), marketplaces: scheduledMarketplaces(config.marketplace) })
    .catch((err) => console.warn(`[Recovery] Check skipped: ${err.message}`));
  await runBackfillTick().catch((err) => console.warn(`[Backfill] Step skipped: ${err.message}`));
};

app.whenReady().then(async () => {
  if (!hasInstanceLock) return;
  const startHidden = !smokeOutput && (process.argv.includes('--hidden') ||
    (process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin));
  if (!smokeOutput) createTray();
  // A hidden start needs the tray to reopen the window.
  createWindow({ hidden: startHidden && Boolean(tray) });
  if (smokeOutput) {
    const { runPackagedSmoke } = await import('./packagedSmoke.js');
    await runPackagedSmoke({ app, window: mainWindow, output: path.resolve(smokeOutput), nativeImage: require('electron').nativeImage,
      getBounds: getMonitorViewBounds, setPage: page => { activeEmbeddedPage = page; } });
    return;
  }
  setupAutoUpdate();
  fs.mkdirSync(STAGING_DIR, { recursive: true });
  try {
    const defaultCookiesPath = getMarketplaceCookiesPath('flipkart_shopsy');
    if (!fs.existsSync(defaultCookiesPath)) loadMarketplaceCookieSnapshot(defaultCookiesPath, 'flipkart_shopsy', 'startup_migration');
    if (!fs.existsSync(COOKIES_PATH)) loadMarketplaceCookieSnapshot(COOKIES_PATH, 'flipkart_shopsy', 'startup_migration');
  } catch {}

  try {
    const session = await authorizeSession();
    if (session?.authenticated) {
      saveAuthSession(session);
      startWorkerEngine(session).catch(e => console.warn('[Worker Engine] Startup engine error:', e.message));
    }
  } catch (err) {
    const fallbackSession = loadAuthSession();
    if (fallbackSession?.authenticated) {
      startWorkerEngine(fallbackSession).catch(() => {});
    }
  }

  // Start background scheduler check; a rejected run (e.g. token refresh
  // during a network outage) is logged, never surfaced as an unhandled rejection.
  setInterval(runScheduleCheck, 60 * 1000);
  applyStartAtLogin(loadConfig());
  app.on('render-process-gone', (_event, webContents, details) => {
    desktopLogger.warn('app.renderer_gone', `The window process ended (${details.reason}).`, { reason: details.reason });
    if (details.reason !== 'clean-exit' && mainWindow && !mainWindow.isDestroyed() && webContents === mainWindow.webContents) mainWindow.reload();
  });
  // After sleep or a locked screen, give the network a minute to return before a missed run starts.
  let wakeTimer = null;
  const checkAfterWake = () => {
    clearTimeout(wakeTimer);
    wakeTimer = setTimeout(runScheduleCheck, 60 * 1000);
  };
  powerMonitor.on('resume', checkAfterWake);
  powerMonitor.on('unlock-screen', checkAfterWake);

  app.on('activate', () => {
    showMainWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

let allowQuitWithExternalBrowserClosed = false;
let externalBrowserShutdownPending = false;
app.on('before-quit', event => {
  isQuitting = true;
  const clipboardClear = loginHelper.dispose();
  if (allowQuitWithExternalBrowserClosed) return;
  if (externalBrowserShutdownPending) {
    event.preventDefault();
    return;
  }
  if (!clipboardClear && !externalBrowserSession.hasBrowser()) return;
  event.preventDefault();
  externalBrowserShutdownPending = true;
  // The clipboard clear is asynchronous: quitting before it ends would leave a copied password behind.
  externalBrowserSession.close({ reason: 'app-quit' }).then(() => loginHelper.dispose()).then(() => {
    allowQuitWithExternalBrowserClosed = true;
    app.quit();
  }).catch(err => {
    externalBrowserShutdownPending = false;
    desktopLogger.error('portal.browser.shutdown_failed', err, {});
  });
});

// ── Distributed Worker Engine & Background Job Consumer ─────────────────────
let isWorkerExecutingJob = false;
const WORKER_ID = `worker-${process.platform}-${require('os').hostname().replace(/[^a-zA-Z0-9-]/g, '')}`;
const workerEngine = createWorkerEngine({
  getSession: async () => {
    const session = loadAuthSession();
    const payload = decodeJwtPayload(session?.idToken);
    return payload?.exp * 1000 > Date.now() + 5 * 60 * 1000 ? session : await authorizeSession();
  },
  register: session => registerWorkerWithBackend(session, { id: WORKER_ID,
    name: `${session.user?.name || 'Desktop'} (${require('os').hostname()})`, version: app.getVersion(),
    platform: process.platform, capabilities: ['flipkart','shopsy','myntra'], metadata: { arch: process.arch } }),
  heartbeat: (session, status) => sendWorkerHeartbeat(session, WORKER_ID, status, sellerHubHeartbeatMetadata()),
  claim: session => claimNextWorkerJob(session, WORKER_ID),
  releaseClaim: (session, job) => releaseClaimedWorkerJob(session, job, WORKER_ID),
  execute: executeBackgroundWorkerJob,
  isBusy: () => withBrowserTask.busy || isWorkerExecutingJob,
  log: event => console.log(JSON.stringify({ ...event, worker: WORKER_ID }))
});
const startWorkerEngine = session => session?.authenticated ? workerEngine.start() : Promise.resolve();
const stopWorkerEngine = () => workerEngine.stop();

async function executeBackgroundWorkerJob(session, job) {
  let db = null;
  const authGeneration = stagedExtraction.authGeneration;

  try {
    isWorkerExecutingJob = true;
    db = getStagingDb(USER_DATA_DIR);
    saveStagedJob(db, {
      id: `job-${job.id}`,
      remote_job_id: job.id,
      marketplace: job.marketplace,
      seller_account: job.seller_account,
      status: 'claimed',
      parameters: job.parameters
    });

    const account = job.seller_account || job.parameters?.seller_account || 'default';
    await reportJobProgress(session, job.id, 10, 'Worker claimed job. Preparing browser extraction...');
    if (mainWindow) {
      mainWindow.webContents.send('scrape-progress', `📥 Processing remote web job #${job.id} (${job.marketplace})...`);
    }

    const scrapeRes = await withBrowserTask(async () => {
      return await executeScrapeProcess({
        marketplace: job.marketplace,
        seller_account: account,
        scopeVerticals: job.parameters?.verticals,
        brand: job.parameters?.brand,
        requireCompleteCoverage: true,
        // Remote jobs use the persistent visible Chrome profile too, so an
        // expired Seller Hub session can be completed manually in-place.
        visible: true
      }, async (msg) => {
        if (mainWindow) mainWindow.webContents.send('scrape-progress', msg);
        try {
          await reportJobProgress(session, job.id, 40, msg);
        } catch (progErr) {
          if (progErr.message?.includes('409') || progErr.message?.includes('JOB_NOT_RUNNING')) {
            throw new Error('Job was cancelled by server');
          }
        }
      });
    });

    if (!scrapeRes.success) {
      // A Myntra job may be filed under 'myntra', with the account alone naming it.
      if (isMyntraSignInError(scrapeRes)) agent.setSignedIn(job.marketplace === 'myntra' ? account : job.marketplace, false, scrapeRes.error);
      throw new Error(scrapeRes.error || 'Scrape failed');
    }
    if (scrapeRes.coverage?.complete === false &&
        blockingUncoveredCategoriesForMarketplace(scrapeRes.coverage, job.marketplace).length > 0) {
      throw new Error(`Remote worker results were not submitted because ${describeCoverageBlockers(scrapeRes.coverage, job.marketplace)}.`);
    }

    if (scrapeRes.myntraStaged) {
      // Same account-generation guard as the card path below: an account
      // switch during the run discards (and deletes) the staged capture.
      if (authGeneration !== stagedExtraction.authGeneration) {
        removeStagedCapture(scrapeRes.files);
        throw new Error('The account changed during extraction. Results were not submitted.');
      }
      // A Myntra capture sends its PDFs and a run record, which also completes the job. Both are
      // queued on disk first, so an outage only delays them.
      agent.setSignedIn(scrapeRes.account, true);
      queueMyntraCapture(scrapeRes, job.id);
      markStagedJobStatus(db, `job-${job.id}`, 'completed');
      await agent.flush();
      sendProgress(`✓ Myntra job #${job.id}: logistics captured for ReconCentral.`);
      return;
    }
    const normalizedCards = normalizeScrapedCards(scrapeRes.data);
    if (authGeneration !== stagedExtraction.authGeneration) throw new Error('The account changed during extraction. Results were not submitted.');

    // Stage in local SQLite
    saveStagedObservations(db, `job-${job.id}`, normalizedCards);
    markStagedJobStatus(db, `job-${job.id}`, 'staged_locally');
    await reportJobProgress(session, job.id, 80, 'Observations staged in SQLite. Submitting to ReconCentral...');

    // Recheck after awaited progress and again inside the client after URL discovery.
    if (authGeneration !== stagedExtraction.authGeneration) throw new Error('The account changed during extraction. Results were not submitted.');
    const submitRes = await submitJobResults(session, job.id, normalizedCards, WORKER_ID, () => authGeneration === stagedExtraction.authGeneration);
    markStagedJobStatus(db, `job-${job.id}`, 'completed');
    // Keep the durable local observations available for review and recovery.
    if (mainWindow) {
      mainWindow.webContents.send('scrape-progress', `✓ Remote job #${job.id} completed. Diff count: ${submitRes.diffResult?.diffCount || 0}`);
    }

  } catch (err) {
    console.error(`[Worker Engine] Job ${job.id} failed:`, err.message);
    if (isSellerHubSignInError(err.message)) agent.setSignedIn('flipkart_shopsy', false, err.message);
    if (db) {
      try { markStagedJobStatus(db, `job-${job.id}`, 'failed'); } catch {}
    }
    await reportJobFailure(session, job.id, err.message, 'SCRAPE_ERROR', WORKER_ID).catch(() => {});
  } finally {
    isWorkerExecutingJob = false;
  }
}

// ── Daily Scheduler ─────────────────────────────────────────────────────────
let scheduledRunActive = false;
let lastScheduleAttemptAt = 0; // in-memory guard if the attempt cannot be saved to disk
// Only Flipkart and Shopsy have an extractor. The schedule never inherits a manual channel choice it
// cannot scrape (Myntra, Meesho): it then runs Flipkart + Shopsy, so cards always match their marketplace job.
const SCHEDULABLE_CHANNELS = ['flipkart', 'shopsy', 'flipkart_shopsy', 'both'];
const scheduledChannel = marketplace => (SCHEDULABLE_CHANNELS.includes(marketplace) ? marketplace : 'flipkart_shopsy');
const scheduledMarketplaces = marketplace => (marketplace === 'flipkart' || marketplace === 'shopsy' ? [marketplace] : ['flipkart', 'shopsy']);
const configuredSellerAccount = config => String(config.seller_account || config.sellerAccount || 'default').trim() || 'default';
const sendProgress = msg => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('scrape-progress', msg); };

function queueMyntraCapture(result, jobId = null) {
  const changed = (result.comparisons || []).filter(item => item.status !== 'unchanged').length;
  const documents = (result.captures || []).map(capture => ({
    marketplace: result.account, seller_account: result.account, doc_type: 'logistics_rate_card', seller_id: result.sellerId,
    external_id: String(capture.id), checksum: capture.checksum, file_name: `myntra-${result.account}-${capture.id}.pdf`,
    content_base64: fs.readFileSync(path.join(STAGING_DIR, `myntra-${result.account}-${capture.id}.pdf`)).toString('base64')
  }));
  agent.queueAgentRun({
    account: result.account, reportType: 'myntra_logistics', status: 'success', jobId, documents,
    message: changed ? `${changed} rate card document(s) new or changed: review and seed them.` : 'Rate card documents unchanged.',
    details: { sellerId: result.sellerId, comparisons: result.comparisons }
  });
}

// One Myntra account per tick, each on its own daily attempts: VB never waits for EJ, or the other way round.
let myntraRunActive = false;
async function runMyntraTick() {
  const config = loadConfig();
  if (myntraRunActive || scheduledRunActive || backfillRunActive || config.scheduleEnabled === false
      || withBrowserTask.busy || isWorkerExecutingJob || stagedExtraction.publicationInProgress) return;
  const account = agent.dueMyntraAccount(config, hasSavedSignIn);
  if (!account) return;
  const session = await authorizeSession().catch(() => null);
  if (!session || !['operator', 'admin'].includes(session.user?.role)) return;
  myntraRunActive = true;
  const startedAt = new Date();
  try {
    const result = await withBrowserTask(() => executeScrapeProcess({ marketplace: account }, sendProgress))
      .catch(error => ({ success: false, error: error.message }));
    if (result.success) {
      agent.setSignedIn(account, true);
      queueMyntraCapture(result);
      agent.recordMyntraAttempt(config, account, startedAt, { success: true });
    } else if (isMyntraSignInError(result)) {
      // Paused until the operator signs in; no attempt is used up.
      agent.setSignedIn(account, false, result.error);
    } else {
      agent.recordMyntraAttempt(config, account, startedAt, { success: false, error: result.error });
      agent.queueAgentRun({ account, reportType: 'myntra_logistics', status: 'failed', errorCode: result.errorCode || 'CAPTURE_FAILED', message: result.error });
    }
    await agent.flush();
  } finally {
    myntraRunActive = false;
  }
}

async function checkDailySchedule() {
  const config = loadConfig();
  const startedAt = new Date();
  // Decide locally first: no network call unless a run is actually due.
  if (scheduledRunActive || !isScheduleDue(config, startedAt) || startedAt.getTime() < lastScheduleAttemptAt + SCHEDULE_RETRY_MS) return;
  // Signed out of Seller Hub: wait for the operator's sign-in instead of using up today's attempts.
  if (agent.needsSignIn('flipkart_shopsy')) return;
  // Today is already scraped and only waiting for the server: never scrape it twice.
  if (agent.queuedCardDates().includes(localDateKey(startedAt))) return;
  // A busy browser, a starting remote job or a publication defers the run without using an attempt.
  if (withBrowserTask.busy || isWorkerExecutingJob || stagedExtraction.publicationInProgress) return;
  // Scheduled extraction follows the same login and review gates as manual
  // runs. A session verification that REJECTS (token refresh during a network
  // outage) skips the run instead of surfacing as an unhandled rejection.
  let session;
  try {
    session = await authorizeSession();
  } catch (err) {
    console.warn(`[Scheduler] Session verification failed, skipping scheduled run: ${err.message}`);
    return;
  }
  if (!session || scheduledRunActive || withBrowserTask.busy || isWorkerExecutingJob || stagedExtraction.publicationInProgress) return;

  scheduledRunActive = true;
  lastScheduleAttemptAt = startedAt.getTime();
  const send = msg => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('scrape-progress', msg); };
  const localDate = localDateKey(startedAt);
  const attempt = (config.scheduleState?.date === localDate ? Number(config.scheduleState.attempts) || 0 : 0) + 1;
  const sellerAccount = String(config.seller_account || config.sellerAccount || 'default').trim() || 'default';
  const jobAuthGeneration = stagedExtraction.authGeneration;
  const scheduleConfig = { ...config, marketplace: scheduledChannel(config.marketplace) };
  let cards = [], error = null;
  try {
    console.log(`[Scheduler] Starting scheduled daily rate card extraction for ${localDate} (attempt ${attempt})...`);
    send(`⏰ Daily scheduled extraction started automatically (attempt ${attempt}).`);
    try {
      // A new run supersedes the previous staging; a failed run must not leave old cards syncable.
      stagedExtraction.cards = [];
      stagedExtraction.coverage = null;
      stagedExtraction.invalidateReview();
      supersedeReviews(getStagingDb(USER_DATA_DIR), session.user.firebase_uid);
      const result = await withBrowserTask(() => executeScrapeProcess(scheduleConfig, send));
      if (!result?.success) throw new Error(result?.error || 'Extraction failed.');
      if (!result.data?.length) throw new Error('No rate cards were extracted.');
      // Re-verify the session AFTER the long browser run, then re-check the
      // generation: an account switch during that await must discard the results.
      const sessionStillValid = await authorizeSession();
      if (!sessionStillValid || jobAuthGeneration !== stagedExtraction.authGeneration) {
        throw new Error('The account changed or the session ended during the run. Nothing was staged.');
      }
      cards = normalizeScrapedCards(result.data);
      persistReview(cards, sessionStillValid, result.coverage || null);
      send('Scheduled extraction staged. Review the results before database sync.');
    } catch (err) {
      cards = [];
      error = isSellerHubSignInError(err?.message) ? 'Seller Hub sign-in required' : (err?.message || 'Scheduled extraction failed.');
      console.error('[Scheduler] Scheduled extraction failed:', error);
      send(`⏰ Scheduled extraction failed: ${error}`);
    }

    if (!error) agent.setSignedIn('flipkart_shopsy', true);
    else if (isSellerHubSignInError(error)) agent.setSignedIn('flipkart_shopsy', false, error);

    // The run is written to disk before it is sent, so an outage, a deploy or a restart delays the report
    // and never loses it. The day counts as done only once the server has the run (it compares, audits and alerts).
    let queued = false;
    const reportSession = await authorizeSession().catch(() => null);
    if (reportSession && !['operator', 'admin'].includes(reportSession.user?.role)) {
      // Creating worker jobs needs operator or admin: an analyst's run stays local and must not retry all day.
      send(`⏰ Scheduled run was staged locally only: reporting to ReconCentral needs an operator or admin sign-in (signed in as ${reportSession.user?.role || 'unknown'}).`);
    } else {
      const delivery = agent.queueRateCardRun({
        marketplaceCards: cards, error, localDate, attempt, sellerAccount, marketplaces: scheduledMarketplaces(scheduleConfig.marketplace),
        runStartedAt: startedAt.toISOString(), source: 'desktop_schedule'
      });
      await agent.flush();
      queued = agent.isQueued(delivery.id);
      // Cards the server refused are a failed attempt, tried again like any other.
      const rejected = agent.rejectionOf(delivery.id);
      if (rejected) error ||= `ReconCentral rejected the run: ${rejected}`;
      send(rejected ? `⏰ ${error}`
        : queued ? '⏰ ReconCentral could not take the scheduled run yet. It is saved on this PC and will be sent automatically.'
          : '⏰ Scheduled run reported to ReconCentral.');
    }

    // Re-read the config so settings saved during the run are kept. A failed extraction retries in 30 minutes.
    const runError = error;
    if (runError || !queued) {
      const saved = saveConfig(recordScheduleAttempt(loadConfig(), startedAt, { success: !runError, error: runError }));
      if (!saved.success) desktopLogger.warn('scheduler.state_save_failed', `Scheduled run state could not be saved: ${saved.error}`);
    }

    if (Notification.isSupported()) {
      new Notification({
        title: 'ReconCentral RateCard Scraper',
        body: runError ? `Daily extraction failed: ${runError}` : `Daily extraction succeeded. ${cards.length} rate card${cards.length === 1 ? '' : 's'} staged for review${queued ? '; upload pending' : ''}.`
      }).show();
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('schedule-run-finished', { success: !runError, error: runError, cardCount: cards.length });
    }
  } finally {
    scheduledRunActive = false;
  }
}

// A manual run is validated and analysed on the server like a scheduled one; local review and publish are unchanged.
let backfillRunActive = false;

// Runs one historical date of a queued backfill per tick (the scheduler ticks every minute). It waits for a
// scheduled run, a browser task, a publication or a signed-in operator, and it never runs beside them.
async function runBackfillTick() {
  if (backfillRunActive || scheduledRunActive || withBrowserTask.busy || isWorkerExecutingJob || stagedExtraction.publicationInProgress) return;
  const now = new Date();
  let state = recoverInterruptedBackfill(loadBackfillState(USER_DATA_DIR));
  if (applyRefusals(state, agent.rejectionOf, now.getTime())) saveBackfillState(USER_DATA_DIR, state);
  const queued = takeBackfillRequest(USER_DATA_DIR);
  if (queued?.error) desktopLogger.error('backfill.rejected', new Error(queued.error), { reason: queued.error });
  if (queued?.request) {
    try {
      state = startBackfill(state, queued.request, { today: localDateKey(now), now: now.getTime() });
      saveBackfillState(USER_DATA_DIR, state);
      desktopLogger.info('backfill.accepted', 'Historical rate-card backfill accepted.', backfillSummary(state));
    } catch (error) {
      desktopLogger.error('backfill.rejected', error, { reason: error.message });
    }
  }
  const item = state ? nextBackfillItem(state, now.getTime()) : null;
  if (!item || agent.needsSignIn('flipkart_shopsy')) return;
  const session = await authorizeSession().catch(() => null);
  if (!session || !['operator', 'admin'].includes(session.user?.role)) return;

  backfillRunActive = true;
  const jobAuthGeneration = stagedExtraction.authGeneration;
  const send = msg => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('scrape-progress', msg); };
  const config = loadConfig();
  const backfillSellerAccount = configuredSellerAccount(config);
  markBackfillRunning(state, item.date, now.getTime());
  saveBackfillState(USER_DATA_DIR, state);
  desktopLogger.info('backfill.started', `Historical rate card ${item.date}: scrape started.`, { date: item.date, origin: item.origin, attempts: item.attempts });
  send(`Historical rate card ${item.date}: reading the Seller Hub rate card for that date...`);
  try {
    const run = await withBrowserTask(() => executeScrapeProcess({ ...config, marketplace: scheduledChannel(config.marketplace), asOfDate: item.date }, send));
    if (!run?.success) {
      const signIn = isSellerHubSignInError(run?.error);
      if (signIn) agent.setSignedIn('flipkart_shopsy', false, run.error);
      recordBackfillResult(state, item.date, { ok: false, signIn, error: signIn ? 'Seller Hub sign-in required' : (run?.error || 'Extraction failed.') }, Date.now());
    } else if (!run.data?.length) {
      recordBackfillResult(state, item.date, { ok: false, error: 'No rate cards were extracted.' }, Date.now());
    } else {
      const cards = normalizeScrapedCards(run.data);
      agent.setSignedIn('flipkart_shopsy', true);
      // Queued to disk, then sent with a sign-in verified at send time (the scrape outlives its own token).
      const delivery = agent.queueRateCardRun({
        marketplaceCards: cards, error: null, localDate: item.date, attempt: item.attempts + 1, sellerAccount: backfillSellerAccount,
        marketplaces: scheduledMarketplaces(config.marketplace), runStartedAt: now.toISOString(),
        source: 'desktop_manual', scope: { brand: 'all', verticals: [] }
      });
      await agent.flush();
      // A card the server refused is a failed date. One still waiting to be sent is safe on disk and counts as done.
      const rejected = agent.rejectionOf(delivery.id);
      recordBackfillResult(state, item.date, rejected ? { ok: false, error: rejected } : { ok: true, fingerprint: snapshotFingerprint(cards) }, Date.now());
      item.deliveryId = delivery.id;
    }
  } catch (error) {
    recordBackfillResult(state, item.date, { ok: false, error: error.message }, Date.now());
  } finally {
    saveBackfillState(USER_DATA_DIR, state);
    backfillRunActive = false;
    desktopLogger.info('backfill.finished', `Historical rate card ${item.date} finished.`, { date: item.date, summary: backfillSummary(state) });
  }
}

async function reportManualExtraction({ cards = [], error = null, marketplace, sellerAccount, startedAt, jobAuthGeneration, send, scope }) {
  const session = await authorizeSession().catch(() => null);
  if (!session) return send('Manual run was not reported to ReconCentral: the sign-in could not be verified.');
  if (!['operator', 'admin'].includes(session.user?.role)) {
    // Creating worker jobs needs operator or admin, as for the scheduler: an analyst's run stays local.
    return send(`Manual run was kept locally only: reporting to ReconCentral needs an operator or admin sign-in (signed in as ${session.user?.role || 'unknown'}).`);
  }
  if (!isFullManualRunScope(scope)) {
    return send('Manual run was kept locally only: it covered one brand, chosen verticals or an incomplete catalog, and ReconCentral validates full runs only.');
  }
  if (jobAuthGeneration !== stagedExtraction.authGeneration) return send('The signed-in account changed; nothing was reported.');
  const delivery = agent.queueRateCardRun({
    marketplaceCards: cards, error, localDate: localDateKey(startedAt), sellerAccount,
    marketplaces: scheduledMarketplaces(marketplace), runStartedAt: startedAt.toISOString(), source: 'desktop_manual', scope
  });
  await agent.flush();
  const rejected = agent.rejectionOf(delivery.id);
  send(rejected ? `ReconCentral rejected the manual run: ${rejected}`
    : agent.isQueued(delivery.id) ? 'Manual run is saved on this PC and will be sent to ReconCentral automatically.'
      : 'Manual run sent to ReconCentral.');
}


// ── Live Browser Monitor & Embedded View Management ────────────────────────
let activeEmbeddedPage = null;
let activeExternalPage = null;
const externalBrowserSession = createExternalBrowserSession({
  onPage: page => { activeExternalPage = page; },
  onLifecycle: (event, details) => {
    const write = event === 'disconnected' ? desktopLogger.warn : desktopLogger.info;
    const { profileKey, ...context } = details || {};
    if (profileKey) context.profile = path.basename(profileKey);
    write.call(desktopLogger, `portal.browser.${event}`, 'External Seller Hub browser lifecycle.', context);
  }
});
let currentBrowserEngine = 'external'; // external Chrome owns the durable manual-login profile by default
let monitorState = {
  active: false,
  engine: 'external',
  visible: false,
  url: '',
  title: '',
  status: 'idle', // 'idle' | 'navigating' | 'extracting' | 'login_prompt' | 'completed' | 'error'
  marketplace: 'flipkart_shopsy',
  lastScreenshot: null,
  updatedAt: new Date().toISOString()
};

// Saved Flipkart login pop-up for the Seller Hub sign-in wait. Credentials come from the ReconCentral API only.
async function loginHelperSession() {
  const session = await authorizeSession();
  if (!session) throw new Error('Sign in to ReconCentral to see the saved Seller Hub login.');
  return session;
}
const loginHelper = createLoginHelper({
  BrowserWindow, screen, clipboard, ipcMain,
  preloadPath: path.join(__dirname, 'loginHelperPreload.cjs'),
  htmlPath: path.join(__dirname, 'ui/loginHelper.html'),
  loadAccount: async () => {
    const config = loadConfig();
    return fetchSavedFlipkartLoginViaApi(await loginHelperSession(), 'flipkart', String(config.seller_account || config.sellerAccount || 'default').trim() || 'default');
  },
  revealPassword: async id => revealMarketplacePasswordViaApi(await loginHelperSession(), id),
  theme: () => loadConfig().uiTheme
});
let loginHelperWaiting = false;
function syncLoginHelper(state) {
  if (smokeOutput) return;
  const step = nextLoginHelperStep(loginHelperWaiting, state);
  loginHelperWaiting = step.waiting;
  try {
    if (step.action === 'open') loginHelper.open();
    else if (step.action === 'close') loginHelper.close();
  } catch (error) {
    desktopLogger.warn('portal.login_helper.failed', 'The saved-login pop-up could not be updated.', { action: step.action, errorName: error?.name || 'Error' });
  }
}

function broadcastMonitorState(patch = {}) {
  monitorState = { ...monitorState, ...patch, engine: patch.engine || currentBrowserEngine, updatedAt: new Date().toISOString() };
  syncLoginHelper(monitorState);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('browser-monitor-update', monitorState);
  }
}

function reportFlipkartLoginState(state, { marketplace = 'flipkart_shopsy', operation = 'manual_login', onProgress, profileDir } = {}) {
  const messages = {
    username: 'Seller Hub is waiting for the seller account ID, email, or phone number. Enter it and click Next.',
    password: 'Seller Hub is waiting for the account password. Submit using Login in the sign-in modal.',
    challenge: 'Seller Hub requested an extra verification step. Complete it manually in Chrome; extraction continues only after dashboard verification.',
    public_return_pending: 'Seller Hub returned to its public page. Checking whether sign-in is still completing in another tab...',
    public_return: 'Seller Hub returned to its public landing page after the sign-in form closed. No authenticated session was detected; nothing was staged.'
  };
  const message = messages[state?.stage];
  if (!message) return;
  if (state.stage === 'public_return' && state.returnConfirmed === true && profileDir) {
    try { writeSellerHubProfileState(profileDir, 'signed_out'); } catch (error) {
      desktopLogger.warn('portal.login.profile_state_write_failed', 'Could not record the Seller Hub signed-out state.', {
        marketplace, operation, errorName: error?.name || 'Error'
      });
    }
  }
  const context = {
    marketplace,
    operation,
    stage: state.stage,
    host: state.host,
    path: state.path,
    loginFormVisible: Boolean(state.loginFormVisible),
    challengeVisible: Boolean(state.challengeVisible)
  };
  const writer = state.stage === 'public_return' ? desktopLogger.warn : desktopLogger.info;
  writer.call(desktopLogger, 'portal.login.state', 'Observed Seller Hub sign-in progress.', context);
  broadcastMonitorState({
    active: true,
    status: 'login_prompt',
    engine: 'external',
    marketplace,
    url: `https://${state.host}${state.path}`,
    title: 'Seller Hub sign-in',
    progressMessage: message
  });
  try {
    if (typeof onProgress === 'function') {
      void invokeProgressSafely(onProgress, message, error => {
        desktopLogger.warn('portal.login.progress_callback_failed', 'Could not report Seller Hub sign-in progress.', {
          marketplace, operation, stage: state.stage, errorName: error?.name || 'Error'
        });
      });
    }
    else if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('scrape-progress', message);
  } catch {}
}

let manualFlipkartLoginManager = null;
function getManualFlipkartLoginManager() {
  if (manualFlipkartLoginManager) return manualFlipkartLoginManager;
  const portalSession = electronSession.fromPartition(portalPartition('flipkart_shopsy'));
  manualFlipkartLoginManager = createManualLoginWindowManager({
    BrowserWindow,
    portalSession,
    isAuthenticated: async webContents => {
      if (!webContents || webContents.isDestroyed?.()) return false;
      try {
        return await webContents.executeJavaScript(`(${isFlipkartAuthenticated.toString()})()`, true) === true;
      } catch {
        return false;
      }
    },
    readCookies: async session => normalizeElectronSessionCookies(
      await session.cookies.get({ url: FLIPKART_MANUAL_LOGIN_URL })
    ),
    saveCookies: async (cookies, cookieVaultGeneration) => {
      const marketplacePath = getMarketplaceCookiesPath('flipkart_shopsy');
      if (!cookies.length) {
        // A Seller Hub session can also live in persistent web storage. Never
        // retain an older encrypted cookie snapshot when the live store is empty.
        deleteEncryptedCookies(marketplacePath, { expectedGeneration: cookieVaultGeneration });
        deleteEncryptedCookies(COOKIES_PATH, { expectedGeneration: cookieVaultGeneration });
        writeSellerHubProfileState(getMarketplaceBrowserProfilePath('flipkart_shopsy'), 'signed_out');
        return;
      }
      saveEncryptedCookies(marketplacePath, cookies, { expectedGeneration: cookieVaultGeneration });
      saveEncryptedCookies(COOKIES_PATH, cookies, { expectedGeneration: cookieVaultGeneration });
      writeSellerHubProfileState(getMarketplaceBrowserProfilePath('flipkart_shopsy'), 'snapshot_available');
    },
    onState: state => {
      if (state.status === 'login_prompt') {
        try { activeEmbeddedPage?.setVisible(false); } catch {}
      } else if (state.status === 'completed') {
        try { activeEmbeddedPage?.setVisible(true); } catch {}
        agent.setSignedIn('flipkart_shopsy', true);
      }
      broadcastMonitorState(state);
      if (state.progressMessage && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('scrape-progress', state.progressMessage);
      }
    },
    log: (level, event, details) => {
      const writer = desktopLogger[level] || desktopLogger.info;
      writer.call(desktopLogger, event, 'Manual Seller Hub login lifecycle.', details);
    }
  });
  return manualFlipkartLoginManager;
}

async function openManualFlipkartLogin({ onProgress = () => {}, waitMs, cookieVaultGeneration } = {}) {
  const manager = getManualFlipkartLoginManager();
  const sessionGeneration = cookieVaultGeneration ?? getCookieVaultGeneration(getMarketplaceCookiesPath('flipkart_shopsy'));
  onProgress(`Opening Seller Hub at ${FLIPKART_MANUAL_LOGIN_URL}. Click Login, complete sign-in manually, and leave the window open until the dashboard is verified.`);
  broadcastMonitorState({
    active: true,
    status: 'login_prompt',
    engine: 'manual-login-window',
    marketplace: 'flipkart_shopsy',
    url: FLIPKART_MANUAL_LOGIN_URL,
    title: 'Flipkart Seller Hub — Manual Sign-in'
  });
  const result = await manager.open({ waitMs, cookieVaultGeneration: sessionGeneration });
  if (result.success) {
    onProgress(`✓ Seller Hub login verified. Persistent session saved (${result.cookiesCount} cookies captured).`);
  } else {
    onProgress(result.error || 'Seller Hub login is still pending in the separate sign-in window.');
  }
  return result;
}

let currentDockBounds = null;
function getMonitorViewBounds() {
  return currentDockBounds || { x: 0, y: 0, width: 0, height: 0 };
}
// ── Interactive Human Login Flow (Multi-Marketplace) ─────────────────────────
async function executeInteractiveLogin(marketplace = 'flipkart_shopsy') {
  const targetId = (typeof marketplace === 'string' ? marketplace : marketplace?.marketplace || marketplace?.id) || 'flipkart_shopsy';
  const mpConfig = SUPPORTED_MARKETPLACES.find(m => m.id === targetId || m.marketplace === targetId);
  if (!mpConfig) {
    const validIds = SUPPORTED_MARKETPLACES.map(m => m.id).join(', ');
    return { success: false, marketplace: targetId, error: `Unsupported marketplace channel: "${targetId}". Supported channels: ${validIds}` };
  }
  const cookiesPath = getMarketplaceCookiesPath(mpConfig.id);
  const cookieVaultGeneration = getCookieVaultGeneration(cookiesPath);
  const isFlipkart = mpConfig.id === 'flipkart_shopsy' || mpConfig.marketplace === 'flipkart';
  const manualLoginUrl = isFlipkart ? FLIPKART_MANUAL_LOGIN_URL : mpConfig.loginUrl;

  if ((mpConfig.id === 'flipkart_shopsy' || mpConfig.marketplace === 'flipkart') && currentBrowserEngine === 'embedded') {
    // Flipkart and Shopsy share one durable Seller Hub session. Always give
    // the operator a clean root page in a visible window and leave every login
    // action (including the site's Login control and OTP prompts) manual.
    return {
      ...(await openManualFlipkartLogin({ waitMs: 5000, cookieVaultGeneration })),
      marketplace: mpConfig.id
    };
  }

  if (currentBrowserEngine === 'embedded' && mainWindow && !mainWindow.isDestroyed()) {
    broadcastMonitorState({ active: true, status: 'navigating', marketplace: mpConfig.id, url: manualLoginUrl });
    const partition = portalPartition(mpConfig.id);
    const page = createEmbeddedPage({
      window: mainWindow,
      partition,
      bounds: () => getMonitorViewBounds(),
      onState: state => broadcastMonitorState(state),
      visible: true
    });
    activeEmbeddedPage = page;
    try {
      if (fs.existsSync(cookiesPath)) {
        const existing = loadMarketplaceCookieSnapshot(cookiesPath, mpConfig.id, 'embedded_login');
        if (existing?.length) await restoreCookiesOnLivePage(page, existing);
      } else if (fs.existsSync(COOKIES_PATH) && (mpConfig.id === 'flipkart_shopsy' || mpConfig.marketplace === 'flipkart')) {
        const existing = loadMarketplaceCookieSnapshot(COOKIES_PATH, mpConfig.id, 'embedded_login');
        if (existing?.length) await restoreCookiesOnLivePage(page, existing);
      }

      console.log(`[InteractiveLogin:Embedded] Opening ${mpConfig.name} at ${mpConfig.loginUrl}...`);
      try {
        await page.goto(manualLoginUrl, { waitUntil: 'load', timeout: 60000 });
      } catch (gotoErr) {
        if (!String(gotoErr?.message || '').includes('ERR_ABORTED')) throw gotoErr;
      }

      broadcastMonitorState({ status: 'login_prompt', url: page.url(), title: page.title() });

      const pollAuth = async () => {
        const deadline = Date.now() + 300000; // 5 minute human login window
        while (Date.now() < deadline) {
          let authState = false;
          try {
            authState = mpConfig.id === 'flipkart_shopsy' ? await page.evaluate(isFlipkartAuthenticated) : await page.evaluate(async (id, expectedSellerId) => {
              const href = window.location.href.toLowerCase();
              const body = document.body ? document.body.innerText.toLowerCase() : '';
              const hasPasswordInput = Boolean(document.querySelector('input[type="password"]'));
              const hasLoginForm = Boolean(document.querySelector('form[action*="login"], form[action*="signin"]'));
              if (hasPasswordInput || hasLoginForm) return false;
              if (id.startsWith('myntra')) {
                // partners.myntrainfo.com is the real portal host (partnerportal
                // redirects there); the boot session seller id is authoritative —
                // only the configured seller (10708 VB / 45833 EJ) counts.
                try {
                  const res = await fetch('https://partnersapi.myntrainfo.com/api/boot/partners', { credentials: 'include', signal: AbortSignal.timeout(10000) });
                  if (!res.ok) return false;
                  const boot = await res.json();
                  return String(boot?.session?.sellerId || '') === expectedSellerId;
                } catch { return false; }
              }
              if (id === 'meesho') {
                const notLogin = !href.includes('/login') && !href.includes('auth');
                const onPanel = href.includes('supplier.meesho.com') && (
                  href.includes('/orders') || href.includes('/catalog') || href.includes('/payments') || href.includes('/returns') || href.includes('/dashboard') || href.includes('/home')
                );
                const hasAuthText = body.includes('logout') || body.includes('sign out') || body.includes('seller id');
                return notLogin && (onPanel || hasAuthText);
              }
              if (id === 'amazon') {
                return href.includes('sellercentral.amazon.in') && !href.includes('/signin') && (href.includes('home') || href.includes('dashboard') || body.includes('sign out') || body.includes('logout'));
              }
              if (id === 'ajio') {
                return href.includes('supplier.ajio.com') && !href.includes('/login') && (href.includes('dashboard') || href.includes('home') || body.includes('logout'));
              }
              if (id === 'cocoblu') {
                const notLogin = !href.includes('/login') && !href.includes('/auth') && !href.includes('/signin');
                const onAuthRoute = href.includes('/dashboard') || href.includes('/orders') || href.includes('/vendor') || href.includes('/portal') || href.includes('/reports');
                const hasLogoutAction = body.includes('logout') || body.includes('sign out') || Boolean(document.querySelector('a[href*="logout"], button[class*="logout"]'));
                return href.includes('cocoblu.biz') && notLogin && (onAuthRoute || hasLogoutAction);
              }
              if (id === 'shopify') {
                const notLogin = !href.includes('/login') && !href.includes('/auth') && !href.includes('/signin') && !href.includes('/signup');
                const onStoreRoute = (href.includes('/store/') || href.includes('/admin/')) && (
                  href.includes('/home') || href.includes('/orders') || href.includes('/products') || href.includes('/settings') || href.includes('/analytics') || /\/store\/[a-zA-Z0-9\-_]+(\/?$|\?)/.test(href)
                );
                const hasAuthenticatedUi = Boolean(document.querySelector(
                  '#AppFrameMain, nav[aria-label*="Navigation" i], nav[aria-label*="Main" i], [data-portal-id], a[href*="logout"], button[class*="logout"], [aria-label*="log out" i], [aria-label*="Store menu" i], [aria-label*="Account menu" i]'
                ));
                const hasLogoutAction = body.includes('log out') || hasAuthenticatedUi;
                return href.includes('admin.shopify.com') && notLogin && (onStoreRoute || hasLogoutAction);
              }
              const notifBtns = Array.from(document.querySelectorAll('button, div[role="button"]'));
              const dontAllow = notifBtns.find(b => b.innerText?.trim().toLowerCase() === "don't allow");
              if (dontAllow) dontAllow.click();
              return href.includes('#dashboard') || href.includes('home-page') || href.includes('listings-management') || body.includes('seller dashboard') || body.includes('ethnicjunction') || body.includes('logout') || body.includes('seller hub');
            }, mpConfig.id, String(mpConfig.sellerId || ''));
          } catch {
            // Context destroyed during navigation or in-flight redirect; retry on next poll tick
          }

          if (authState) return true;
          broadcastMonitorState({ url: page.url(), title: page.title() });
          await new Promise((r) => setTimeout(r, 1500));
        }
        return false;
      };

      const loggedIn = await pollAuth();
      if (!loggedIn) throw new Error(`Interactive login timed out after 5 minutes.${mpConfig.id.startsWith('myntra') ? ` Expected portal seller ${mpConfig.sellerId}; sign in with that exact account (VB 10708 / EJ 45833) and try again.` : ''}`);

      const cookies = mpConfig.id.startsWith('myntra') ? await captureSettledCookies(page) : await captureAllCookies(page);
      saveEncryptedCookies(cookiesPath, cookies, { expectedGeneration: cookieVaultGeneration });
      if (mpConfig.id === 'flipkart_shopsy' || mpConfig.marketplace === 'flipkart') {
        saveEncryptedCookies(COOKIES_PATH, cookies, { expectedGeneration: cookieVaultGeneration });
      }
      broadcastMonitorState({ active: false, status: 'completed', url: page.url(), title: page.title() });
      await page.close();
      activeEmbeddedPage = null;
      return { success: true, marketplace: mpConfig.id, cookiesCount: cookies.length };
    } catch (err) {
      if (activeEmbeddedPage) {
        await activeEmbeddedPage.close().catch(() => {});
        activeEmbeddedPage = null;
      }
      broadcastMonitorState({ active: false, status: 'error', error: err.message });
      return { success: false, marketplace: mpConfig.id, error: err.message };
    }
  }

  // External Chrome runtime fallback
  const onProgress = sendProgress;
  const puppeteer = getBrowserRuntime();
  const profileDir = getMarketplaceBrowserProfilePath(mpConfig.id);
  const profileSessionState = readSellerHubProfileState(profileDir);
  const browserLease = await externalBrowserSession.acquire(puppeteer, {
    executablePath: requireChromeExecutable(),
    headless: false,
    userDataDir: profileDir,
    defaultViewport: null,
    args: ['--start-maximized', '--no-sandbox', '--disable-setuid-sandbox', '--restore-last-session']
  }, { profileKey: profileDir, keepOpen: true });
  const { browser, page } = browserLease;
  // Session restore reopens the previous tabs; sign-in uses only this one.
  await closeOtherPages(browser, page).catch(() => {});

  try {
    const reportNavigation = async frame => {
      if (frame !== page.mainFrame()) return;
      const url = page.url();
      const title = await page.title().catch(() => '');
      broadcastMonitorState({ active: true, status: 'navigating', engine: 'external', marketplace: mpConfig.id, url, title });
      desktopLogger.info('portal.login.navigation', 'Manual marketplace sign-in navigated.', { marketplace: mpConfig.id, url });
    };
    page.on?.('framenavigated', reportNavigation);
    broadcastMonitorState({ active: true, status: 'login_prompt', engine: 'external', marketplace: mpConfig.id, url: manualLoginUrl, title: `Sign in to ${mpConfig.name}`, lastScreenshot: null });
    desktopLogger.info('portal.login.started', 'Opened the manual sign-in browser.', { marketplace: mpConfig.id, url: manualLoginUrl });

    if (['unknown', 'snapshot_available'].includes(profileSessionState) && fs.existsSync(cookiesPath)) {
      const existing = loadMarketplaceCookieSnapshot(cookiesPath, mpConfig.id, 'manual_login');
      if (existing && Array.isArray(existing) && existing.length > 0) {
        await restoreCookiesOnLivePage(page, existing);
      }
    } else if (['unknown', 'snapshot_available'].includes(profileSessionState) && fs.existsSync(COOKIES_PATH) && (mpConfig.id === 'flipkart_shopsy' || mpConfig.marketplace === 'flipkart')) {
      const existing = loadMarketplaceCookieSnapshot(COOKIES_PATH, mpConfig.id, 'manual_login');
      if (existing && Array.isArray(existing) && existing.length > 0) {
        await restoreCookiesOnLivePage(page, existing);
      }
    }

    console.log(`[InteractiveLogin] Opening ${mpConfig.name} at ${manualLoginUrl}...`);
    try {
      // Seller Hub pages can keep long-polling connections open. Wait for the
      // document to load, then let the explicit authentication check drive the
      // manual sign-in lifecycle.
      await focusBrowserPage(page, {
        onViewport: viewport => desktopLogger.info(
          'portal.browser.viewport_adjusted',
          'Expanded the visible browser viewport for marketplace navigation.',
          { marketplace: mpConfig.id, engine: 'external', ...viewport }
        )
      });
      await page.goto(manualLoginUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    } catch (gotoErr) {
      if (!String(gotoErr?.message || '').includes('ERR_ABORTED')) throw gotoErr;
    }

    console.log(`[InteractiveLogin] Waiting for ${mpConfig.name} authenticated navigation...`);
    let authenticatedPage = page;
    if (mpConfig.id === 'flipkart_shopsy') {
      authenticatedPage = await waitForFlipkartAuthenticatedPage(browser, {
        initialPage: page,
        timeoutMs: 30 * 60 * 1000,
        pollMs: 1000,
        onPage: candidate => {
          desktopLogger.info('portal.login.tab_observed', 'Seller Hub opened another Chrome tab during manual sign-in.', { marketplace: mpConfig.id });
          broadcastMonitorState({ active: true, status: 'login_prompt', engine: 'external', marketplace: mpConfig.id,
            url: candidate.url(), title: 'Seller Hub sign-in tab' });
        },
        onState: (_candidate, state) => reportFlipkartLoginState(state, {
          marketplace: mpConfig.id,
          operation: 'manual_login',
          onProgress,
          profileDir
        })
      });
      if (authenticatedPage !== page) await focusBrowserPage(authenticatedPage, {
        onViewport: viewport => desktopLogger.info(
          'portal.browser.viewport_adjusted',
          'Expanded the visible browser viewport for Seller Hub navigation.',
          { marketplace: mpConfig.id, engine: 'external', ...viewport }
        )
      });
      if (!externalBrowserSession.selectPage(profileDir, authenticatedPage)) {
        throw new Error('Seller Hub verified a different Chrome tab, but it could not be selected for the persistent session.');
      }
    } else if (mpConfig.id.startsWith('myntra')) {
      // partners.myntrainfo.com is the real portal host (partnerportal redirects
      // there); the boot session seller id is the authoritative identity check.
      // Poll manually: an async waitForFunction predicate is orphaned when the
      // login redirect chain crosses origins (acceptance 2026-12-18).
      const expectedSeller = String(mpConfig.sellerId || '');
      const deadline = Date.now() + 30 * 60 * 1000;
      let signedIn = false;
      while (!signedIn && Date.now() < deadline) {
        try {
          signedIn = await page.evaluate(async (expected) => {
            try {
              const res = await fetch('https://partnersapi.myntrainfo.com/api/boot/partners', { credentials: 'include', signal: AbortSignal.timeout(10000) });
              if (!res.ok) return false;
              const boot = await res.json();
              return String(boot?.session?.sellerId || '') === expected;
            } catch { return false; }
          }, expectedSeller);
        } catch (err) {
          if (page.isClosed?.()) throw err; // tab/browser gone: fail promptly
          signedIn = false; // navigation in flight; keep polling
        }
        if (!signedIn) await new Promise(r => setTimeout(r, 1000));
      }
      if (!signedIn) throw new Error(`Myntra sign-in timed out waiting for seller ${expectedSeller}. Sign in with that exact account (VB 10708 / EJ 45833) and try again.`);
    } else await page.waitForFunction((id) => {
      const href = window.location.href.toLowerCase();
      const body = document.body ? document.body.innerText.toLowerCase() : '';
      const hasPasswordInput = Boolean(document.querySelector('input[type="password"]'));
      const hasLoginForm = Boolean(document.querySelector('form[action*="login"], form[action*="signin"]'));

      if (hasPasswordInput || hasLoginForm) return false;

      if (id === 'meesho') {
        const notLogin = !href.includes('/login') && !href.includes('auth');
        const onPanel = href.includes('supplier.meesho.com') && (
          href.includes('/orders') || 
          href.includes('/catalog') || 
          href.includes('/payments') || 
          href.includes('/returns') || 
          href.includes('/dashboard') || 
          href.includes('/home')
        );
        const hasAuthText = body.includes('logout') || body.includes('sign out') || body.includes('seller id');
        return notLogin && (onPanel || hasAuthText);
      }
      if (id === 'amazon') {
        return href.includes('sellercentral.amazon.in') && !href.includes('/signin') && (href.includes('home') || href.includes('dashboard') || body.includes('sign out') || body.includes('logout'));
      }
      if (id === 'ajio') {
        return href.includes('supplier.ajio.com') && !href.includes('/login') && (href.includes('dashboard') || href.includes('home') || body.includes('logout'));
      }
      if (id === 'cocoblu') {
        const notLogin = !href.includes('/login') && !href.includes('/auth') && !href.includes('/signin');
        const onAuthRoute = href.includes('/dashboard') || href.includes('/orders') || href.includes('/vendor') || href.includes('/portal') || href.includes('/reports');
        const hasLogoutAction = body.includes('logout') || body.includes('sign out') || Boolean(document.querySelector('a[href*="logout"], button[class*="logout"]'));
        return href.includes('cocoblu.biz') && notLogin && (onAuthRoute || hasLogoutAction);
      }
      if (id === 'shopify') {
        const notLogin = !href.includes('/login') && !href.includes('/auth') && !href.includes('/signin') && !href.includes('/signup');
        const onStoreRoute = (href.includes('/store/') || href.includes('/admin/')) && (
          href.includes('/home') ||
          href.includes('/orders') ||
          href.includes('/products') ||
          href.includes('/settings') ||
          href.includes('/analytics') ||
          /\/store\/[a-zA-Z0-9\-_]+(\/?$|\?)/.test(href)
        );
        const hasAuthenticatedUi = Boolean(document.querySelector(
          '#AppFrameMain, nav[aria-label*="Navigation" i], nav[aria-label*="Main" i], [data-portal-id], a[href*="logout"], button[class*="logout"], [aria-label*="log out" i], [aria-label*="Store menu" i], [aria-label*="Account menu" i]'
        ));
        const hasLogoutAction = body.includes('log out') || hasAuthenticatedUi;
        return href.includes('admin.shopify.com') && notLogin && (onStoreRoute || hasLogoutAction);
      }
      return href.includes('#dashboard') || href.includes('listings-management') || body.includes('seller dashboard') || body.includes('ethnicjunction') || body.includes('logout') || body.includes('seller hub');
    }, { timeout: 30 * 60 * 1000, polling: 1000 }, mpConfig.id);

    const cookies = mpConfig.id.startsWith('myntra') ? await captureSettledCookies(authenticatedPage) : await captureAllCookies(authenticatedPage);
    // Sign-in popups are no longer needed: keep only the verified dashboard tab.
    await closeOtherPages(browser, authenticatedPage).catch(() => {});
    if (mpConfig.id === 'flipkart_shopsy' || mpConfig.marketplace === 'flipkart') {
      writeSellerHubProfileState(profileDir, 'authenticated');
    }
    saveEncryptedCookies(cookiesPath, cookies, { expectedGeneration: cookieVaultGeneration });
    if (mpConfig.id === 'flipkart_shopsy' || mpConfig.marketplace === 'flipkart') {
      saveEncryptedCookies(COOKIES_PATH, cookies, { expectedGeneration: cookieVaultGeneration });
    }
    console.log(`[InteractiveLogin] Logged in to ${mpConfig.name} successfully! Saved and encrypted ${cookies.length} session cookies; authenticated browser remains open for the worker.`);

    broadcastMonitorState({ active: false, status: 'completed', engine: 'external', marketplace: mpConfig.id, url: authenticatedPage.url(), title: await authenticatedPage.title().catch(() => '') });
    desktopLogger.info('portal.login.authenticated', 'Manual Seller Hub sign-in verified; authenticated browser remains open for extraction.', { marketplace: mpConfig.id, cookieCount: cookies.length, profileRetained: true });
    return { success: true, marketplace: mpConfig.id, cookiesCount: cookies.length };
  } catch (err) {
    let screenshotPath = null;
    try {
      const page = (await browser?.pages?.())?.[0];
      if (page) {
        const diagnostic = await captureScrapeFailure(page, DIAGNOSTICS_DIR,
          { marketplace: mpConfig?.id || targetId, operation: 'manual_login' }, err);
        if (diagnostic.screenshot) screenshotPath = path.join(DIAGNOSTICS_DIR, diagnostic.screenshot);
      }
    } catch {}
    desktopLogger.error('portal.login.failed', err, { marketplace: mpConfig?.id || targetId, screenshotPath });
    broadcastMonitorState({ active: false, status: 'error', engine: 'external', marketplace: mpConfig?.id || targetId, error: err.message });
    return { success: false, marketplace: mpConfig?.id || targetId, error: err.message };
  }
}

// ── Automated Scraper Process (Supports Embedded Engine, In-View 2FA & 2-Attempt Retry) ──
async function executeScrapeProcess(config, onProgress) {
  let effectiveConfig = { ...loadConfig(), ...config };
  const session = loadAuthSession();
  const sellerAccount = String(effectiveConfig.seller_account || effectiveConfig.sellerAccount || 'default').trim() || 'default';
  // Myntra runs the staged logistics capture (signed-in portal PDFs verified
  // and staged for review), never the Flipkart card pipeline. Scheduling
  // never selects Myntra channels (SCHEDULABLE_CHANNELS), so this branch is
  // manual/remote only until per-account manual acceptance is recorded.
  const myntraAccount = ['myntra_vb', 'myntra_ej'].includes(effectiveConfig.marketplace)
    ? effectiveConfig.marketplace
    : (effectiveConfig.marketplace === 'myntra' && ['myntra_vb', 'myntra_ej'].includes(sellerAccount) ? sellerAccount : null);
  if (myntraAccount) {
    onProgress?.(`Myntra logistics capture for ${myntraAccount}: loading the saved sign-in...`);
    const staged = await stageMyntraLogisticsCapture({
      account: myntraAccount,
      cookiesPath: getMarketplaceCookiesPath(myntraAccount),
      stagingDir: path.join(USER_DATA_DIR, 'staging'),
      onProgress: msg => onProgress?.(msg),
      refreshCookies: (acc) => refreshMyntraCookiesFromProfile({ account: acc, cookiesPath: getMarketplaceCookiesPath(acc) }),
    });
    if (!staged.success) return { success: false, errorCode: staged.code, error: staged.error };
    onProgress?.(`✓ Myntra logistics staged for ${myntraAccount}: seller ${staged.sellerId}, store ${staged.storeId} (${staged.comparisons.map(c => `#${c.id}:${c.status}`).join(', ')}). Publish via the admin panel seed after review.`);
    return {
      success: true, myntraStaged: true, data: [], account: myntraAccount,
      sellerId: staged.sellerId, storeId: staged.storeId,
      reportPath: staged.reportPath, comparisons: staged.comparisons, captures: staged.captures, files: staged.files, coverage: null,
    };
  }
  // Freeze one local-calendar rate-card date for category discovery, Seller Hub
  // queries, backend comparison, and any retry in this extraction.
  const historicalAsOfRequested = effectiveConfig.asOfDate !== undefined && effectiveConfig.asOfDate !== null && effectiveConfig.asOfDate !== '';
  const historicalAsOf = historicalAsOfRequested ? backfillAsOfDate(effectiveConfig.asOfDate, { today: localDateKey(new Date()) }) : null;
  if (historicalAsOfRequested && !historicalAsOf) throw new Error('The historical as-of date must be a past date within the backfill range.');
  const effectiveDate = historicalAsOf || localDateKey(new Date());
  effectiveConfig.effectiveDate = effectiveDate;
  // Keep the user's original selection stable across retries. Discovered
  // backend categories are written to effectiveConfig for the scraper, but
  // must not become explicit selections on the next attempt.
  const requestedVerticals = Array.isArray(effectiveConfig.scopeVerticals)
    ? [...effectiveConfig.scopeVerticals]
    : [];
  const MAX_ATTEMPTS = 2;
  let lastErr;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (attempt > 1) {
      const backoffMs = 4000;
      onProgress(`⚠️ Extraction attempt 1 encountered a transient issue (${lastErr?.message || 'unknown'}). Retrying with backoff (${backoffMs}ms)...`);
      await new Promise((r) => setTimeout(r, backoffMs));
    }

    try {
      // Keep API dataset discovery inside the retry boundary so transient
      // backend failures can use the configured second attempt.
      const configuredVerticalsPromise = fetchConfiguredVerticals(session, effectiveConfig.marketplace, [], sellerAccount, effectiveDate);
      const [catalogResult, configuredVerticals] = await Promise.all([
        fetchBrandCatalogFromApi(session, { marketplace: effectiveConfig.marketplace, sellerAccount }), configuredVerticalsPromise
      ]);
      const verticalSelection = resolveFsnBackedScrapeVerticals({
        requestedVerticals,
        configuredVerticals,
        catalog: catalogResult.catalog,
        marketplace: effectiveConfig.marketplace,
        brand: effectiveConfig.brand || 'all'
      });
      effectiveConfig.fsnCatalog = catalogResult.catalog;
      effectiveConfig.requiredVerticals = verticalSelection.requiredVerticals;
      effectiveConfig.scopeVerticals = verticalSelection.scopeVerticals;
      effectiveConfig.extractionCoverage = verticalSelection;
      if (verticalSelection.unavailableConfiguredVerticals.length) {
        desktopLogger.warn('scrape.catalog_categories_without_fsns',
          'Configured rate-card categories without database FSNs were skipped; only FSN-backed categories continue to review.', {
            marketplace: effectiveConfig.marketplace || 'flipkart_shopsy',
            brand: effectiveConfig.brand || 'all',
            configuredCategories: verticalSelection.configuredVerticals,
            availableCategories: verticalSelection.availableVerticals,
            selectedCategories: verticalSelection.scopeVerticals,
            categories: verticalSelection.unavailableConfiguredVerticals,
            availableCategoryCount: verticalSelection.availableVerticals.length
          });
        onProgress(`⚠️ Skipped categories without database FSNs: ${verticalSelection.unavailableConfiguredVerticals.join(', ')}. FSN-backed categories can continue to review.`);
      }
      if (verticalSelection.uncoveredConfiguredVerticals.length) {
        desktopLogger.warn('scrape.configured_categories_omitted',
          'Configured categories outside this extraction scope will block publication for their marketplace.', {
            marketplace: effectiveConfig.marketplace || 'flipkart_shopsy',
            brand: effectiveConfig.brand || 'all',
            categories: verticalSelection.uncoveredConfiguredVerticals
          });
      }
      if (effectiveConfig.requireCompleteCoverage && !verticalSelection.complete) {
        throw permanentScrapeError(`Extraction cannot start: ${describeCoverageBlockers(verticalSelection, effectiveConfig.marketplace)}. Nothing was scraped or submitted.`);
      }

      if (currentBrowserEngine === 'embedded' && mainWindow && !mainWindow.isDestroyed()) {
        broadcastMonitorState({
          active: true,
          status: 'extracting',
          marketplace: effectiveConfig.marketplace || 'flipkart_shopsy',
          url: 'https://seller.flipkart.com'
        });
        const partition = portalPartition(effectiveConfig.marketplace || 'flipkart_shopsy');
        const baseRuntime = createEmbeddedRuntime({
          partition,
          window: mainWindow,
          bounds: () => getMonitorViewBounds(),
      onState: state => broadcastMonitorState(state)
        });
        const runtime = {
          ...baseRuntime,
          async launch(options = {}) {
            const browser = await baseRuntime.launch(options);
            activeEmbeddedPage = browser.page;
            const origClose = browser.close.bind(browser);
            browser.close = async () => {
              if (activeEmbeddedPage === browser.page) activeEmbeddedPage = null;
              await origClose();
            };
            return browser;
          }
        };

        const wrappedProgress = async (msg) => {
          await onProgress(msg);
          broadcastMonitorState({
            status: 'extracting',
            progressMessage: msg,
            url: activeEmbeddedPage ? activeEmbeddedPage.url() : monitorState.url
          });
        };

        const onSessionExpiry = async (page, { cookieVaultGeneration } = {}) => {
          broadcastMonitorState({
            active: true,
            status: 'login_prompt',
            url: page.url(),
            title: page.title()
          });
          onProgress('🔐 Seller Hub sign-in is required. Complete it manually in the separate window that opens at seller.flipkart.com.');
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('browser-monitor-prompt-login', {
              marketplace: effectiveConfig.marketplace || 'flipkart_shopsy',
              url: page.url()
            });
          }
          const login = await openManualFlipkartLogin({ onProgress, waitMs: 30 * 60 * 1000, cookieVaultGeneration });
          if (!login.success || login.waitingForManualLogin) return false;
          broadcastMonitorState({ active: true, status: 'extracting', url: page.url(), title: page.title() });
          onProgress('✓ Manual Seller Hub login verified. The scraper is reusing the persistent authenticated session.');
          return true;
        };

        try {
          const scrapeRes = await scrapeFlipkartRateCards(effectiveConfig, {
            onProgress: wrappedProgress,
            cookiesPath: getMarketplaceCookiesPath('flipkart_shopsy'),
            fallbackCookiesPath: COOKIES_PATH,
            stagingDir: STAGING_DIR,
            runtime,
            onCookieDiagnostics: ({ sourceFile, discardedRecords }) => desktopLogger.warn(
              'portal.cookies.invalid_records_skipped',
              'Ignored malformed saved cookie records before restoring Seller Hub.',
              { marketplace: 'flipkart_shopsy', operation: 'embedded_scrape', sourceFile, discardedRecords }
            ),
            onSessionExpiry
          });
          activeEmbeddedPage = null;
          broadcastMonitorState({ active: false, status: scrapeRes.success ? 'completed' : 'error' });
          if (!scrapeRes.success && /HTTP 5\d\d|ERR_|timed? out|renderer|Missing rate responses/i.test(scrapeRes.error)) throw new Error(scrapeRes.error);
          return { ...scrapeRes, coverage: verticalSelection };
        } catch (err) {
          activeEmbeddedPage = null;
          broadcastMonitorState({ active: false, status: 'error', error: err.message });
          throw err;
        }
      }

      const externalSessionExpiry = async (page, { visible = false, cookieVaultGeneration } = {}) => {
        if (!visible) return false;
        onProgress('🔐 Seller Hub sign-in is required. Complete it manually in the visible Seller Hub browser window.');
        try {
          const profileDir = getMarketplaceBrowserProfilePath('flipkart_shopsy');
          const authPage = await waitForFlipkartAuthenticatedPage(page.browser(), {
            initialPage: page,
            timeoutMs: 30 * 60 * 1000,
            pollMs: 1000,
            onPage: () => onProgress('Seller Hub opened another Chrome tab. Checking it for the authenticated dashboard.'),
            onState: (_candidate, state) => reportFlipkartLoginState(state, {
              marketplace: effectiveConfig.marketplace || 'flipkart_shopsy',
              operation: 'scrape_reauthentication',
              onProgress,
              profileDir
            })
          });
          if (!externalBrowserSession.selectPage(profileDir, authPage)) {
            throw new Error('Seller Hub verified a different Chrome tab, but it could not be selected for the persistent session.');
          }
          writeSellerHubProfileState(profileDir, 'authenticated');
          const cookies = await captureAllCookies(authPage);
          if (cookies.length) {
            saveEncryptedCookies(getMarketplaceCookiesPath('flipkart_shopsy'), cookies, { expectedGeneration: cookieVaultGeneration });
            saveEncryptedCookies(COOKIES_PATH, cookies, { expectedGeneration: cookieVaultGeneration });
            writeSellerHubSessionReport(USER_DATA_DIR, { profileState: 'authenticated', cookies });
            onProgress('✓ In-browser authentication complete. Session cookies encrypted and saved. Closing the sign-in window.');
            await externalBrowserSession.close({ profileKey: profileDir, reason: 'sign-in-complete' });
            return { signedIn: true };
          } else {
            deleteEncryptedCookies(getMarketplaceCookiesPath('flipkart_shopsy'), { expectedGeneration: cookieVaultGeneration });
            deleteEncryptedCookies(COOKIES_PATH, { expectedGeneration: cookieVaultGeneration });
            onProgress('✓ Seller Hub authentication verified without cookies. Removed stale cookie snapshots; the active browser session will continue.');
          }
          return authPage;
        } catch (loginError) {
          onProgress(`Manual Seller Hub sign-in did not complete: ${loginError.message}`);
          return false;
        }
      };

      const baseExternalRuntime = getBrowserRuntime();
      const externalRuntime = new Proxy(baseExternalRuntime, {
        get(target, property, receiver) {
          if (property === 'managesProfileOwnership') return true;
          if (property === 'getPage') {
            return () => externalBrowserSession.getPage(getMarketplaceBrowserProfilePath('flipkart_shopsy'));
          }
          if (property !== 'launch') return Reflect.get(target, property, receiver);
          return async options => {
            const profileDir = getMarketplaceBrowserProfilePath('flipkart_shopsy');
            const browserLease = await externalBrowserSession.acquire(target, options, {
              profileKey: profileDir,
              keepOpen: options.headless === false
            });
            // A scrape ends its browser when it finishes, visible or not. The
            // retained browser exists so a mid-run sign-in can use it.
            return releaseOnClose(browserLease.browser, () => externalBrowserSession.close({ profileKey: profileDir, reason: 'scrape-finished' }));
          };
        }
      });
      const externalProgress = async message => {
        await onProgress(message);
        broadcastMonitorState({
          active: true,
          status: 'extracting',
          engine: 'external',
          marketplace: effectiveConfig.marketplace || 'flipkart_shopsy',
          url: activeExternalPage?.url?.() || FLIPKART_MANUAL_LOGIN_URL,
          title: activeExternalPage ? await activeExternalPage.title().catch(() => '') : 'External Chrome rate-card worker',
          progressMessage: message
        });
      };

      const externalResult = await scrapeFlipkartRateCards(effectiveConfig, {
        onProgress: externalProgress,
        cookiesPath: getMarketplaceCookiesPath('flipkart_shopsy'),
        fallbackCookiesPath: COOKIES_PATH,
        stagingDir: STAGING_DIR,
        runtime: externalRuntime,
        browserProfileDir: getMarketplaceBrowserProfilePath('flipkart_shopsy'),
        onCookieDiagnostics: ({ sourceFile, discardedRecords }) => desktopLogger.warn(
          'portal.cookies.invalid_records_skipped',
          'Ignored malformed saved cookie records before restoring Seller Hub.',
          { marketplace: 'flipkart_shopsy', operation: 'scrape', sourceFile, discardedRecords }
        ),
        onSessionExpiry: externalSessionExpiry
      });
      broadcastMonitorState({
        active: false,
        status: externalResult.success ? 'completed' : 'error',
        engine: 'external',
        marketplace: effectiveConfig.marketplace || 'flipkart_shopsy',
        error: externalResult.success ? '' : externalResult.error
      });
      if (!externalResult.success && /HTTP 5\d\d|ERR_|timed? out|renderer|Missing rate responses/i.test(externalResult.error)) throw new Error(externalResult.error);
      return { ...externalResult, coverage: verticalSelection };
    } catch (err) {
      lastErr = err;
      if (attempt === MAX_ATTEMPTS || isPermanentScrapeError(err)) {
        throw err;
      }
    }
  }
}

const authorizeSession = createSessionAccess({
  load: loadAuthSession, save: saveAuthSession,
  refresh: refreshFirebaseIdToken, verify: verifyDesktopTokenAuthorization,
  onAuthorized: (session) => setDesktopDatabaseAccess(session.user.role, storedDatabaseUrlForRole(session.user.role, loadConfig()))
});
const PUBLIC_CHANNELS = new Set([
  'auth-login', 'auth-get-session', 'auth-logout',
  'browser-monitor-set-dock-bounds', 'browser-monitor-set-visibility',
  'write-client-log', 'open-diagnostics',
  // Update lifecycle is app-level, not session/data-level: checking for a new
  // release and applying it must work before sign-in and can never touch
  // database or session data.
  'update-get-status', 'update-check', 'update-download', 'update-install', 'app-get-version'
]);
const MUTATION_CHANNELS = new Set(['save-config', 'sync-brand-rate-cards', 'upload-database-details']);

function registerHandler(channel, handler) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!mainWindow || event.sender !== mainWindow.webContents ||
        event.senderFrame !== mainWindow.webContents.mainFrame) {
      return { success: false, error: 'Untrusted desktop IPC sender.' };
    }
    try {
      if (!PUBLIC_CHANNELS.has(channel) && !await authorizeSession(MUTATION_CHANNELS.has(channel))) {
        return { success: false, error: 'Unauthorized: Sign in with an active ReconCentral account and the required role.' };
      }
      return await handler(event, ...args);
    } catch (err) {
      desktopLogger.error('ipc.handler.failed', err, { channel });
      return { success: false, error: err.message };
    }
  });
}

// ── IPC Handlers ─────────────────────────────────────────────────────────────
registerHandler('write-client-log', (e, entry = {}) => {
  const message = typeof entry.message === 'string' ? entry.message.slice(0, 2000) : '';
  if (!message) return { success: false, error: 'A short diagnostic message is required.' };
  const level = ['debug', 'info', 'warn', 'error'].includes(entry.level) ? entry.level : 'info';
  desktopLogger.write(level, 'renderer.' + level, message, { source: 'desktop-ui' });
  return { success: true };
});
registerHandler('open-diagnostics', async () => {
  fs.mkdirSync(DIAGNOSTICS_DIR, { recursive: true, mode: 0o700 });
  const error = await shell.openPath(DIAGNOSTICS_DIR);
  return error ? { success: false, error } : { success: true, path: DIAGNOSTICS_DIR };
});
registerHandler('get-config', () => loadConfig());
function configPatchError(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return 'Settings must be an object.';
  const has = key => Object.hasOwn(patch, key);
  if ((has('scheduledHour') || has('scheduledMinute')) &&
      !isValidScheduleTime(has('scheduledHour') ? patch.scheduledHour : 0, has('scheduledMinute') ? patch.scheduledMinute : 0)) {
    return 'Scheduled time must be a whole hour from 0 to 23 and a whole minute from 0 to 59.';
  }
  for (const key of ['scheduleEnabled', 'startAtLogin', 'runInBackground']) {
    if (has(key) && typeof patch[key] !== 'boolean') return `${key} must be true or false.`;
  }
  return null;
}

registerHandler('save-config', (e, config) => {
  const invalid = configPatchError(config);
  if (invalid) return { success: false, error: invalid };
  const stored = loadConfig();
  const merged = { ...stored, ...config };
  // A manually saved database URL is operator-entered: drop a stale analyst
  // read-only marker so the stored URL stays reusable by privileged roles.
  if ('databaseUrl' in config && String(config.databaseUrl || '') !== String(stored.databaseUrl || '')) {
    merged.databaseUrlRole = '';
  }
  const result = saveConfig(merged);
  if (result.success) applyStartAtLogin(merged);
  return result;
});

registerHandler('get-schedule-status', () => {
  const config = loadConfig();
  const nextRunAt = nextScheduledTime(config, new Date());
  return {
    success: true,
    enabled: config.scheduleEnabled !== false,
    scheduledHour: config.scheduledHour,
    scheduledMinute: config.scheduledMinute,
    lastScheduledRunDate: config.lastScheduledRunDate || null,
    scheduleState: config.scheduleState || null,
    nextRunAt: nextRunAt ? nextRunAt.toISOString() : null,
    startAtLogin: config.startAtLogin !== false,
    runInBackground: config.runInBackground !== false
  };
});

// ── Auto-Update IPC Handlers ─────────────────────────────────────────────────
registerHandler('app-get-version', () => ({
  success: true,
  version: app.getVersion()
}));
registerHandler('update-get-status', () => ({
  success: true,
  status: lastUpdateStatus,
  currentVersion: app.getVersion()
}));
registerHandler('update-check', async (event, opts = {}) => {
  if (!autoUpdater) {
    return { success: false, error: 'Updates are only available in the installed desktop app.' };
  }
  const started = await checkForAppUpdate(Boolean(opts?.manual));
  return started ? { success: true, status: lastUpdateStatus } : { success: false, error: 'Update check failed. It will be retried automatically.' };
});
registerHandler('update-download', async () => {
  if (!autoUpdater) {
    return { success: false, error: 'Updates are only available in the installed desktop app.' };
  }
  try {
    await autoUpdater.downloadUpdate();
    return { success: true };
  } catch (err) {
    return { success: false, error: err?.message || String(err) };
  }
});
registerHandler('update-install', () => {
  if (!autoUpdater) {
    return { success: false, error: 'Updates are only available in the installed desktop app.' };
  }
  if (withBrowserTask.busy || isWorkerExecutingJob || stagedExtraction.publicationInProgress) {
    return { success: false, error: 'An extraction or publication is running. Wait for it to finish, then restart to update.' };
  }
  if (lastUpdateStatus?.status !== 'downloaded') {
    return { success: false, error: 'No downloaded update is ready to install yet.' };
  }
  isQuitting = true; // the installer closes windows first; they must not hide to the tray
  loginHelper.dispose();
  autoUpdater.quitAndInstall(true, true);
  return { success: true };
});

// ── Live Browser Monitor & Automation Control Handlers ───────────────────────
registerHandler('browser-monitor-get-state', () => ({
  success: true,
  state: monitorState
}));

registerHandler('browser-monitor-screenshot', async () => {
  const activePage = activeEmbeddedPage || activeExternalPage;
  if (activePage && typeof activePage.screenshot === 'function') {
    try {
      const pngBuffer = await activePage.screenshot();
      const base64 = `data:image/png;base64,${pngBuffer.toString('base64')}`;
      broadcastMonitorState({ lastScreenshot: base64 });
      return { success: true, screenshot: base64 };
    } catch (err) {
      return { success: false, error: err.message };
    }
  }
  return { success: false, error: 'No active Seller Hub browser page to capture.' };
});

registerHandler('browser-monitor-set-visibility', (e, visible) => {
  const isVis = Boolean(visible);
  if (activeEmbeddedPage && typeof activeEmbeddedPage.setVisible === 'function') {
    activeEmbeddedPage.setVisible(isVis);
    if (isVis && typeof activeEmbeddedPage.layout === 'function') {
      activeEmbeddedPage.layout();
    }
  }
  broadcastMonitorState({ visible: isVis });
  return { success: true, visible: isVis };
});

registerHandler('browser-monitor-set-engine', (e, engine) => {
  // Flipkart login and extraction must share the same durable Chrome profile.
  // Do not route users back to the separate embedded Chromium partition.
  currentBrowserEngine = 'external';
  broadcastMonitorState({ engine: 'external' });
  return { success: true, engine: 'external' };
});

registerHandler('browser-monitor-set-dock-bounds', (e, rect) => {
  if (rect && ['x', 'y', 'width', 'height'].every(k => Number.isFinite(rect[k]))) {
    const zoom = e.sender.getZoomFactor();
    const [width, height] = mainWindow.getContentSize();
    const x = Math.max(0, Math.min(width, Math.round(rect.x * zoom)));
    const y = Math.max(0, Math.min(height, Math.round(rect.y * zoom)));
    currentDockBounds = {
      x, y,
      width: Math.max(0, Math.min(width - x, Math.round(rect.width * zoom))),
      height: Math.max(0, Math.min(height - y, Math.round(rect.height * zoom)))
    };
    if (activeEmbeddedPage && typeof activeEmbeddedPage.layout === 'function') {
      activeEmbeddedPage.layout();
    }
  }
  return { success: true };
});

// ── Authentication & Authorization IPC Handlers ─────────────────────────────
registerHandler('auth-login', async (e, { email, password, dbUrl }) => {
  try {
    if (!email || !password) {
      return { success: false, error: 'Email and password are required.' };
    }

    let fbResult;
    try {
      fbResult = await authenticateWithFirebase(email, password);
    } catch (fbErr) {
      const msg = fbErr.message === 'INVALID_LOGIN_CREDENTIALS' || fbErr.message === 'EMAIL_NOT_FOUND' || fbErr.message === 'INVALID_PASSWORD'
        ? 'Invalid email or password.'
        : `Firebase Auth error: ${fbErr.message}`;
      return { success: false, error: msg };
    }

    const firebaseUid = fbResult.localId;
    const userEmail = fbResult.email || email;
    const config = loadConfig();

    let dbUser = null;
    let provisionedDbUrl = dbUrl;
    let serverDatabaseUrl = '';
    let serverDatabaseAccess = '';

    // 1. Attempt to obtain verified authorization & database config across candidate ReconCentral endpoints with auto-failover
    for (const serverBase of CANDIDATE_API_SERVERS) {
      if (dbUser) break;
      const normalizedBase = serverBase.replace(/\/+$/, '').replace('payment.youthnic.shop', 'payments.youthnic.shop');
      try {
        // Try dedicated desktop-login endpoint first (handles user sync, role claims, and DB provisioning)
        let srvRes = await fetch(`${normalizedBase}/api/auth/desktop-login`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${fbResult.idToken}`,
            'Content-Type': 'application/json',
            'Accept': 'application/json'
          }
        });

        // Fallback to desktop-config endpoint if older version deployed
        if (!srvRes.ok && srvRes.status === 404) {
          srvRes = await fetch(`${normalizedBase}/api/auth/desktop-config`, {
            method: 'GET',
            headers: {
              'Authorization': `Bearer ${fbResult.idToken}`,
              'Accept': 'application/json'
            }
          });
        }

        if (srvRes.ok) {
          const srvData = await srvRes.json();
          if (srvData && srvData.success && srvData.user) {
            dbUser = srvData.user;
            serverDatabaseUrl = srvData.databaseUrl || '';
            serverDatabaseAccess = srvData.databaseAccess || '';
            const serverRole = String(srvData.user.role || '').trim().toLowerCase();
            if (serverRole === 'analyst') {
              // Do not retain a manually entered or legacy writer URL for analysts.
              provisionedDbUrl = '';
            } else if (srvData.databaseUrl && !dbUrl) {
              if (isDesktopReachableDbUrl(srvData.databaseUrl)) {
                provisionedDbUrl = srvData.databaseUrl;
              } else {
                // The API runs in Docker and may hand out its container-internal
                // DATABASE_URL (e.g. postgres:5432). Adopting it would brick DB
                // access with DNS errors, so it is ignored here.
                console.warn('[Desktop Auth] Ignored an unreachable database URL provisioned by the server. Set DESKTOP_DATABASE_URL on the API server, or configure the URL in Settings.');
              }
            }
            config.apiServerUrl = normalizedBase;
            saveConfig(config);

            // Reissue fresh ID token carrying newly updated role claim
            let tokenRenewed = false;
            if (srvData.customToken) {
              try {
                const customAuth = await exchangeFirebaseCustomToken(srvData.customToken);
                if (customAuth && customAuth.idToken) {
                  fbResult.idToken = customAuth.idToken;
                  if (customAuth.refreshToken) fbResult.refreshToken = customAuth.refreshToken;
                  tokenRenewed = true;
                }
              } catch (ctErr) {
                console.warn('[Desktop Auth] Custom token exchange warning:', ctErr.message);
              }
            }

            if (!tokenRenewed && fbResult.refreshToken) {
              try {
                const refreshed = await refreshFirebaseIdToken(fbResult.refreshToken);
                if (refreshed && refreshed.idToken) {
                  fbResult.idToken = refreshed.idToken;
                  if (refreshed.refreshToken) fbResult.refreshToken = refreshed.refreshToken;
                  tokenRenewed = true;
                }
              } catch (refreshErr) {
                console.warn('[Desktop Auth] Token refresh warning:', refreshErr.message);
              }
            }

            // Fail closed: do not persist session if role-claim token renewal failed
            if (!tokenRenewed) {
              return {
                success: false,
                error: 'Failed to refresh authentication token with newly assigned desktop role claims. Please verify your network connection and try logging in again.'
              };
            }
            break;
          }
        } else if (srvRes.status === 403) {
          const errData = await srvRes.json().catch(() => ({}));
          if (errData.code === 'ACCESS_NOT_GRANTED') {
            return {
              success: false,
              error: `User account '${userEmail}' authenticated in Firebase, but has not been granted access in ReconCentral. Please contact an administrator to add your email in Admin Center.`
            };
          }
          if (errData.error && errData.error.includes('not authorized')) {
            return { success: false, error: errData.error };
          }
        }
      } catch (srvErr) {
        console.warn(`[Desktop Auth] Candidate server ${normalizedBase} query failed:`, srvErr.message);
      }
    }

    // 2. Strict direct PostgreSQL verification only if candidate servers were unreachable
    const targetDbUrl = provisionedDbUrl || config.databaseUrl;
    if (!dbUser && targetDbUrl && firebaseUid) {
      const pool = new Pool({
        connectionString: targetDbUrl,
        ssl: { rejectUnauthorized: false }
      });
      try {
        const res = await pool.query(
          'SELECT id, username, email, role, firebase_uid FROM users WHERE firebase_uid = $1 LIMIT 1',
          [firebaseUid]
        );
        if (res.rows.length > 0) {
          dbUser = res.rows[0];
        }
      } catch (dbErr) {
        await pool.end();
        return { success: false, error: `Database connection error: ${dbErr.message}` };
      }
      await pool.end();
    }

    if (!dbUser) {
      return { success: false, error: `User authenticated in Firebase, but no corresponding account with verified UID was found in ReconCentral database (${userEmail}). Please sign in through ReconCentral web app first to link your account.` };
    }

    const authorizedRoles = ['admin', 'operator', 'analyst'];
    const normalizedDbRole = String(dbUser.role || '').toLowerCase().trim();
    if (!authorizedRoles.includes(normalizedDbRole)) {
      return {
        success: false,
        error: `Access denied. Your role (${dbUser.role || 'viewer'}) is not authorized to operate rate card scrapers or synchronize database records. Contact an administrator.`
      };
    }

    // An analyst-provisioned read-only URL must never silently become a later
    // privileged session's URL: every write would fail on that principal.
    const sessionDatabaseUrl = selectDesktopDatabaseUrlForSession({
      role: normalizedDbRole,
      manualUrl: dbUrl,
      serverUrl: serverDatabaseUrl,
      serverAccess: serverDatabaseAccess
    }) || (normalizedDbRole === 'analyst' ? '' : storedDatabaseUrlForRole(normalizedDbRole, config));

    // Strict invariant: Ensure the session token carries a verified role claim matching the DB user's role
    let tokenMatch = validateTokenRoleMatchesDatabase(fbResult.idToken, normalizedDbRole);

    // If the token lacks the role claim OR doesn't match the DB user's role, attempt refresh
    if (!tokenMatch.valid && fbResult.refreshToken) {
      try {
        const refreshed = await refreshFirebaseIdToken(fbResult.refreshToken);
        if (refreshed && refreshed.idToken) {
          fbResult.idToken = refreshed.idToken;
          if (refreshed.refreshToken) fbResult.refreshToken = refreshed.refreshToken;
          tokenMatch = validateTokenRoleMatchesDatabase(fbResult.idToken, normalizedDbRole);
        }
      } catch (refErr) {
        console.warn('[Desktop Auth] Final token refresh warning:', refErr.message);
      }
    }

    if (!tokenMatch.valid) {
      return {
        success: false,
        error: `Authentication failed: The issued session token role ('${tokenMatch.tokenRole || 'none'}') does not match verified database role ('${normalizedDbRole}'). Please sign in through ReconCentral web app or verify user role in Admin Center.`
      };
    }

    const session = {
      authenticated: true,
      user: {
        id: dbUser.id,
        username: dbUser.username || userEmail.split('@')[0],
        email: dbUser.email || userEmail,
        role: normalizedDbRole,
        firebase_uid: firebaseUid
      },
      idToken: fbResult.idToken,
      refreshToken: fbResult.refreshToken,
      authorizedAt: new Date().toISOString()
    };

    if (normalizedDbRole === 'analyst' || (sessionDatabaseUrl && sessionDatabaseUrl !== config.databaseUrl)) {
      config.databaseUrl = sessionDatabaseUrl;
      // Remember which role provisioned this URL so a later session of a
      // different role cannot silently reuse it (analyst URLs are read-only).
      config.databaseUrlRole = sessionDatabaseUrl ? normalizedDbRole : '';
      const savedConfig = saveConfig(config);
      if (!savedConfig.success) return savedConfig;
    }
    stagedExtraction.resetForAuthChange();
    const savedSession = saveAuthSession(session);
    if (!savedSession.success) return savedSession;
    await closeDesktopPool();
    setDesktopDatabaseAccess(normalizedDbRole, sessionDatabaseUrl);

    // Cloud API worker engine handles all database access securely
    startWorkerEngine(session).catch(e => console.warn('[Worker Engine] Start error:', e.message));

    return { success: true, session: publicSession(session), databaseConfigured: true };
  } catch (err) {
    desktopLogger.error('auth.login_failed', err);
    return { success: false, error: err.message };
  }
});

registerHandler('get-marketplaces', () => {
  const list = SUPPORTED_MARKETPLACES.map(m => {
    const cookiesPath = getMarketplaceCookiesPath(m.id);
    const profileDir = getMarketplaceBrowserProfilePath(m.id);
    let cookieCount = 0;
    let lastSavedAt = null;
    try {
      const stored = loadMarketplaceCookieSnapshot(cookiesPath, m.id, 'session_status');
      cookieCount = Array.isArray(stored) ? stored.length : 0;
      if (fs.existsSync(cookiesPath)) lastSavedAt = fs.statSync(cookiesPath).mtime.toISOString();
    } catch {}
    return {
      ...m,
      hasCookies: cookieCount > 0,
      cookieCount,
      lastSavedAt,
      // This marker records the last app-confirmed state; the current portal
      // session is only authoritative after Chromium is opened and inspected.
      profileState: readSellerHubProfileState(profileDir),
      cookiesPath
    };
  });
  return { success: true, marketplaces: list };
});

registerHandler('get-marketplace-accounts', async () => {
  const session = loadAuthSession();
  const config = loadConfig();
  if (!session || !session.idToken) {
    return { success: false, error: 'Not authenticated with ReconCentral.' };
  }

  for (const serverBase of CANDIDATE_API_SERVERS) {
    const normalizedBase = serverBase.replace(/\/+$/, '').replace('payment.youthnic.shop', 'payments.youthnic.shop');
    try {
      const res = await fetch(`${normalizedBase}/api/marketplace-accounts`, {
        headers: { 'Authorization': `Bearer ${session.idToken}`, 'Accept': 'application/json' }
      });
      if (res.ok) {
        const body = await res.json();
        const accounts = Array.isArray(body) ? body : (body.accounts || []);
        return { success: true, accounts };
      }
    } catch {}
  }

  return { success: false, error: 'Could not connect to ReconCentral API to fetch marketplace accounts.' };
});

registerHandler('auth-get-session', async () => {
  const session = await authorizeSession();
  if (session) {
    saveAuthSession(session);
    if (!workerEngine.active && session.authenticated) {
      startWorkerEngine(session).catch(e => console.warn('[Worker Engine] Session restore start error:', e.message));
    }
  }
  return publicSession(session);
});
registerHandler('auth-logout', async () => {
  loginHelper.close();
  stopWorkerEngine();
  const cleared = clearAuthSession();
  await closeDesktopPool();
  setDesktopDatabaseAccess(null);
  try {
    const { session: electronSession } = require('electron');
    if (electronSession) {
      for (const mp of SUPPORTED_MARKETPLACES) {
        // Seller Hub sign-in is independent from the ReconCentral account.
        // Keep the scheduled Flipkart, Shopsy and Myntra accounts authenticated across desktop sign-out.
        if (ACCOUNT_IDS.some(account => portalPartition(mp.id) === portalPartition(account))) continue;
        const part = electronSession.fromPartition(`persist:marketplace-${mp.id}`);
        if (part?.clearStorageData) {
          await part.clearStorageData({ storages: ['cookies'] }).catch(() => {});
        }
      }
    }
  } catch {}
  // An undeleted session file keeps working tokens on disk that session
  // restoration would sign straight back in with: never claim a clean
  // deauthorization when the removal failed.
  if (!cleared.success) {
    return {
      success: false,
      error: `Sign-out incomplete: the saved session could not be removed (${cleared.error}). Retry sign-out, or lock this PC until the session file can be deleted.`
    };
  }
  return { success: true };
});

registerHandler('auth-verify-db', async (e, dbUrl) => {
  const { testDatabaseConnection } = await import('./db.js');
  return await testDatabaseConnection(dbUrl || storedDatabaseUrlForRole(loadAuthSession()?.user?.role, loadConfig()));
});

registerHandler('test-db-connection', async (e, customUrl) => {
  const baseUrl = await getActiveBackendUrl(true);
  try {
    const res = await fetch(`${baseUrl}/api/health`, { headers: { 'Accept': 'application/json' } });
    if (res.ok) {
      return { success: true, db: 'ReconCentral Cloud API', message: `Connected to ${baseUrl}` };
    }
    return { success: false, error: `ReconCentral API returned HTTP ${res.status}` };
  } catch (err) {
    return { success: false, error: `Cannot reach ReconCentral API at ${baseUrl}: ${err.message}` };
  }
});
registerHandler('interactive-login', async (e, marketplace) => {
  const result = await withBrowserTask(() => executeInteractiveLogin(marketplace));
  if (result?.success) agent.setSignedIn(result.marketplace, true);
  return result;
});
registerHandler('get-agent-status', () => ({ success: true, signInRequired: agent.signInRequired() }));
registerHandler('login-helper-open', () => {
  if (smokeOutput) return { success: false, error: 'The saved-login pop-up is not available in smoke-test mode.' };
  loginHelper.open({ focus: true });
  return { success: true };
});

registerHandler('clear-marketplace-session', async (e, marketplace) => {
  if (withBrowserTask.busy) {
    return { success: false, error: 'A browser task is running. Finish or stop it before purging session cookies.' };
  }
  return await withBrowserTask(async () => {
    const targetId = (typeof marketplace === 'string' ? marketplace : marketplace?.marketplace || marketplace?.id) || 'flipkart_shopsy';
    const isFlipkart = ['flipkart_shopsy','flipkart','shopsy','both'].includes(targetId);
    await externalBrowserSession.close({
      profileKey: getMarketplaceBrowserProfilePath(targetId),
      reason: 'cookie-reset'
    });
    const cookiesPath = getMarketplaceCookiesPath(targetId);
    const profilePath = getMarketplaceBrowserProfilePath(targetId);
    const snapshotPaths = isFlipkart ? [cookiesPath, COOKIES_PATH] : [cookiesPath];
    try {
      await withBrowserProfileOwnership(profilePath, async () => {
        try {
          if (isFlipkart) manualFlipkartLoginManager?.close();
          const { session: electronSession } = require('electron');
          if (electronSession) {
            const part = electronSession.fromPartition(portalPartition(targetId));
            if (part?.clearStorageData) await part.clearStorageData();
          }
        } catch (error) {
          throw new Error(`Failed to clear in-memory partition cookies: ${error.message}`);
        }
        await clearEncryptedCookieSnapshotsAsync(snapshotPaths, {
          clearProfile: async () => {
            await fs.promises.rm(profilePath, { recursive: true, force: true });
            try {
              await fs.promises.lstat(profilePath);
              throw new Error('Could not remove the persistent marketplace browser profile.');
            } catch (error) {
              if (error?.code !== 'ENOENT') throw error;
            }
          }
        });
      });
    } catch (err) {
      return { success: false, error: `Failed to clear marketplace cookies and browser profile: ${err.message}` };
    }
    agent.setSignedIn(isFlipkart ? 'flipkart_shopsy' : targetId, false, 'The saved session was cleared on this PC.');
    return { success: true, marketplace: targetId };
  });
});

registerHandler('start-scrape', async (e, options) => {
  if (stagedExtraction.publicationInProgress) return { success: false, error: 'Rate publication is in progress. Wait for it to finish before starting another extraction.' };
  if (withBrowserTask.busy) return { success: false, error: 'A browser task is already running.' };
  const startedAt = Date.now();
  const config = loadConfig();
  const selectedBrand = options?.brand || 'all';
  const verticalSelection = resolveScrapeVerticals({
    requestedVerticals: options?.verticals,
    configuredVerticals: [],
    brand: selectedBrand,
    marketplace: options?.marketplace || config.marketplace
  });
  const mergedOptions = {
    ...config,
    marketplace: options?.marketplace || config.marketplace,
    visible: options?.visible === true,
    brand: selectedBrand,
    scopeVerticals: verticalSelection.scopeVerticals,
    requiredVerticals: verticalSelection.requiredVerticals
  };
  desktopLogger.info('scrape.started', 'Seller Hub extraction started.', {
    marketplace: mergedOptions.marketplace, brand: mergedOptions.brand,
    mode: mergedOptions.visible ? 'visible' : 'background'
  });
  const targetChannel = String(mergedOptions.marketplace || '').toLowerCase().trim();
  const mpConfig = SUPPORTED_MARKETPLACES.find(m => m.id === targetChannel || m.marketplace === targetChannel);
  if (mpConfig && !mpConfig.hasScraper) {
    return {
      success: false,
      error: `Scraper worker is not yet implemented for ${mpConfig.name}. Automated scrapers are currently active for Flipkart & Shopsy; other channels are scheduled for Phase 2.`
    };
  }
  // A new run supersedes the previous staging; a failed run must not leave old cards syncable.
  stagedExtraction.cards = [];
  stagedExtraction.coverage = null;
  stagedExtraction.invalidateReview();
  supersedeReviews(getStagingDb(USER_DATA_DIR), loadAuthSession().user.firebase_uid);
  const jobAuthGeneration = stagedExtraction.authGeneration;
  const progress = (msg) => {
    desktopLogger.info('scrape.progress', msg, { marketplace: mergedOptions.marketplace });
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('scrape-progress', msg);
  };
  // Reported in the background so the review opens at once; the outcome appears in the progress log.
  // scopeVerticals is non-empty only for an explicit vertical selection (configuredVerticals is [] here).
  const reportManualRun = ({ coverage, ...run }) => void reportManualExtraction({
    ...run, marketplace: mergedOptions.marketplace, startedAt: new Date(startedAt), jobAuthGeneration, send: progress,
    sellerAccount: String(mergedOptions.seller_account || mergedOptions.sellerAccount || 'default').trim() || 'default',
    scope: { brand: mergedOptions.brand, verticals: verticalSelection.scopeVerticals, coverage }
  }).catch(err => desktopLogger.warn('scrape.manual_report_failed', `Manual run could not be reported: ${err.message}`));
  const result = await withBrowserTask(() => executeScrapeProcess(mergedOptions, progress));
  if (!result.success) {
    desktopLogger.error('scrape.failed', result.error || 'Extraction failed.', {
      marketplace: mergedOptions.marketplace, errorCode: result.errorCode || null, durationMs: Date.now() - startedAt
    });
    // Myntra staged captures never create Flipkart/Shopsy manual jobs.
    if (!String(mergedOptions.marketplace || '').startsWith('myntra')) {
      if (isSellerHubSignInError(result.error)) agent.setSignedIn('flipkart_shopsy', false, result.error);
      reportManualRun({ error: isSellerHubSignInError(result.error) ? 'Seller Hub sign-in required' : (result.error || 'Manual extraction failed.'), coverage: result.coverage });
    } else if (isMyntraSignInError(result)) {
      agent.setSignedIn(targetChannel, false, result.error);
    }
    return result;
  }
  // Re-verify the signed-in account AFTER the long browser run, then re-check the
  // generation: an account switch during that await must discard the results.
  const sessionStillValid = await authorizeSession();
  if (!sessionStillValid || jobAuthGeneration !== stagedExtraction.authGeneration) {
    if (result?.myntraStaged) removeStagedCapture(result.files);
    desktopLogger.warn('scrape.results_discarded', 'Account changed before extracted results could be staged.', {
      marketplace: mergedOptions.marketplace, durationMs: Date.now() - startedAt
    });
    return {
      success: false,
      error: 'The account changed or the session ended while the extraction was running. Results were discarded; run the extraction again.'
    };
  }
  if (result.myntraStaged) {
    // Myntra logistics PDFs are staged on disk with their own report; there
    // are no review cards to persist or publish through the card flow.
    agent.setSignedIn(result.account, true);
    queueMyntraCapture(result);
    void agent.flush();
    desktopLogger.info('scrape.myntra_staged', 'Myntra logistics capture staged locally.', {
      marketplace: mergedOptions.marketplace, account: result.account,
      sellerId: result.sellerId, reportPath: result.reportPath, durationMs: Date.now() - startedAt,
    });
    return { success: true, myntraStaged: true, account: result.account, sellerId: result.sellerId, reportPath: result.reportPath, comparisons: result.comparisons, files: result.files };
  }
  agent.setSignedIn('flipkart_shopsy', true);
  try {
    persistReview(normalizeScrapedCards(result.data), sessionStillValid, result.coverage || null);
  } catch (stageErr) {
    desktopLogger.error('scrape.staging_failed', stageErr, {
      marketplace: mergedOptions.marketplace, observationCount: result.data?.length || 0,
      durationMs: Date.now() - startedAt
    });
    reportManualRun({ error: `Extraction review staging failed: ${stageErr.message}`, coverage: result.coverage });
    return { success: false, error: `Extraction review staging failed: ${stageErr.message}` };
  }
  desktopLogger.info('scrape.staged', 'Extraction passed validation and was saved for review.', {
    marketplace: mergedOptions.marketplace, observationCount: result.data?.length || 0,
    cardCount: stagedExtraction.cards.length, durationMs: Date.now() - startedAt,
    coverageComplete: result.coverage?.complete ?? false,
    unavailableConfiguredVerticals: result.coverage?.unavailableConfiguredVerticals || []
  });
  reportManualRun({ cards: stagedExtraction.cards, coverage: result.coverage });
  return { ...result, rateCards: stagedExtraction.cards };
});

// Brand & FSN Live Catalog Inspection (Via API)
registerHandler('get-brand-fsn-catalog', async () => {
  const session = loadAuthSession();
  try {
    const res = await fetchBrandCatalogFromApi(session);
    if (res && res.success && Array.isArray(res.catalog)) {
      return { success: true, catalog: res.catalog };
    }
    return { success: false, error: res?.error || 'Failed to fetch catalog from API', catalog: [] };
  } catch (err) {
    console.warn('[get-brand-fsn-catalog] API fetch error:', err.message);
    return { success: false, error: err.message, catalog: [] };
  }
});

// Full Brand-Wise Preview (Flipkart & Shopsy)
registerHandler('get-ratecard-preview', async (e, options = {}) => {
  if (!stagedExtraction.cards.length) {
    const session = loadAuthSession();
    const review = recoverReview(getStagingDb(USER_DATA_DIR), session.user.firebase_uid);
    if (review) {
      stagedExtraction.cards = review.cards;
      stagedExtraction.coverage = review.coverage || null;
      stagedExtraction.invalidateReview();
    }
  }
  if (!stagedExtraction.cards.length) {
    return {
      success: false,
      rateCards: [],
      canSync: false,
      error: 'No successful local extraction is staged. Run the scraper before reviewing rate changes.'
    };
  }
  try {
    const sellerAccount = resolveSellerAccountForRateCards(stagedExtraction.cards, options.seller_account);
    if (!/^[a-z0-9][a-z0-9_-]{0,49}$/i.test(sellerAccount) || sellerAccount === 'all') {
      return { success: false, error: 'Choose one valid seller account for the rate review.' };
    }
    const rateCards = stagedExtraction.cards.filter(card => (card.seller_account || 'default') === sellerAccount);
    const targetMp = String(options.marketplace || options.channel || 'flipkart').toLowerCase().trim();
    if (!['flipkart', 'shopsy'].includes(targetMp)) {
      return { success: false, error: 'Choose Flipkart or Shopsy for a separate rate review.' };
    }
    const filteredRateCards = filterRateCardsByChannel(targetMp, rateCards);
    const missingCategories = missingFsnCategoriesForMarketplace(stagedExtraction.coverage, targetMp);
    const uncoveredCategories = uncoveredCategoriesForMarketplace(stagedExtraction.coverage, targetMp);
    const coverageKnown = hasKnownMarketplaceFsnCoverage(stagedExtraction.coverage, targetMp);
    return {
      success: true,
      rateCards: filteredRateCards,
      canSync: coverageKnown && filteredRateCards.length > 0 &&
        blockingUncoveredCategoriesForMarketplace(stagedExtraction.coverage, targetMp).length === 0,
      coverage: stagedExtraction.coverage,
      coverageKnown,
      missingFsnCategories: missingCategories,
      uncoveredCategories
    };
  } catch (err) {
    desktopLogger.error('rate-review.preview_failed', err, {
      marketplace: options.marketplace || options.channel || 'flipkart'
    });
    return { success: false, error: err.message };
  }
});

// Change Detection against ReconCentral Cloud Backend API
registerHandler('detect-brand-rate-changes', async (e, submitted, options = {}) => {
  const cards = selectStagedCards(stagedExtraction.cards, submitted);
  if (!cards) return { success: false, error: 'Review a successful staged extraction first.' };
  if (new Set(cards.map(card => card.marketplace)).size !== 1) {
    return { success: false, error: 'Review Flipkart and Shopsy separately.' };
  }
  let sellerAccount;
  try { sellerAccount = resolveSellerAccountForRateCards(cards, options.seller_account); }
  catch (err) { return { success: false, error: err.message }; }
  if (stagedExtraction.publicationInProgress) {
    return { success: false, error: 'Rate publication is in progress. Wait for it to finish before starting another comparison.' };
  }
  const reviewRequest = beginStagedRateReview(stagedExtraction, cards, sellerAccount);
  try {
    const result = await reviewRatesViaApi(loadAuthSession(), cards, sellerAccount);
    if (!stageRateReviewIfCurrent(stagedExtraction, reviewRequest, cards, sellerAccount, result)) {
      return { success: false, stale: true, error: 'This comparison was superseded by a newer preview. Refresh the PostgreSQL comparison.' };
    }
    desktopLogger.info('rate-review.compared', 'PostgreSQL comparison completed.', {
      marketplace: cards[0].marketplace, cardCount: cards.length,
      changeCount: result.changesCount, anomalyCount: result.anomaliesCount,
      publishable: result.publishable
    });
    return { success: true, ...result };
  } catch (err) {
    if (isCurrentStagedRateReview(stagedExtraction, reviewRequest, cards, sellerAccount)) {
      stagedExtraction.invalidateReview();
    }
    desktopLogger.error('rate-review.comparison_failed', err);
    return { success: true, changes: [], changesCount: 0, anomaliesCount: 0, dbAvailable: false, comparisonError: err.message };
  }
});

registerHandler('sync-brand-rate-cards', async (e, submitted, options = {}) => {
  const authGeneration = stagedExtraction.authGeneration;
  const cards = selectStagedCards(stagedExtraction.cards, submitted);
  const review = stagedExtraction.review;
  const reviewGeneration = stagedExtraction.reviewGeneration;
  const isCurrent = () => authGeneration === stagedExtraction.authGeneration &&
    reviewGeneration === stagedExtraction.reviewGeneration && stagedExtraction.review === review;
  const uncoveredCategories = blockingUncoveredCategoriesForMarketplace(stagedExtraction.coverage, cards?.[0]?.marketplace);
  const coverageKnown = hasKnownMarketplaceFsnCoverage(stagedExtraction.coverage, cards?.[0]?.marketplace);
  let sellerAccount;
  try { sellerAccount = resolveSellerAccountForRateCards(cards, options.seller_account); }
  catch (err) { return { success: false, error: err.message }; }
  if (!cards || new Set(cards.map(card => card.marketplace)).size !== 1 ||
      !review || review.payload !== JSON.stringify(cards) || review.sellerAccount !== sellerAccount) {
    return { success: false, error: 'Review the selected staged cards against PostgreSQL before committing.' };
  }
  if (!review.publishable || !review.fingerprints?.[cards[0].marketplace]) {
    return { success: false, error: 'Publication is disabled because the backend did not return a review fingerprint. Refresh after the backend review update.' };
  }
  if (!coverageKnown) {
    return { success: false, error: 'Publication blocked: extraction coverage is unknown. Run a fresh extraction with the current app.' };
  }
  if (uncoveredCategories.length) {
    return { success: false, error: `Publication blocked: configured categories were not included in this extraction: ${uncoveredCategories.join(', ')}.` };
  }
  if (!stagedExtraction.beginPublication()) {
    return { success: false, error: 'Another rate publication is already in progress. Wait for it to finish.' };
  }
  try {
    const result = await publishReviewedRatesViaApi(loadAuthSession(), cards, review.fingerprints, review.sellerAccount, isCurrent, options.effectiveDate);
    stagedExtraction.invalidateReview();
    desktopLogger.info(result.updated ? 'rate-review.published' : 'rate-review.unchanged',
      result.message || 'Reviewed rates are unchanged.', {
        marketplace: cards[0].marketplace, cardCount: cards.length,
        changeCount: result.changesCount || 0, version: result.versionName || null
      });
    if (result.updated && Notification.isSupported()) {
      const flagged = review?.anomaliesCount || 0;
      const count = result.changesCount || 0;
      new Notification({
        title: flagged ? 'Rate Card Published — review flagged changes' : 'Rate Card Published',
        body: `${count} fee change${count === 1 ? '' : 's'} published for ${cards[0].marketplace} (${result.versionName || 'new version'})` +
          (flagged ? ` — ${flagged} flagged as significant.` : '.'),
      }).show();
    }
    return { success: true, result };
  } catch (err) {
    desktopLogger.error('rate-review.publish_failed', err, { marketplace: cards[0].marketplace });
    return { success: false, error: err.message };
  } finally {
    stagedExtraction.endPublication();
  }
});

// Export 6-Sheet Desktop Excel (.xlsx)
registerHandler('export-desktop-excel', async (e, customPath) => {
  const session = loadAuthSession();
  if (!session || !session.authenticated || !isAuthorizedDesktopRole(session?.user?.role)) {
    return { success: false, error: 'Unauthorized: Active ReconCentral session required.' };
  }
  const config = loadConfig();
  if (config.databaseUrl) process.env.DATABASE_URL = config.databaseUrl;
  try {
    const { generateBrandwiseRateCardExcel, DEFAULT_EXCEL_PATH } = await import('./excelExport.js');
    const { getDesktopPool } = await import('./db.js');
    const pool = getDesktopPool(config.databaseUrl);
    const targetPath = customPath || DEFAULT_EXCEL_PATH;
    const result = await generateBrandwiseRateCardExcel(targetPath, pool);
    return { success: true, ...result };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Open File in Native App (Excel)
/**
 * IPC handler to open the rate card Excel file with the native desktop spreadsheet viewer.
 * Auto-generates the workbook if missing, and captures viewer launch errors.
 *
 * @param {Electron.IpcMainInvokeEvent} e - IPC invoke event.
 * @param {string} [targetPath] - Optional custom path to Excel file.
 * @returns {Promise<{success: boolean, filePath?: string, error?: string}>}
 */
registerHandler('open-excel-file', async (e, targetPath) => {
  try {
    const { DEFAULT_EXCEL_PATH, generateBrandwiseRateCardExcel } = await import('./excelExport.js');
    let filePath = targetPath || DEFAULT_EXCEL_PATH;
    if (!fs.existsSync(filePath)) {
      const jsonAlt = filePath.replace(/\.xlsx$/, '.json');
      if (fs.existsSync(jsonAlt)) filePath = jsonAlt;
    }
    if (!fs.existsSync(filePath)) {
      try {
        const config = loadConfig();
        const { getDesktopPool } = await import('./db.js');
        const pool = getDesktopPool(config.databaseUrl);
        await generateBrandwiseRateCardExcel(DEFAULT_EXCEL_PATH, pool);
        if (fs.existsSync(DEFAULT_EXCEL_PATH)) filePath = DEFAULT_EXCEL_PATH;
      } catch (genErr) {
        desktopLogger.warn('excel.auto_generate_failed', genErr.message);
      }
    }
    if (fs.existsSync(filePath)) {
      const openErr = await shell.openPath(filePath);
      if (openErr) {
        return { success: false, error: `Could not launch viewer: ${openErr}` };
      }
      return { success: true, filePath };
    }
    return { success: false, error: `File not found on disk: ${filePath}. Click "Export Excel" to generate it.` };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Extensible: Download Database Details (Orders, RateCards, Returns)
registerHandler('download-database-details', async (e, tableName, options = {}) => {
  const session = loadAuthSession();
  if (!session || !session.authenticated || !isAuthorizedDesktopRole(session?.user?.role)) {
    return { success: false, error: 'Unauthorized: Active ReconCentral operator or admin session required.' };
  }
  const config = loadConfig();
  if (config.databaseUrl) process.env.DATABASE_URL = config.databaseUrl;
  try {
    const { downloadTableDetails, ALLOWED_TABLES } = await import('./db.js');
    const safeTable = typeof tableName === 'string' ? tableName.trim().toLowerCase() : '';
    if (!ALLOWED_TABLES.has(safeTable)) {
      throw new Error(`Table "${tableName}" is not allowed for desktop query.`);
    }
    const safeOptions = {
      filters: options?.filters && typeof options.filters === 'object' && !Array.isArray(options.filters) ? options.filters : {},
      orderBy: typeof options?.orderBy === 'string' ? options.orderBy.trim() : 'id DESC',
      limit: Math.min(Math.max(1, parseInt(options?.limit, 10) || 500), 5000)
    };
    const data = await downloadTableDetails(safeTable, safeOptions);
    return { success: true, ...data };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Extensible: Upload Database Updates / Upserts
registerHandler('upload-database-details', async (e, tableName, rows = [], keyColumns = ['id']) => {
  const session = loadAuthSession();
  if (!session || !session.authenticated || !isAuthorizedMutationRole(session?.user?.role)) {
    return { success: false, error: 'Unauthorized: Active ReconCentral operator or admin session required.' };
  }
  const config = loadConfig();
  if (config.databaseUrl) process.env.DATABASE_URL = config.databaseUrl;
  try {
    const { uploadTableUpdates, ALLOWED_TABLES } = await import('./db.js');
    const safeTable = typeof tableName === 'string' ? tableName.trim().toLowerCase() : '';
    if (!ALLOWED_TABLES.has(safeTable)) {
      throw new Error(`Table "${tableName}" is not allowed for desktop upload.`);
    }
    if (!Array.isArray(rows) || rows.length === 0) {
      return { success: true, updated: 0 };
    }
    const safeKeyColumns = (Array.isArray(keyColumns) ? keyColumns : ['id']).filter(k => typeof k === 'string');
    const result = await uploadTableUpdates(safeTable, rows, safeKeyColumns);
    return { success: true, ...result };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

registerHandler('export-file', async (e, format, data) => {
  const { filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'Export Scraped Rate Cards',
    defaultPath: `ratecards_export_${Date.now()}.${format}`,
    filters: [{ name: format.toUpperCase(), extensions: [format] }]
  });

  if (filePath) {
    fs.writeFileSync(filePath, format === 'json' ? JSON.stringify(data, null, 2) : String(data));
    return { success: true, filePath };
  }
  return { success: false };
});
