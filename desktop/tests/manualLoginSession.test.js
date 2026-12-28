import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import properLockfile from 'proper-lockfile';
import { createManualLoginWindowManager, normalizeElectronSessionCookies } from '../manualLoginWindow.js';
import { FLIPKART_DASHBOARD_URL, FLIPKART_MANUAL_LOGIN_URL, inspectFlipkartLoginState } from '../portalSession.js';
import { waitForFlipkartAuthenticatedPage } from '../portalLoginWaiter.js';
import { scrapeFlipkartRateCards } from '../portalScraper.js';
import { readSellerHubProfileState, writeSellerHubProfileState } from '../portalProfileState.js';
import { invokeProgressSafely } from '../safeProgress.js';
import { clearEncryptedCookieSnapshot, clearEncryptedCookieSnapshotsAsync, decryptVaultData, deleteEncryptedCookies, encryptVaultData, getCookieVaultGeneration, getCookieVaultLockPath, getVaultMasterKey, loadEncryptedCookies, saveEncryptedCookies } from '../cookieVault.js';
import { persistDesktopUserDataDirChoice, resolveDesktopUserDataDir, resolveFlipkartBrowserProfileDir } from '../userDataPaths.js';

const DESKTOP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('desktop app and standalone login helper share one Windows Seller Hub profile', () => {
  const appData = path.join(os.tmpdir(), 'shared-seller-hub-roaming');
  const legacyProfile = path.join(appData, 'reconcentral-ratecard-worker', 'browser-profiles', 'flipkart_shopsy');
  const legacyCookieStore = path.join(legacyProfile, 'Default', 'Network', 'Cookies');
  const canonicalProfile = path.join(appData, 'ReconCentral RateCard Worker', 'browser-profiles', 'flipkart_shopsy');
  const existing = new Set([legacyCookieStore]);
  const env = { APPDATA: appData };
  const userDataDir = resolveDesktopUserDataDir({ env, platform: 'win32' });
  const desktopProfile = resolveFlipkartBrowserProfileDir({ userDataDir, env, platform: 'win32', allowLegacyProfile: true, existsSync: value => existing.has(value) });
  const helperProfile = resolveFlipkartBrowserProfileDir({ env, platform: 'win32', existsSync: value => existing.has(value) });

  assert.equal(userDataDir, path.join(appData, 'ReconCentral RateCard Worker'));
  assert.equal(desktopProfile, legacyProfile);
  assert.equal(helperProfile, desktopProfile);
  existing.add(path.join(canonicalProfile, 'Default', 'Cookies'));
  assert.equal(resolveFlipkartBrowserProfileDir({ userDataDir, env, platform: 'win32', allowLegacyProfile: true, existsSync: value => existing.has(value) }), canonicalProfile);
});

test('Windows upgrades keep the existing desktop auth, config, and review data root', () => {
  const appData = path.join(os.tmpdir(), 'rcw-windows-data-root-fixture');
  const legacy = path.join(appData, 'reconcentral-ratecard-worker');
  const canonical = path.join(appData, 'ReconCentral RateCard Worker');
  const existing = new Set([
    path.join(legacy, 'auth-session.json'),
    path.join(legacy, 'worker-config.json'),
    path.join(legacy, 'staging.db'),
    path.join(canonical, 'cookies.json'),
    path.join(legacy, 'browser-profiles', 'flipkart_shopsy', 'Default', 'Network', 'Cookies')
  ]);
  const userDataDir = resolveDesktopUserDataDir({
    env: { APPDATA: appData },
    platform: 'win32',
    existsSync: value => existing.has(value),
    readFileSync: () => ''
  });

  assert.equal(userDataDir, legacy, 'new cookie snapshots alone must not displace the established app state');
  assert.equal(resolveFlipkartBrowserProfileDir({
    userDataDir,
    env: { APPDATA: appData },
    platform: 'win32',
    allowLegacyProfile: true,
    existsSync: value => existing.has(value)
  }), path.join(legacy, 'browser-profiles', 'flipkart_shopsy'),
  'the migrated app data root must continue using the established Seller Hub profile');
});

test('the selected Windows data root remains stable after sign-out removes its auth session', () => {
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-windows-root-sticky-'));
  const legacy = path.join(appData, 'reconcentral-ratecard-worker');
  const canonical = path.join(appData, 'ReconCentral RateCard Worker');
  const marker = path.join(canonical, '.desktop-user-data-root');
  const env = { APPDATA: appData };

  try {
    fs.mkdirSync(legacy, { recursive: true });
    fs.mkdirSync(canonical, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'auth-session.json'), 'encrypted-fixture');
    fs.writeFileSync(path.join(legacy, 'worker-config.json'), '{}');

    assert.equal(persistDesktopUserDataDirChoice({ env, platform: 'win32' }), legacy);
    assert.equal(fs.readFileSync(marker, 'utf8').trim(), 'legacy');

    fs.unlinkSync(path.join(legacy, 'auth-session.json'));
    assert.equal(resolveDesktopUserDataDir({ env, platform: 'win32' }), legacy,
      'sign-out must keep the selected root even when it removes the auth session');
  } finally {
    const relative = path.relative(path.resolve(os.tmpdir()), path.resolve(appData));
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), 'fixture cleanup must stay inside the OS temp directory');
    fs.rmSync(appData, { recursive: true, force: true });
  }
});

test('Windows data-root selection prefers current app state and user overrides stay isolated', () => {
  const appData = path.join(os.tmpdir(), 'rcw-windows-root-precedence');
  const legacy = path.join(appData, 'reconcentral-ratecard-worker');
  const canonical = path.join(appData, 'ReconCentral RateCard Worker');
  const existing = new Set([
    path.join(legacy, 'auth-session.json'),
    path.join(legacy, 'worker-config.json'),
    path.join(legacy, 'staging.db'),
    path.join(canonical, 'auth-session.json'),
    path.join(canonical, 'worker-config.json')
  ]);
  const existsSync = value => existing.has(value) || value === legacy || value === canonical;
  const readFileSync = () => '';
  const sessionTimes = new Map([
    [path.join(legacy, 'auth-session.json'), 10],
    [path.join(canonical, 'auth-session.json'), 20]
  ]);
  const statSync = value => {
    if (!sessionTimes.has(value)) throw Object.assign(new Error('missing fixture metadata'), { code: 'ENOENT' });
    return { mtimeMs: sessionTimes.get(value) };
  };

  assert.equal(resolveDesktopUserDataDir({ env: { APPDATA: appData }, platform: 'win32', existsSync, readFileSync, statSync }), canonical,
    'the newest canonical auth session must win even when legacy contains more app-state files');
  sessionTimes.set(path.join(legacy, 'auth-session.json'), 30);
  assert.equal(resolveDesktopUserDataDir({ env: { APPDATA: appData }, platform: 'win32', existsSync, readFileSync, statSync }), legacy,
    'the newest legacy auth session must win when it was the last one written');
  assert.equal(resolveDesktopUserDataDir({
    env: { APPDATA: appData, RECONCENTRAL_USER_DATA: path.join(appData, 'isolated') },
    platform: 'win32', existsSync, readFileSync
  }), path.join(appData, 'isolated'), 'explicit test/portable data overrides must bypass migration selection');
});

test('a stale Windows legacy-root marker is repaired before the app selects canonical state', () => {
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-windows-root-repair-'));
  const legacy = path.join(appData, 'reconcentral-ratecard-worker');
  const canonical = path.join(appData, 'ReconCentral RateCard Worker');
  const marker = path.join(canonical, '.desktop-user-data-root');
  const env = { APPDATA: appData };

  try {
    fs.mkdirSync(canonical, { recursive: true });
    fs.writeFileSync(marker, 'legacy\n');
    assert.equal(persistDesktopUserDataDirChoice({ env, platform: 'win32' }), canonical);
    assert.equal(fs.readFileSync(marker, 'utf8').trim(), 'canonical');

    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'auth-session.json'), 'old-session');
    assert.equal(resolveDesktopUserDataDir({ env, platform: 'win32' }), canonical,
      'a returning legacy directory must not switch roots after canonical state has been selected');
  } finally {
    const relative = path.relative(path.resolve(os.tmpdir()), path.resolve(appData));
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), 'fixture cleanup must stay inside the OS temp directory');
    fs.rmSync(appData, { recursive: true, force: true });
  }
});

test('Windows marker write failures are reported without exposing data paths', () => {
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-windows-root-write-failure-'));
  const legacy = path.join(appData, 'reconcentral-ratecard-worker');
  const env = { APPDATA: appData };
  const warnings = [];

  try {
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'auth-session.json'), 'encrypted-fixture');
    const selected = persistDesktopUserDataDirChoice({
      env,
      platform: 'win32',
      writeFileSync: () => { throw Object.assign(new Error('fixture'), { code: 'EACCES' }); },
      warn: message => warnings.push(JSON.parse(message))
    });

    assert.equal(selected, legacy);
    assert.deepEqual(warnings, [{
      level: 'warn',
      event: 'windows_desktop_user_data_marker_write_failed',
      code: 'EACCES'
    }]);
  } finally {
    const relative = path.relative(path.resolve(os.tmpdir()), path.resolve(appData));
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), 'fixture cleanup must stay inside the OS temp directory');
    fs.rmSync(appData, { recursive: true, force: true });
  }
});

test('Linux keeps its existing XDG data root without writing a Windows marker', () => {
  const home = path.join(os.tmpdir(), 'rcw-linux-data-root-home');
  const expected = path.join(home, '.config', 'reconcentral-ratecard-worker');
  const env = { HOME: home };

  assert.equal(resolveDesktopUserDataDir({ env, platform: 'linux' }), expected);
  assert.equal(persistDesktopUserDataDirChoice({ env, platform: 'linux' }), expected);
});

test('external browser viewport only asks for sign-in when the portal state requires it', () => {
  const renderer = fs.readFileSync(new URL('../ui/renderer.js', import.meta.url), 'utf8');
  assert.match(renderer, /const loginRequired = state\.status === 'login_prompt'/);
  assert.match(renderer, /const working = state\.status === 'extracting' \|\| state\.status === 'navigating'/);
});

class FakeWindow {
  constructor(options) {
    this.options = options;
    this.url = '';
    this.listeners = new Map();
    this.webContents = {
      listeners: new Map(),
      on: (event, callback) => this.webContents.listeners.set(event, callback),
      getURL: () => this.url,
      getTitle: () => 'Fake Seller Hub',
      setWindowOpenHandler: callback => { this.popupHandler = callback; }
    };
  }
  on(event, callback) { this.listeners.set(event, callback); }
  loadURL(url) { this.url = url; this.loadedUrl = url; return Promise.resolve(); }
  isDestroyed() { return Boolean(this.destroyed); }
  show() {}
  focus() {}
  close() { this.destroyed = true; this.listeners.get('closed')?.(); }
}

function manualLoginHarness({ authenticated = false, saveCookies, onState = () => {} } = {}) {
  const windows = [];
  const saved = [];
  let poll;
  let timeout;
  class BrowserWindow extends FakeWindow {
    constructor(options) { super(options); windows.push(this); }
  }
  const portalSession = { id: 'persist:marketplace-flipkart_shopsy' };
  const manager = createManualLoginWindowManager({
    BrowserWindow,
    portalSession,
    isAuthenticated: async () => authenticated,
    readCookies: async () => [{ name: 'seller_session', value: 'redacted-test-value', domain: '.flipkart.com', session: true }],
    saveCookies: saveCookies || (async cookies => saved.push(cookies)),
    onState,
    setIntervalFn: callback => { poll = callback; return 1; },
    clearIntervalFn: () => {},
    setTimeoutFn: callback => { timeout = callback; return 2; },
    clearTimeoutFn: () => {}
  });
  return {
    manager, windows, saved, portalSession,
    setAuthenticated(value) { authenticated = value; },
    poll: () => poll?.(),
    timeout: () => timeout?.()
  };
}

test('Seller Hub login watcher follows authentication into another tab in the same profile', async () => {
  let now = 0;
  let pageReads = 0;
  const observed = [];
  const publicTarget = { opener: () => undefined };
  const authenticatedTarget = { opener: () => publicTarget };
  const publicPage = {
    target: () => publicTarget,
    isClosed: () => false,
    evaluate: async () => false,
    url: () => FLIPKART_MANUAL_LOGIN_URL
  };
  const authenticatedPage = {
    target: () => authenticatedTarget,
    isClosed: () => false,
    evaluate: async () => true,
    url: () => FLIPKART_DASHBOARD_URL
  };
  const browser = {
    pages: async () => (++pageReads < 2 ? [publicPage] : [publicPage, authenticatedPage])
  };

  const result = await waitForFlipkartAuthenticatedPage(browser, {
    initialPage: publicPage,
    timeoutMs: 3000,
    pollMs: 1000,
    now: () => now,
    wait: async milliseconds => { now += milliseconds; },
    onPage: page => observed.push(page)
  });

  assert.equal(result, authenticatedPage, 'the authenticated Seller Hub tab must be returned');
  assert.deepEqual(observed, [authenticatedPage], 'new tabs in the persistent profile must be observed');
  assert.equal(pageReads, 2, 'all open Chrome pages must be polled after the one-second interval');
});

test('Seller Hub login watcher recognizes a public return opened from the login tab', async () => {
  let now = 0;
  let loginClosed = false;
  const rootTarget = { opener: () => undefined };
  const loginTarget = { opener: () => rootTarget };
  const returnTarget = { opener: () => rootTarget };
  const rootPage = {
    target: () => rootTarget,
    isClosed: () => false,
    evaluate: async fn => fn === inspectFlipkartLoginState
      ? { surface:'flipkart', stage:'public', authenticated:false, loginFormVisible:false, challengeVisible:false, publicLanding:true }
      : false
  };
  const loginPage = {
    target: () => loginTarget,
    isClosed: () => loginClosed,
    evaluate: async fn => fn === inspectFlipkartLoginState
      ? { surface:'flipkart', stage:'username', authenticated:false, loginFormVisible:true, challengeVisible:false, publicLanding:false }
      : false
  };
  const returnPage = {
    target: () => returnTarget,
    isClosed: () => false,
    evaluate: async fn => fn === inspectFlipkartLoginState
      ? { surface:'flipkart', stage:'public', authenticated:false, loginFormVisible:false, challengeVisible:false, publicLanding:true }
      : false
  };
  let pageReads = 0;
  const stagesByPage = new Map();

  await assert.rejects(
    waitForFlipkartAuthenticatedPage({ pages: async () => {
      pageReads++;
      if (pageReads === 1) return [rootPage];
      if (pageReads === 2) return [rootPage, loginPage];
      loginClosed = true;
      return [rootPage, loginPage, returnPage];
    } }, {
      initialPage: rootPage,
      timeoutMs: 12000,
      pollMs: 1000,
      publicReturnGraceMs: 2000,
      now: () => now,
      wait: async milliseconds => { now += milliseconds; },
      onState: (page, state) => {
        if (!stagesByPage.has(page)) stagesByPage.set(page, []);
        stagesByPage.get(page).push(state);
      }
    }),
    /returned to its public landing page.*Nothing was staged/
  );

  const returnStages = stagesByPage.get(returnPage).map(state => state.stage);
  assert(returnStages.includes('public_return_pending'));
  assert(returnStages.includes('public_return'));
  assert.equal(stagesByPage.get(returnPage).find(state => state.stage === 'public_return')?.returnConfirmed, true,
    'the caller receives an explicit confirmation only after the stable-return grace period');
});

test('a baseline authenticated tab cannot satisfy sign-in for the initial login page', async () => {
  let now = 0;
  const loginPage = {
    isClosed: () => false,
    evaluate: async fn => fn === inspectFlipkartLoginState
      ? { surface:'flipkart', stage:'username', authenticated:false, loginFormVisible:true, challengeVisible:false, publicLanding:false }
      : false
  };
  const staleDashboardTab = {
    isClosed: () => false,
    evaluate: async fn => fn === inspectFlipkartLoginState
      ? { surface:'flipkart', stage:'dashboard', authenticated:true, loginFormVisible:false, challengeVisible:false, publicLanding:false }
      : true
  };

  await assert.rejects(
    waitForFlipkartAuthenticatedPage({ pages: async () => [loginPage, staleDashboardTab] }, {
      initialPage: loginPage,
      timeoutMs: 2000,
      pollMs: 1000,
      now: () => now,
      wait: async milliseconds => { now += milliseconds; }
    }),
    /timed out/
  );
});

test('an unchanged public opener cannot confirm sign-out before a delayed dashboard tab appears', async () => {
  let now = 0;
  let pageReads = 0;
  let loginReads = 0;
  let loginPopupClosed = false;
  const initialTarget = { opener: () => undefined };
  const initialPage = {
    target: () => initialTarget,
    isClosed: () => false,
    evaluate: async () => ({ surface:'flipkart', stage:'public', authenticated:false, loginFormVisible:false, challengeVisible:false, publicLanding:true })
  };
  const loginTarget = { opener: () => initialTarget };
  const loginStates = [
    { surface:'flipkart', stage:'username', authenticated:false, loginFormVisible:true, challengeVisible:false, publicLanding:false },
    { surface:'flipkart', stage:'portal', authenticated:false, loginFormVisible:false, challengeVisible:false, publicLanding:false }
  ];
  const loginPopup = {
    target: () => loginTarget,
    isClosed: () => loginPopupClosed,
    evaluate: async fn => fn === inspectFlipkartLoginState
      ? loginStates[Math.min(loginReads++, loginStates.length - 1)]
      : false
  };
  const dashboardTarget = { opener: () => initialTarget };
  const dashboardPage = {
    target: () => dashboardTarget,
    isClosed: () => false,
    evaluate: async fn => fn === inspectFlipkartLoginState
      ? { surface:'flipkart', stage:'dashboard', authenticated:true, loginFormVisible:false, challengeVisible:false, publicLanding:false }
      : true
  };

  const result = await waitForFlipkartAuthenticatedPage({ pages: async () => {
    pageReads++;
    if (pageReads === 1) return [initialPage];
    if (pageReads <= 3) return [initialPage, loginPopup];
    if (pageReads <= 5) {
      loginPopupClosed = true;
      return [initialPage];
    }
    return [initialPage, dashboardPage];
  } }, {
    initialPage,
    timeoutMs: 20000,
    pollMs: 1000,
    publicReturnGraceMs: 2000,
    now: () => now,
    wait: async milliseconds => { now += milliseconds; }
  });

  assert.equal(result, dashboardPage, 'the delayed dashboard should win over the unchanged public opener');
  assert(now >= 5000, 'the watcher should keep waiting beyond the public-return grace interval');
});

test('Seller Hub login watcher preserves caller-supplied authentication probes', async () => {
  let legacyChecks = 0;
  const page = {
    isClosed: () => false,
    evaluate: async fn => fn === inspectFlipkartLoginState
      ? { surface: 'flipkart', authenticated: false, loginFormVisible: false, challengeVisible: false, publicLanding: false }
      : (++legacyChecks, true)
  };
  const result = await waitForFlipkartAuthenticatedPage({ pages: async () => [page] }, {
    initialPage: page,
    timeoutMs: 1000,
    pollMs: 1000,
    isAuthenticated: () => true
  });

  assert.equal(result, page);
  assert.equal(legacyChecks, 1, 'custom probes remain a supported override after state inspection');
});

test('Seller Hub login watcher ignores unrelated non-landing tabs after login returns public', async () => {
  let now = 0;
  let loginReads = 0;
  const states = [
    { surface:'flipkart', stage:'username', authenticated:false, loginFormVisible:true, challengeVisible:false, publicLanding:false },
    { surface:'flipkart', stage:'public', authenticated:false, loginFormVisible:false, challengeVisible:false, publicLanding:true }
  ];
  const loginPage = {
    isClosed: () => false,
    evaluate: async fn => fn === inspectFlipkartLoginState
      ? states[Math.min(loginReads++, states.length - 1)]
      : false
  };
  const retainedDashboardTab = {
    isClosed: () => false,
    evaluate: async fn => fn === inspectFlipkartLoginState
      ? { surface:'flipkart', stage:'portal', authenticated:false, loginFormVisible:false, challengeVisible:false, publicLanding:false }
      : false
  };

  await assert.rejects(
    waitForFlipkartAuthenticatedPage({ pages: async () => [loginPage, retainedDashboardTab] }, {
      initialPage: loginPage,
      timeoutMs: 10000,
      pollMs: 1000,
      publicReturnGraceMs: 2000,
      now: () => now,
      wait: async milliseconds => { now += milliseconds; }
    }),
    /returned to its public landing page.*Nothing was staged/
  );
});

test('a retained public tab cannot fail a cross-tab sign-in that is still in progress', async () => {
  let now = 0;
  let loginReads = 0;
  const loginStates = [
    { surface:'flipkart', stage:'username', authenticated:false, loginFormVisible:true, challengeVisible:false, publicLanding:false },
    { surface:'flipkart', stage:'portal', authenticated:false, loginFormVisible:false, challengeVisible:false, publicLanding:false }
  ];
  const loginPage = {
    isClosed: () => false,
    evaluate: async fn => fn === inspectFlipkartLoginState
      ? loginStates[Math.min(loginReads++, loginStates.length - 1)]
      : false
  };
  const retainedPublicPage = {
    isClosed: () => false,
    evaluate: async fn => fn === inspectFlipkartLoginState
      ? { surface:'flipkart', stage:'public', authenticated:false, loginFormVisible:false, challengeVisible:false, publicLanding:true }
      : false
  };

  await assert.rejects(
    waitForFlipkartAuthenticatedPage({ pages: async () => [loginPage, retainedPublicPage] }, {
      initialPage: loginPage,
      timeoutMs: 3000,
      pollMs: 1000,
      publicReturnGraceMs: 1000,
      now: () => now,
      wait: async milliseconds => { now += milliseconds; }
    }),
    error => /timed out/.test(error.message) && !/returned to its public landing page/.test(error.message)
  );
});

test('an unrelated stale login form does not block a stable return in the linked flow', async () => {
  let now = 0;
  let flowReads = 0;
  const flowStates = [
    { surface:'flipkart', stage:'username', authenticated:false, loginFormVisible:true, challengeVisible:false, publicLanding:false },
    { surface:'flipkart', stage:'public', authenticated:false, loginFormVisible:false, challengeVisible:false, publicLanding:true }
  ];
  const flowTarget = { opener: () => undefined };
  const staleTarget = { opener: () => undefined };
  const flowPage = {
    target: () => flowTarget,
    isClosed: () => false,
    evaluate: async fn => fn === inspectFlipkartLoginState
      ? flowStates[Math.min(flowReads++, flowStates.length - 1)]
      : false
  };
  const staleLoginPage = {
    target: () => staleTarget,
    isClosed: () => false,
    evaluate: async fn => fn === inspectFlipkartLoginState
      ? { surface:'flipkart', stage:'username', authenticated:false, loginFormVisible:true, challengeVisible:false, publicLanding:false }
      : false
  };
  const states = [];

  await assert.rejects(
    waitForFlipkartAuthenticatedPage({ pages: async () => [flowPage, staleLoginPage] }, {
      initialPage: flowPage,
      timeoutMs: 12000,
      pollMs: 1000,
      publicReturnGraceMs: 2000,
      now: () => now,
      wait: async milliseconds => { now += milliseconds; },
      onState: (page, state) => states.push({ page, state })
    }),
    /returned to its public landing page.*Nothing was staged/
  );

  assert(states.some(item => item.page === flowPage && item.state.returnConfirmed === true),
    'an unrelated stale form must not keep the actual flow from confirming its stable return');
  assert.equal(states.some(item => item.page === staleLoginPage && item.state.stage === 'public_return'), false);
});

test('a stale login sibling with the same opener cannot keep the active login flow pending', async () => {
  let now = 0;
  let flowReads = 0;
  const initialTarget = { opener: () => undefined };
  const initialPage = {
    target: () => initialTarget,
    isClosed: () => false,
    evaluate: async () => ({ surface:'flipkart', stage:'public', authenticated:false, loginFormVisible:false, challengeVisible:false, publicLanding:true })
  };
  const flowTarget = { opener: () => initialTarget };
  const flowStates = [
    { surface:'flipkart', stage:'username', authenticated:false, loginFormVisible:true, challengeVisible:false, publicLanding:false },
    { surface:'flipkart', stage:'public', authenticated:false, loginFormVisible:false, challengeVisible:false, publicLanding:true }
  ];
  const flowPage = {
    target: () => flowTarget,
    isClosed: () => false,
    evaluate: async fn => fn === inspectFlipkartLoginState
      ? flowStates[Math.min(flowReads++, flowStates.length - 1)]
      : false
  };
  const staleSiblingTarget = { opener: () => initialTarget };
  const staleSiblingPage = {
    target: () => staleSiblingTarget,
    isClosed: () => false,
    evaluate: async fn => fn === inspectFlipkartLoginState
      ? { surface:'flipkart', stage:'username', authenticated:false, loginFormVisible:true, challengeVisible:false, publicLanding:false }
      : false
  };
  const states = [];
  let pageReads = 0;

  await assert.rejects(
    waitForFlipkartAuthenticatedPage({ pages: async () => {
      pageReads++;
      return pageReads === 1 ? [initialPage] : [initialPage, flowPage, staleSiblingPage];
    } }, {
      initialPage,
      timeoutMs: 12000,
      pollMs: 1000,
      publicReturnGraceMs: 2000,
      now: () => now,
      wait: async milliseconds => { now += milliseconds; },
      onState: (page, state) => states.push({ page, state })
    }),
    /returned to its public landing page.*Nothing was staged/
  );

  assert(states.some(item => item.page === flowPage && item.state.returnConfirmed === true),
    'the real flow must confirm its public return even while the sibling keeps showing a login form');
  assert.equal(states.some(item => item.page === staleSiblingPage), false,
    'a sibling login form must not be reported as the active flow state');
});

test('progress reporting contains rejected callbacks without an unhandled rejection', async () => {
  const failures = [];
  const completed = await invokeProgressSafely(
    async () => { throw Object.assign(new Error('fixture rejection'), { name: 'FixtureError' }); },
    'checking login',
    error => failures.push(error.name)
  );

  assert.equal(completed, false);
  assert.deepEqual(failures, ['FixtureError']);
  assert.equal(await invokeProgressSafely(() => {}, 'sync progress'), true);
});

test('Seller Hub login watcher explains when no authenticated dashboard appears', async () => {
  let now = 0;
  const publicPage = { isClosed: () => false, evaluate: async () => false };
  await assert.rejects(
    waitForFlipkartAuthenticatedPage({ pages: async () => [publicPage] }, {
      initialPage: publicPage,
      timeoutMs: 1000,
      pollMs: 1000,
      now: () => now,
      wait: async milliseconds => { now += milliseconds; }
    }),
    /No authenticated dashboard was detected in any open Chrome tab/
  );
});

test('Seller Hub login watcher reports a stable return to the public page after the login form closes', async () => {
  let now = 0;
  let reads = 0;
  const states = [
    { surface:'flipkart', stage:'username', authenticated:false, loginFormVisible:true, challengeVisible:false, publicLanding:false },
    { surface:'flipkart', stage:'password', authenticated:false, loginFormVisible:true, challengeVisible:false, publicLanding:false },
    { surface:'flipkart', stage:'public', authenticated:false, loginFormVisible:false, challengeVisible:false, publicLanding:true },
    { surface:'flipkart', stage:'public', authenticated:false, loginFormVisible:false, challengeVisible:false, publicLanding:true },
    { surface:'flipkart', stage:'public', authenticated:false, loginFormVisible:false, challengeVisible:false, publicLanding:true },
    { surface:'flipkart', stage:'public', authenticated:false, loginFormVisible:false, challengeVisible:false, publicLanding:true }
  ];
  const publicPage = {
    isClosed: () => false,
    evaluate: async fn => fn === inspectFlipkartLoginState
      ? states[Math.min(reads++, states.length - 1)]
      : false
  };
  const intervals = [];
  const progress = [];
  const observations = [];

  await assert.rejects(
    waitForFlipkartAuthenticatedPage({ pages: async () => [publicPage] }, {
      initialPage: publicPage,
      timeoutMs: 10000,
      pollMs: 1000,
      publicReturnGraceMs: 2000,
      now: () => now,
      wait: async milliseconds => { intervals.push(milliseconds); now += milliseconds; },
      onState: (page, state) => { progress.push(state.stage); observations.push({ page, state }); }
    }),
    /returned to its public landing page.*Nothing was staged/
  );

  assert.ok(progress.includes('username'));
  assert.ok(progress.includes('password'));
  assert.ok(progress.includes('public_return_pending'));
  assert.ok(progress.includes('public_return'));
  assert.ok(progress.indexOf('public_return_pending') < progress.indexOf('public_return'),
    'the profile must not be marked signed out until the return remains stable');
  assert.equal(observations.find(item => item.state.stage === 'public_return')?.state.returnConfirmed, true);
  assert.ok(intervals.length > 0 && intervals.every(milliseconds => milliseconds >= 1000),
    'login state checks must remain at least one second apart');
});

test('a verification challenge cancels an unconfirmed public-return timer', async () => {
  let now = 0;
  let reads = 0;
  const states = [
    { surface:'flipkart', stage:'username', authenticated:false, loginFormVisible:true, challengeVisible:false, publicLanding:false },
    { surface:'flipkart', stage:'public', authenticated:false, loginFormVisible:false, challengeVisible:false, publicLanding:true },
    { surface:'flipkart', stage:'challenge', authenticated:false, loginFormVisible:false, challengeVisible:true, publicLanding:false }
  ];
  const page = {
    isClosed: () => false,
    evaluate: async fn => fn === inspectFlipkartLoginState
      ? states[Math.min(reads++, states.length - 1)]
      : false
  };
  const reported = [];

  await assert.rejects(
    waitForFlipkartAuthenticatedPage({ pages: async () => [page] }, {
      initialPage: page,
      timeoutMs: 5000,
      pollMs: 1000,
      publicReturnGraceMs: 2000,
      now: () => now,
      wait: async milliseconds => { now += milliseconds; },
      onState: (_page, state) => reported.push(state)
    }),
    error => /No authenticated dashboard was detected/.test(error.message) && !/returned to its public landing page/.test(error.message)
  );

  assert(reported.some(state => state.stage === 'public_return_pending'));
  assert.equal(reported.some(state => state.stage === 'public_return' && state.returnConfirmed === true), false,
    'the signed-out marker must not be emitted once a verification challenge resumes');
});

test('Seller Hub login watcher keeps waiting when a verification prompt is visible', async () => {
  let now = 0;
  let reads = 0;
  const states = [
    { surface:'flipkart', stage:'username', authenticated:false, loginFormVisible:true, challengeVisible:false, publicLanding:false },
    { surface:'flipkart', stage:'challenge', authenticated:false, loginFormVisible:false, challengeVisible:true, publicLanding:false }
  ];
  const publicPage = {
    isClosed: () => false,
    evaluate: async fn => fn === inspectFlipkartLoginState
      ? states[Math.min(reads++, states.length - 1)]
      : false
  };

  await assert.rejects(
    waitForFlipkartAuthenticatedPage({ pages: async () => [publicPage] }, {
      initialPage: publicPage,
      timeoutMs: 2000,
      pollMs: 1000,
      now: () => now,
      wait: async milliseconds => { now += milliseconds; }
    }),
    error => /No authenticated dashboard was detected/.test(error.message) && !/returned to its public landing page/.test(error.message)
  );
});

test('Seller Hub login watcher cancels its one-second readiness wait when Chrome closes', async () => {
  const controller = new AbortController();
  const publicPage = { isClosed: () => false, evaluate: async () => false };
  const monitoring = waitForFlipkartAuthenticatedPage({ pages: async () => [publicPage] }, {
    initialPage: publicPage,
    timeoutMs: 30 * 60 * 1000,
    pollMs: 1000,
    signal: controller.signal
  });

  controller.abort();
  await assert.rejects(monitoring, error => error.name === 'AbortError');
});

test('Seller Hub login watcher rejects promptly when its Chromium browser disconnects', async () => {
  const browser = new EventEmitter();
  const publicPage = { isClosed: () => false, evaluate: async () => false };
  browser.pages = async () => [publicPage];

  const monitoring = waitForFlipkartAuthenticatedPage(browser, {
    initialPage: publicPage,
    timeoutMs: 30 * 60 * 1000,
    pollMs: 1000
  });
  await new Promise(resolve => setImmediate(resolve));
  browser.emit('disconnected');

  await assert.rejects(monitoring, /Chrome was closed while waiting for Seller Hub sign-in/);
  assert.equal(browser.listenerCount('disconnected'), 0, 'disconnect listeners must be removed after cancellation');
});

test('manual Seller Hub window opens only at the root and saves cookies after manual authentication', async () => {
  const harness = manualLoginHarness();
  const completion = harness.manager.open({ waitMs: 5000 });
  await Promise.resolve();

  assert.equal(harness.windows.length, 1);
  assert.equal(harness.windows[0].loadedUrl, FLIPKART_MANUAL_LOGIN_URL);
  assert.equal(harness.windows[0].options.webPreferences.session, harness.portalSession);
  assert.equal(harness.manager.getWindow(), harness.windows[0]);
  assert.equal(harness.windows[0].popupHandler({ url: 'https://accounts.flipkart.com/login' }).action, 'allow');
  assert.equal(harness.windows[0].popupHandler({ url: 'https://example.org/login' }).action, 'deny');

  harness.setAuthenticated(true);
  await harness.poll();
  const result = await completion;
  assert.equal(result.success, true);
  assert.equal(result.persistentSession, true);
  assert.equal(harness.saved.length, 1);
  assert.equal(harness.windows[0].isDestroyed(), false, 'the manual session window remains open after verification');
});

test('desktop and standalone worker use the same persistent external Chrome profile for Seller Hub', () => {
  const mainSource = fs.readFileSync(new URL('../main.js', import.meta.url), 'utf8');
  const scraperSource = fs.readFileSync(new URL('../portalScraper.js', import.meta.url), 'utf8');
  const externalBrowserSource = fs.readFileSync(new URL('../externalBrowserSession.js', import.meta.url), 'utf8');
  const standaloneSource = fs.readFileSync(new URL('../desktopServer.mjs', import.meta.url), 'utf8');
  const browserRuntimeSource = fs.readFileSync(new URL('../browserRuntime.js', import.meta.url), 'utf8');
  const monitorHtml = fs.readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
  const rendererSource = fs.readFileSync(new URL('../ui/renderer.js', import.meta.url), 'utf8');
  const workerEntry = mainSource.slice(mainSource.indexOf('async function executeBackgroundWorkerJob'), mainSource.indexOf('// ── Daily Scheduler'));
  const standaloneWorker = standaloneSource.slice(standaloneSource.indexOf('const serverWorker = createWorkerEngine'), standaloneSource.indexOf('const sseClients = new Set()'));
  const monitorLoginStart = rendererSource.indexOf("const btnLogin = document.getElementById('btn-monitor-login')");
  const monitorLoginEnd = rendererSource.indexOf('const btnTestOpen', monitorLoginStart);
  const monitorLoginHandler = rendererSource.slice(monitorLoginStart, monitorLoginEnd);
  const sellerHubLoginStart = rendererSource.indexOf("btnInteractiveLogin?.addEventListener('click'");
  const sellerHubLoginEnd = rendererSource.indexOf('// Reset session cookies', sellerHubLoginStart);
  const sellerHubLoginHandler = rendererSource.slice(sellerHubLoginStart, sellerHubLoginEnd);
  const externalExpiryStart = mainSource.indexOf('const externalSessionExpiry = async (page,');
  const externalRuntimeStart = mainSource.indexOf('const baseExternalRuntime', externalExpiryStart);
  const externalExpiryHandler = mainSource.slice(externalExpiryStart, externalRuntimeStart);
  const clearSessionStart = standaloneSource.indexOf("if (pathname === '/api/clear-session'");
  const clearSessionEnd = standaloneSource.indexOf('// POST /api/open-excel', clearSessionStart);
  const clearSessionRoute = standaloneSource.slice(clearSessionStart, clearSessionEnd);
  const standaloneLoginStart = standaloneSource.indexOf("if (pathname === '/api/interactive-login'");
  const standaloneLoginEnd = standaloneSource.indexOf("if (pathname === '/api/clear-session'", standaloneLoginStart);
  const standaloneLoginRoute = standaloneSource.slice(standaloneLoginStart, standaloneLoginEnd);
  const desktopResetStart = mainSource.indexOf("registerHandler('clear-marketplace-session'");
  const desktopResetEnd = mainSource.indexOf("registerHandler('start-scrape'", desktopResetStart);
  const desktopResetHandler = mainSource.slice(desktopResetStart, desktopResetEnd);

  assert.match(mainSource, /let currentBrowserEngine = 'external'/);
  assert.match(mainSource, /externalBrowserSession\.acquire\(puppeteer,[\s\S]*?keepOpen: true/,
    'manual sign-in must retain the authenticated external Chrome process');
  assert(!standaloneSource.includes('FK_PASSWORD'), 'the standalone desktop worker must not load Seller Hub passwords from environment variables');
  assert.match(mainSource, /sellerPortalCredentialEnvName[\s\S]*?delete process\.env\[envName\]/,
    'the Electron process must discard inherited Seller Hub credential variables before loading desktop configuration');
  assert.match(standaloneSource, /sellerPortalCredentialEnvName[\s\S]*?delete process\.env\[envName\][\s\S]*?if \(sellerPortalCredentialEnvName\.test\(key\)\) continue/,
    'the standalone worker must discard inherited Seller Hub variables and skip them when importing backend environment values');
  assert(!monitorHtml.includes('cfg-password') && !rendererSource.includes('cfg-password'),
    'desktop settings must not collect or submit Seller Hub passwords');
  assert.match(monitorHtml, /Sign in manually from Live Browser[\s\S]*?does not store or submit Seller Hub passwords/,
    'settings must explain the manual Seller Hub sign-in and encrypted session behavior');
  assert.match(mainSource, /delete parsed\.password[\s\S]*?hasLegacySellerPassword[\s\S]*?saveConfig\(config\)/,
    'the Electron app must remove a legacy plaintext Seller Hub password from saved config');
  assert.match(standaloneSource, /delete parsed\.password[\s\S]*?hasLegacySellerPassword[\s\S]*?saveConfig\(config\)/,
    'the standalone worker must remove a legacy plaintext Seller Hub password from saved config');
  assert.match(mainSource, /delete safeConfig\.password/);
  assert.match(standaloneSource, /delete safeConfig\.password/);
  assert.match(mainSource, /externalBrowserSession\.acquire\(target, options,[\s\S]*?keepOpen: options\.headless === false/,
    'scrapes must reuse a retained Seller Hub browser profile');
  assert.match(externalBrowserSource, /if \(keepOpen && retained === entry\) return/,
    'scrape cleanup must not close a retained login browser');
  assert.match(mainSource, /app\.on\('before-quit'[\s\S]*?externalBrowserSession\.close\(\{ reason: 'app-quit' \}\)/,
    'app shutdown must flush and close the retained browser cleanly');
  const shutdownHandler = mainSource.slice(mainSource.indexOf("app.on('before-quit'"), mainSource.indexOf('// ── Distributed Worker Engine'));
  assert.match(shutdownHandler, /externalBrowserSession\.close\(\{ reason: 'app-quit' \}\)\.then\([\s\S]*?\.catch\(err => \{[\s\S]*?externalBrowserShutdownPending = false/,
    'a failed browser close must keep the app open so the user can retry cleanup');
  assert(!shutdownHandler.includes('.finally('), 'shutdown must not quit after a rejected browser close');
  assert.match(scraperSource, /--restore-last-session/,
    'Chromium must restore the saved profile session after a clean app restart');
  assert.match(mainSource, /const profileSessionState = readSellerHubProfileState\(profileDir\);[\s\S]*?snapshot_available[\s\S]*?fs\.existsSync\(cookiesPath\)/,
    'desktop sign-in must restore encrypted cookies for an unknown profile even when Chromium initialized generic stores');
  assert.match(standaloneSource, /const profileSessionState = readSellerHubProfileState\(profileDir\);[\s\S]*?snapshot_available[\s\S]*?fs\.existsSync\(cookiesPath\)/,
    'standalone sign-in must use the same verified-session marker for cookie handoff');
  assert.match(scraperSource, /snapshot_available[\s\S]*?fs\.existsSync\(cookieFile\)/,
    'scrape startup must restore the cookie snapshot for legacy profiles without a verified state marker');
  assert.match(scraperSource, /Checking the saved Seller Hub session[\s\S]*?safeGoto\(FLIPKART_DASHBOARD_URL/,
    'the public landing page must be followed by a same-origin dashboard session check');
  assert.match(mainSource, /invokeProgressSafely\(onProgress, message/,
    'async progress callbacks must be observed without creating unhandled rejections');
  assert.match(mainSource, /state\.stage === 'public_return' && state\.returnConfirmed === true[\s\S]*?writeSellerHubProfileState/,
    'the desktop must record sign-out only after the public return remains stable');
  assert.match(standaloneSource, /state\.stage === 'public_return' && state\.returnConfirmed === true[\s\S]*?writeSellerHubProfileState/,
    'the standalone worker must record sign-out only after the public return remains stable');
  assert.match(mainSource, /userDataDir: profileDir/);
  assert.match(mainSource, /page\.goto\(manualLoginUrl, \{ waitUntil: 'domcontentloaded'/);
  const externalLoginStart = mainSource.indexOf('const browserLease = await externalBrowserSession.acquire');
  const externalLoginEnd = mainSource.indexOf("registerHandler('interactive-login'", externalLoginStart);
  const externalLoginFlow = mainSource.slice(externalLoginStart, externalLoginEnd);
  assert(externalLoginFlow.indexOf('await focusBrowserPage(page)') < externalLoginFlow.indexOf('await page.goto(manualLoginUrl'),
    'restored external Seller Hub tabs must be brought forward before manual login navigation');
  assert(standaloneLoginRoute.indexOf('await focusBrowserPage(page)') < standaloneLoginRoute.indexOf('await page.goto(portalUrl'),
    'standalone manual sign-in must foreground the selected restored tab before navigation');
  assert.match(browserRuntimeSource, /await delay\(1000\);\s*await page\.bringToFront\(\);[\s\S]*?await delay\(1000\)/,
    'foregrounding must keep one-second interaction gaps around the selected page activation');
  assert.match(mainSource, /timeoutMs: 30 \* 60 \* 1000/,
    'manual login and visible reauthentication must allow time for the operator to sign in');
  assert.match(mainSource, /async function openManualFlipkartLogin\(\{ onProgress = \(\) => \{\}, waitMs, cookieVaultGeneration \} = \{\}\)/);
  assert.match(mainSource, /manager\.open\(\{ waitMs, cookieVaultGeneration: sessionGeneration \}\)/);
  assert.match(mainSource, /captureScrapeFailure\(page, DIAGNOSTICS_DIR,[\s\S]*?operation: 'manual_login'/,
    'manual-login failures must use the redacted, bounded diagnostic screenshot path');
  assert.match(externalExpiryHandler, /async \(page, \{ visible = false, cookieVaultGeneration \} = \{\}\) => \{\s*if \(!visible\) return false;/,
    'external reauthentication must only wait on a visible browser page');
  assert.match(externalExpiryHandler, /onState: \(_candidate, state\) => reportFlipkartLoginState\(state,[\s\S]*?operation: 'scrape_reauthentication'/,
    'scrape-time reauthentication must report the observed username, password, challenge, and public-return states');
  assert(!externalExpiryHandler.includes('openManualFlipkartLogin'), 'external Chrome reauthentication must not switch to a separate Electron storage partition');
  assert.match(externalExpiryHandler, /if \(cookies\.length\)[\s\S]*?deleteEncryptedCookies\(getMarketplaceCookiesPath\('flipkart_shopsy'\), \{ expectedGeneration: cookieVaultGeneration \}\)/,
    'visible reauthentication must remove stale cookie snapshots when the authenticated browser has no cookies');
  assert.match(workerEntry, /visible: true/);
  assert.match(standaloneSource, /userDataDir: profileDir/);
  assert.match(standaloneSource, /mpConfig\.id === 'flipkart_shopsy'[\s\S]*?FLIPKART_MANUAL_LOGIN_URL/);
  assert.match(standaloneWorker, /visible: canOpenVisibleBrowser\(\)/);
  assert.match(standaloneWorker, /onSessionExpiry: async \(page, \{ cookieVaultGeneration \} = \{\}\)/);
  assert.match(standaloneWorker, /waitForFlipkartAuthenticatedPage\(page\.browser\(\), \{[\s\S]*?pollMs: 1000/);
  assert.match(standaloneWorker, /if \(cookies\.length\)[\s\S]*?deleteEncryptedCookies\(getMarketplaceCookiesPath\('flipkart_shopsy'\), \{ expectedGeneration: cookieVaultGeneration \}\)/,
    'standalone reauthentication must remove stale snapshots when the authenticated browser has no cookies');
  assert.match(standaloneSource, /version: DESKTOP_VERSION/);
  assert(!monitorHtml.includes('value="embedded"'), 'the monitor must not let users select a separate embedded session');
  assert(monitorLoginHandler.includes("document.getElementById('select-marketplace')?.value || 'flipkart_shopsy'"), 'the live-browser sign-in button must open the selected marketplace portal, defaulting to Flipkart');
  assert(sellerHubLoginHandler.includes("const selectedVal = selectEl?.value || 'flipkart_shopsy'"), 'the selected-portal sign-in action must retain its requested marketplace');
  assert(sellerHubLoginHandler.includes("getAttribute('data-portal')"), 'the selected-portal sign-in action must use the selected channel URL');
  assert(monitorHtml.includes('Open Selected Portal Sign-in') && monitorHtml.includes('selected marketplace portal'), 'the generic sign-in action must be labeled for all supported portal channels');
  assert(clearSessionRoute.indexOf('await parseJsonBody()') < clearSessionRoute.indexOf('if (withBrowserTask.busy)'),
    'the session clear route must recheck browser activity after parsing the request body');
  assert(clearSessionRoute.includes('const cleared = await withBrowserTask(async () =>'),
    'session profile deletion must hold the shared browser task lock');
  assert.match(clearSessionRoute, /await withBrowserProfileOwnership\(profilePath, async \(\) =>\s*\{[\s\S]*?clearEncryptedCookieSnapshotsAsync/,
    'standalone reset must fail while another process owns the live Seller Hub profile');
  assert(clearSessionRoute.indexOf('withBrowserTask(async () =>') < clearSessionRoute.indexOf('fs.promises.rm'),
    'the worker profile must be deleted only after acquiring the browser task lock');
  assert(clearSessionRoute.indexOf('await standaloneBrowserRecovery.closeProfile(profilePath)') < clearSessionRoute.indexOf('fs.promises.rm(profilePath'),
    'failed standalone browser handles must be retried before deleting their locked profile');
  assert.match(standaloneLoginRoute, /acquireBrowserProfileOwnership\(profileDir\)[\s\S]*?standaloneBrowserRecovery\.track\(browser, profileDir,\s*\{\s*releaseProfileOwnership/,
    'standalone interactive-login browsers must own the shared profile lock until recovery confirms close');
  assert.match(scraperSource, /acquireProfileOwnership\(profileDir\)[\s\S]*?browserRecoveryRegistry\.track\(browser, profileDir,\s*\{\s*releaseProfileOwnership/,
    'standalone scraping browsers must own the shared profile lock until recovery confirms close');
  assert(scraperSource.indexOf('acquireProfileOwnership(profileDir)') < scraperSource.indexOf('fs.mkdirSync(profileDir'),
    'the scraper must not recreate a shared Chromium profile until it owns the profile lock');
  assert(externalBrowserSource.indexOf('acquireProfileOwnership(profileDir)') < externalBrowserSource.indexOf('fs.mkdirSync(profileDir'),
    'the persistent login browser must not create its profile until it owns the profile lock');
  assert(standaloneLoginRoute.indexOf('acquireBrowserProfileOwnership(profileDir)') < standaloneLoginRoute.indexOf('fs.mkdirSync(profileDir'),
    'standalone manual login must not recreate a shared profile until it owns the profile lock');
  assert.match(standaloneSource, /browserRecoveryRegistry: standaloneBrowserRecovery/,
    'standalone scraping browsers must share the recovery registry used by profile reset');
  assert.match(clearSessionRoute, /clearEncryptedCookieSnapshotsAsync\(cookiePaths,\s*\{\s*clearProfile: async \(\) =>[\s\S]*?fs\.promises\.rm/,
    'standalone reset must clear all related snapshots and the profile under the shared vault lock');
  assert.match(clearSessionRoute, /const cookiePaths = isFlipkart\s*\? \[getMarketplaceCookiesPath\(targetId\), COOKIES_PATH\]/,
    'standalone reset must retain legacy cookie cleanup only for Flipkart');
  const standaloneProfileCleanup = clearSessionRoute.slice(clearSessionRoute.indexOf('fs.promises.rm(profilePath'), clearSessionRoute.indexOf('return { success: true'));
  assert(!standaloneProfileCleanup.includes('if (isFlipkart)'), 'standalone reset must delete profiles for every marketplace');
  assert.match(clearSessionRoute, /await fs\.promises\.lstat\(profilePath\);\s*throw new Error\('Could not remove the persistent marketplace browser profile\.'\)/,
    'standalone reset must fail if browser-profile removal did not take effect');
  assert.match(desktopResetHandler, /const snapshotPaths = isFlipkart \? \[cookiesPath, COOKIES_PATH\] : \[cookiesPath\][\s\S]*?clearEncryptedCookieSnapshotsAsync\(snapshotPaths,\s*\{\s*clearProfile: async \(\) =>[\s\S]*?fs\.promises\.rm/,
    'desktop reset must clear all related snapshots and the profile under the shared vault lock');
  assert.match(desktopResetHandler, /await withBrowserProfileOwnership\(profilePath, async \(\) =>\s*\{[\s\S]*?clearEncryptedCookieSnapshotsAsync/,
    'desktop reset must fail while another process owns the live Seller Hub profile');
  const desktopProfileCleanup = desktopResetHandler.slice(
    desktopResetHandler.indexOf('await fs.promises.rm(profilePath'),
    desktopResetHandler.indexOf("throw new Error('Could not remove the persistent marketplace browser profile.')")
  );
  assert(!desktopProfileCleanup.includes('if (isFlipkart)'), 'desktop reset must delete profiles for every marketplace');
  const desktopBrowserClose = desktopResetHandler.slice(desktopResetHandler.indexOf('const isFlipkart'), desktopResetHandler.indexOf('const cookiesPath'));
  assert(desktopBrowserClose.includes('await externalBrowserSession.close({') && desktopBrowserClose.includes("reason: 'cookie-reset'"),
    'desktop reset must close the selected retained browser for every marketplace');
  assert(!desktopBrowserClose.includes('if (isFlipkart)'), 'retained browser cleanup must cover every marketplace');
  assert.match(desktopResetHandler, /await fs\.promises\.lstat\(profilePath\);\s*throw new Error\('Could not remove the persistent marketplace browser profile\.'\)/,
    'desktop reset must fail if browser-profile removal did not take effect');
});

test('manual sign-in timeout leaves its window and authentication watcher available to the worker', async () => {
  const harness = manualLoginHarness();
  const completion = harness.manager.open({ waitMs: 5000 });
  await Promise.resolve();
  harness.timeout();
  const pending = await completion;
  assert.equal(pending.waitingForManualLogin, true);
  assert.equal(harness.manager.getWindow(), harness.windows[0]);

  harness.setAuthenticated(true);
  await harness.poll();
  assert.equal(harness.saved.length, 1);
});

test('manual sign-in watcher stops retrying after Reset Cookies invalidates its session generation', async () => {
  const states = [];
  let saveAttempts = 0;
  const harness = manualLoginHarness({
    authenticated: true,
    saveCookies: async () => {
      saveAttempts += 1;
      const error = new Error('stale session fixture');
      error.code = 'COOKIE_VAULT_GENERATION_CHANGED';
      throw error;
    },
    onState: state => states.push(state)
  });

  const result = await harness.manager.open({ waitMs: 5000, cookieVaultGeneration: 0 });

  assert.equal(result.success, false);
  assert.match(result.error, /session was reset while sign-in was in progress/i);
  await harness.poll();
  assert.equal(saveAttempts, 1, 'the stale sign-in watcher must stop retrying the rejected save');
  assert.equal(states.at(-1).status, 'error');
  assert.equal(states.at(-1).active, false);
});

test('closing a manual sign-in window cancels an in-flight authentication check before cookies are saved', async () => {
  const windows = [];
  const saved = [];
  let resolveAuthentication;
  let markAuthenticationStarted;
  const authenticationStarted = new Promise(resolve => { markAuthenticationStarted = resolve; });
  const authentication = new Promise(resolve => { resolveAuthentication = resolve; });
  class BrowserWindow extends FakeWindow {
    constructor(options) { super(options); windows.push(this); }
  }
  const manager = createManualLoginWindowManager({
    BrowserWindow,
    portalSession: { id: 'persist:marketplace-flipkart_shopsy' },
    isAuthenticated: async () => { markAuthenticationStarted(); return authentication; },
    readCookies: async () => [{ name: 'session', value: 'should-not-be-saved', domain: '.flipkart.com' }],
    saveCookies: async cookies => saved.push(cookies),
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
    setTimeoutFn: () => 2,
    clearTimeoutFn: () => {}
  });

  const completion = manager.open({ waitMs: 5000 });
  await authenticationStarted;
  manager.close();
  const cancelled = await completion;
  assert.equal(cancelled.success, false);
  resolveAuthentication(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(saved.length, 0, 'a cancelled watcher must not restore cookies after Reset Cookies or sign-out');
  assert.equal(windows[0].isDestroyed(), true);
});

test('reset refuses success when an existing encrypted cookie snapshot cannot be removed', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-cookie-clear-'));
  const cookiePath = path.join(tempDir, 'cookies_flipkart_shopsy.json');
  fs.writeFileSync(cookiePath, 'encrypted fixture');
  try {
    assert.throws(() => clearEncryptedCookieSnapshot(cookiePath, { remove: () => false }), /Could not remove the saved cookie snapshot/);
    assert.equal(fs.existsSync(cookiePath), true, 'failed removal must leave the session profile untouched for a truthful retry');
    assert.equal(clearEncryptedCookieSnapshot(cookiePath), true);
    assert.equal(fs.existsSync(cookiePath), false);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('cookie reset advances the session generation and rejects stale saves and deletions', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-cookie-generation-reset-'));
  const cookiePath = path.join(tempDir, 'cookies.json');
  try {
    const oldGeneration = getCookieVaultGeneration(cookiePath);
    saveEncryptedCookies(cookiePath, [
      { name: 'old-session', value: 'old-fixture-value', domain: '.seller.flipkart.com' }
    ], { expectedGeneration: oldGeneration });

    await clearEncryptedCookieSnapshotsAsync([cookiePath]);
    const nextGeneration = getCookieVaultGeneration(cookiePath);
    assert.equal(nextGeneration, oldGeneration + 1);
    assert.equal(fs.existsSync(cookiePath), false);

    assert.throws(
      () => saveEncryptedCookies(cookiePath, [
        { name: 'stale-session', value: 'stale-fixture-value', domain: '.seller.flipkart.com' }
      ], { expectedGeneration: oldGeneration }),
      error => error.code === 'COOKIE_VAULT_GENERATION_CHANGED'
    );

    saveEncryptedCookies(cookiePath, [
      { name: 'new-session', value: 'new-fixture-value', domain: '.seller.flipkart.com' }
    ], { expectedGeneration: nextGeneration });
    assert.equal(deleteEncryptedCookies(cookiePath, { expectedGeneration: oldGeneration }), false);
    assert.deepEqual(loadEncryptedCookies(cookiePath).map(cookie => cookie.name), ['new-session']);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Flipkart reset clears both encrypted snapshot aliases in one generation', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-cookie-alias-reset-'));
  const previous = process.env.RECON_USER_DATA_DIR;
  const marketplacePath = path.join(tempDir, 'cookies', 'cookies_flipkart_shopsy.json');
  const legacyPath = path.join(tempDir, 'cookies.json');
  try {
    process.env.RECON_USER_DATA_DIR = tempDir;
    const generation = getCookieVaultGeneration(marketplacePath);
    const cookies = [{ name: 'session', value: 'fixture-only', domain: '.seller.flipkart.com' }];
    saveEncryptedCookies(marketplacePath, cookies, { expectedGeneration: generation });
    saveEncryptedCookies(legacyPath, cookies, { expectedGeneration: generation });

    await clearEncryptedCookieSnapshotsAsync([marketplacePath, legacyPath]);

    assert.equal(fs.existsSync(marketplacePath), false);
    assert.equal(fs.existsSync(legacyPath), false);
    assert.equal(getCookieVaultGeneration(legacyPath), generation + 1);
  } finally {
    if (previous === undefined) delete process.env.RECON_USER_DATA_DIR;
    else process.env.RECON_USER_DATA_DIR = previous;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('a stale cookie writer process cannot restore a snapshot after reset finishes', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-cookie-stale-process-'));
  const cookiePath = path.join(tempDir, 'cookies.json');
  const previous = process.env.RECON_USER_DATA_DIR;
  try {
    process.env.RECON_USER_DATA_DIR = tempDir;
    const generationBeforeReset = getCookieVaultGeneration(cookiePath);
    await clearEncryptedCookieSnapshotsAsync([cookiePath]);

    const childScript = `
      import { saveEncryptedCookies } from './cookieVault.js';
      const target = ${JSON.stringify(cookiePath)};
      try {
        saveEncryptedCookies(target, [
          { name: 'stale-process-session', value: 'fixture-only', domain: '.seller.flipkart.com' }
        ], { expectedGeneration: ${generationBeforeReset} });
        process.stdout.write('UNEXPECTED_SAVE');
        process.exitCode = 1;
      } catch (error) {
        if (error?.code !== 'COOKIE_VAULT_GENERATION_CHANGED') {
          process.stderr.write(String(error.stack || error));
          process.exitCode = 1;
        } else {
          process.stdout.write('STALE_REJECTED');
        }
      }
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
      cwd: DESKTOP_DIR,
      env: { ...process.env, RECON_USER_DATA_DIR: tempDir },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    const exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });

    assert.equal(exitCode, 0, stderr);
    assert.equal(stdout, 'STALE_REJECTED');
    assert.equal(fs.existsSync(cookiePath), false);
  } finally {
    if (previous === undefined) delete process.env.RECON_USER_DATA_DIR;
    else process.env.RECON_USER_DATA_DIR = previous;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Electron cookies are normalized for encrypted snapshots without extending their expiry', () => {
  const normalized = normalizeElectronSessionCookies([
    { name: 'session', value: 'x', domain: '.flipkart.com', path: '/', session: true, sameSite: 'no_restriction', secure: true },
    { name: 'remember', value: 'y', domain: '.flipkart.com', expirationDate: 2000000000, sameSite: 'lax' }
  ]);
  assert.deepEqual(normalized[0], {
    name: 'session', value: 'x', domain: '.flipkart.com', path: '/', secure: true,
    httpOnly: false, session: true, sameSite: 'None'
  });
  assert.equal(normalized[1].expires, 2000000000);
  assert.equal(normalized[1].sameSite, 'Lax');
});

test('encrypted cookie restore skips malformed entries that cannot be addressed by URL or domain', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-cookie-scope-'));
  const cookiePath = path.join(tempDir, 'cookies.json');
  const invalidReports = [];
  saveEncryptedCookies(cookiePath, [
    { name: 'missing-scope', value: 'discard-me' },
    { name: 'blank-domain', value: 'discard-me', domain: '   ' },
    { name: 'seller-session', value: 'valid-domain', domain: '.flipkart.com', path: '/' },
    { name: 'seller-url-session', value: 'valid-url', url: 'https://seller.flipkart.com/' }
  ]);
  try {
    const restored = loadEncryptedCookies(cookiePath, { onInvalidRecords: count => invalidReports.push(count) });
    assert.deepEqual(restored.map(cookie => cookie.name), ['seller-session', 'seller-url-session']);
    assert.equal(restored[1].domain, undefined, 'an invalid domain is removed when a valid URL scope exists');
    assert.deepEqual(invalidReports, [2]);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('local cookie vault encryption is stable when backend environment secrets differ', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-vault-key-source-'));
  const keys = ['RECON_USER_DATA_DIR', 'CREDENTIALS_ENCRYPTION_KEY', 'ENCRYPTION_KEY', 'JWT_SECRET'];
  const previous = new Map(keys.map(key => [key, process.env[key]]));
  try {
    process.env.RECON_USER_DATA_DIR = tempDir;
    delete process.env.CREDENTIALS_ENCRYPTION_KEY;
    delete process.env.ENCRYPTION_KEY;
    process.env.JWT_SECRET = 'first-backend-secret';
    const firstKey = getVaultMasterKey();
    const encrypted = encryptVaultData('stable-local-session');

    process.env.JWT_SECRET = 'second-backend-secret';
    const secondKey = getVaultMasterKey();
    assert.deepEqual(secondKey, firstKey, 'the local key must come from the shared user-data directory');
    assert.equal(decryptVaultData(encrypted), 'stable-local-session');
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('vault key readers wait for a concurrent first writer to finish the key file', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-vault-key-race-'));
  const keyFilePath = path.join(tempDir, '.vault_key');
  const expectedSecret = 'a'.repeat(64);
  const partialSecret = expectedSecret.slice(0, 32);
  const originalExistsSync = fs.existsSync;
  const originalReadFileSync = fs.readFileSync;
  const originalWriteFileSync = fs.writeFileSync;
  const previous = process.env.RECON_USER_DATA_DIR;
  let reportInitialAbsence = true;
  let writePartialSecret = false;
  let completeConcurrentWrite = false;

  try {
    process.env.RECON_USER_DATA_DIR = tempDir;
    fs.existsSync = function patchedExistsSync(candidate, ...args) {
      if (path.resolve(candidate) === keyFilePath && reportInitialAbsence) {
        reportInitialAbsence = false;
        return false;
      }
      return originalExistsSync.call(fs, candidate, ...args);
    };
    fs.writeFileSync = function patchedWriteFileSync(candidate, data, options, ...args) {
      if (path.resolve(candidate) === keyFilePath && options?.flag === 'wx') {
        originalWriteFileSync.call(fs, candidate, '', { encoding: 'utf8', mode: 0o600 });
        const error = new Error('simulated concurrent key creation');
        error.code = 'EEXIST';
        throw error;
      }
      return originalWriteFileSync.call(fs, candidate, data, options, ...args);
    };
    fs.readFileSync = function patchedReadFileSync(candidate, ...args) {
      const contents = originalReadFileSync.call(fs, candidate, ...args);
      if (path.resolve(candidate) === keyFilePath && !writePartialSecret && String(contents).trim().length === 0) {
        writePartialSecret = true;
        originalWriteFileSync.call(fs, candidate, partialSecret, { encoding: 'utf8', mode: 0o600 });
      } else if (path.resolve(candidate) === keyFilePath && writePartialSecret && !completeConcurrentWrite && String(contents).trim() === partialSecret) {
        completeConcurrentWrite = true;
        originalWriteFileSync.call(fs, candidate, expectedSecret, { encoding: 'utf8', mode: 0o600 });
      }
      return contents;
    };

    const masterKey = getVaultMasterKey();
    assert.deepEqual(masterKey, crypto.createHash('sha256').update(expectedSecret).digest());
    assert.equal(fs.readFileSync(keyFilePath, 'utf8'), expectedSecret);
  } finally {
    fs.existsSync = originalExistsSync;
    fs.readFileSync = originalReadFileSync;
    fs.writeFileSync = originalWriteFileSync;
    if (previous === undefined) delete process.env.RECON_USER_DATA_DIR;
    else process.env.RECON_USER_DATA_DIR = previous;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('legacy cookie reads do not overwrite a newer snapshot; fresh saves use the stable local key', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-vault-key-migration-'));
  const cookiePath = path.join(tempDir, 'cookies_flipkart.json');
  const legacyCookiePath = path.join(tempDir, 'cookies.json');
  const keys = ['RECON_USER_DATA_DIR', 'CREDENTIALS_ENCRYPTION_KEY', 'ENCRYPTION_KEY', 'JWT_SECRET'];
  const previous = new Map(keys.map(key => [key, process.env[key]]));
  const savedAt = Date.now();
  const legacySecret = 'legacy-backend-secret';
  const legacyPayload = JSON.stringify({
    saved_at: savedAt,
    cookies: [{ name: 'seller-session', value: 'fixture-value', domain: '.seller.flipkart.com', expires: savedAt / 1000 + 3600 }]
  });
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', crypto.createHash('sha256').update(legacySecret).digest(), iv, { authTagLength: 16 });
  const ciphertext = cipher.update(legacyPayload, 'utf8', 'hex') + cipher.final('hex');
  const legacySnapshot = `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${ciphertext}`;

  try {
    process.env.RECON_USER_DATA_DIR = tempDir;
    delete process.env.CREDENTIALS_ENCRYPTION_KEY;
    delete process.env.ENCRYPTION_KEY;
    process.env.JWT_SECRET = legacySecret;
    fs.writeFileSync(legacyCookiePath, legacySnapshot, 'utf8');

    const restored = loadEncryptedCookies(cookiePath);
    assert.equal(restored?.length, 1);
    assert.equal(restored[0].domain, '.seller.flipkart.com');
    assert.equal(fs.existsSync(cookiePath), false, 'reading a legacy fallback must not create or replace the canonical snapshot');
    assert.equal(fs.readFileSync(legacyCookiePath, 'utf8'), legacySnapshot, 'reading a legacy snapshot must not rewrite it over a concurrent login');
    const legacyRead = JSON.parse(decryptVaultData(fs.readFileSync(legacyCookiePath, 'utf8')));
    assert.equal(legacyRead.saved_at, savedAt, 'legacy reads must preserve the existing cookie retention age');

    saveEncryptedCookies(cookiePath, [
      { name: 'seller-session', value: 'fresh-fixture-value', domain: '.seller.flipkart.com', expires: savedAt / 1000 + 3600 }
    ]);

    delete process.env.JWT_SECRET;
    const saved = JSON.parse(decryptVaultData(fs.readFileSync(cookiePath, 'utf8')));
    assert.ok(saved.saved_at >= savedAt, 'fresh cookie saves receive their own timestamp');
    assert.equal(saved.cookies[0].value, 'fresh-fixture-value');
    assert.deepEqual(loadEncryptedCookies(cookiePath).map(cookie => cookie.name), ['seller-session']);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('legacy fallback prefers a canonical snapshot saved while the fallback is being read', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-vault-concurrent-snapshot-'));
  const cookiePath = path.join(tempDir, 'cookies_flipkart.json');
  const legacyCookiePath = path.join(tempDir, 'cookies.json');
  const keys = ['RECON_USER_DATA_DIR', 'CREDENTIALS_ENCRYPTION_KEY', 'ENCRYPTION_KEY', 'JWT_SECRET'];
  const previous = new Map(keys.map(key => [key, process.env[key]]));
  const originalReadFileSync = fs.readFileSync;
  const savedAt = Date.now();
  const legacySecret = 'legacy-backend-secret';
  const legacyPayload = JSON.stringify({
    saved_at: savedAt,
    cookies: [{ name: 'old-session', value: 'stale-fixture-value', domain: '.seller.flipkart.com', expires: savedAt / 1000 + 3600 }]
  });
  const legacyIv = crypto.randomBytes(12);
  const legacyCipher = crypto.createCipheriv('aes-256-gcm', crypto.createHash('sha256').update(legacySecret).digest(), legacyIv, { authTagLength: 16 });
  const legacyCiphertext = legacyCipher.update(legacyPayload, 'utf8', 'hex') + legacyCipher.final('hex');
  const legacySnapshot = `${legacyIv.toString('hex')}:${legacyCipher.getAuthTag().toString('hex')}:${legacyCiphertext}`;
  let legacyReadCount = 0;

  try {
    process.env.RECON_USER_DATA_DIR = tempDir;
    delete process.env.CREDENTIALS_ENCRYPTION_KEY;
    delete process.env.ENCRYPTION_KEY;
    process.env.JWT_SECRET = legacySecret;
    fs.writeFileSync(legacyCookiePath, legacySnapshot, 'utf8');
    const newerCookies = [{ name: 'new-session', value: 'fresh-fixture-value', domain: '.seller.flipkart.com', expires: Date.now() / 1000 + 3600 }];
    const newerSnapshot = encryptVaultData(JSON.stringify({ saved_at: Date.now(), cookies: newerCookies }));

    fs.readFileSync = function writeNewSnapshotDuringLegacyRead(candidate, ...args) {
      const contents = originalReadFileSync.call(fs, candidate, ...args);
      if (path.resolve(candidate) === legacyCookiePath) {
        legacyReadCount += 1;
        if (legacyReadCount === 2) {
          const temporaryPath = path.join(tempDir, '.injected-new-snapshot.tmp');
          fs.writeFileSync(temporaryPath, newerSnapshot, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
          fs.renameSync(temporaryPath, cookiePath);
        }
      }
      return contents;
    };

    const restored = loadEncryptedCookies(cookiePath);
    assert.deepEqual(restored.map(cookie => cookie.name), ['new-session']);
    assert.deepEqual(loadEncryptedCookies(cookiePath).map(cookie => cookie.name), ['new-session']);
    assert.equal(fs.readFileSync(legacyCookiePath, 'utf8'), legacySnapshot);
  } finally {
    fs.readFileSync = originalReadFileSync;
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('cookie snapshot loading waits for a cross-process writer holding the shared lock', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-vault-cross-process-lock-'));
  const cookiePath = path.join(tempDir, 'cookies_flipkart.json');
  const legacyCookiePath = path.join(tempDir, 'cookies.json');
  const previous = process.env.RECON_USER_DATA_DIR;
  let stderr = '';
  let stdout = '';
  let didLock = false;

  try {
    process.env.RECON_USER_DATA_DIR = tempDir;
    saveEncryptedCookies(legacyCookiePath, [
      { name: 'old-session', value: 'stale-fixture-value', domain: '.seller.flipkart.com' }
    ]);
    const newerSnapshot = encryptVaultData(JSON.stringify({
      saved_at: Date.now(),
      cookies: [{ name: 'new-session', value: 'fresh-fixture-value', domain: '.seller.flipkart.com' }]
    }));
    const childScript = `
      import lockfile from 'proper-lockfile';
      import fs from 'node:fs';
      const target = ${JSON.stringify(cookiePath)};
      const snapshot = ${JSON.stringify(newerSnapshot)};
      const lockPath = ${JSON.stringify(getCookieVaultLockPath(cookiePath))};
      const release = lockfile.lockSync(lockPath, { realpath: false, stale: 5000, update: 2500 });
      process.stdout.write('LOCKED\\n');
      setTimeout(() => {
        try {
          const temporaryPath = target + '.test-writer.tmp';
          fs.writeFileSync(temporaryPath, snapshot, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
          fs.renameSync(temporaryPath, target);
          process.stdout.write('SAVED\\n');
        } catch (error) {
          process.stderr.write(String(error.stack || error));
          process.exitCode = 1;
        } finally {
          release();
        }
      }, 250);
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
      cwd: DESKTOP_DIR,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const childExit = new Promise(resolve => child.once('exit', resolve));
    const lockReady = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`Writer did not acquire the cookie lock. stdout=${stdout} stderr=${stderr}`)), 5000);
      child.stdout.on('data', chunk => {
        stdout += chunk.toString();
        if (stdout.includes('LOCKED') && !didLock) {
          didLock = true;
          clearTimeout(timeout);
          resolve();
        }
      });
      child.stderr.on('data', chunk => { stderr += chunk.toString(); });
      child.once('error', error => {
        clearTimeout(timeout);
        reject(error);
      });
      child.once('exit', code => {
        if (!didLock) {
          clearTimeout(timeout);
          reject(new Error(`Writer exited before acquiring the cookie lock (${code}): ${stderr}`));
        }
      });
    });

    await lockReady;
    const restored = loadEncryptedCookies(cookiePath);
    assert.deepEqual(restored.map(cookie => cookie.name), ['new-session']);
    assert.equal(await childExit, 0, stderr);
  } finally {
    if (previous === undefined) delete process.env.RECON_USER_DATA_DIR;
    else process.env.RECON_USER_DATA_DIR = previous;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('cookie reset waits for a cross-process save and removes its snapshot before completing', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-vault-reset-cross-process-'));
  const cookiePath = path.join(tempDir, 'cookies.json');
  const lockPath = getCookieVaultLockPath(cookiePath);
  const previous = process.env.RECON_USER_DATA_DIR;
  let stderr = '';
  let stdout = '';
  let didLock = false;
  let profileCleared = false;

  try {
    process.env.RECON_USER_DATA_DIR = tempDir;
    const childScript = `
      import lockfile from 'proper-lockfile';
      import fs from 'node:fs';
      const target = ${JSON.stringify(cookiePath)};
      const lockPath = ${JSON.stringify(lockPath)};
      const snapshot = ${JSON.stringify(encryptVaultData(JSON.stringify({
        saved_at: Date.now(),
        cookie_vault_generation: 0,
        cookies: [{ name: 'in-flight-session', value: 'fixture-only', domain: '.seller.flipkart.com' }]
      })))};
      const release = lockfile.lockSync(lockPath, { realpath: false, stale: 5000, update: 2500 });
      process.stdout.write('LOCKED\\n');
      setTimeout(() => {
        try {
          const temporaryPath = target + '.writer.tmp';
          fs.writeFileSync(temporaryPath, snapshot, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
          fs.renameSync(temporaryPath, target);
          process.stdout.write('SAVED\\n');
        } catch (error) {
          process.stderr.write(String(error.stack || error));
          process.exitCode = 1;
        } finally {
          release();
        }
      }, 250);
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
      cwd: DESKTOP_DIR,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const childExit = new Promise(resolve => child.once('exit', resolve));
    const lockReady = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`Writer did not acquire the cookie vault lock. stdout=${stdout} stderr=${stderr}`)), 5000);
      child.stdout.on('data', chunk => {
        stdout += chunk.toString();
        if (stdout.includes('LOCKED') && !didLock) {
          didLock = true;
          clearTimeout(timeout);
          resolve();
        }
      });
      child.stderr.on('data', chunk => { stderr += chunk.toString(); });
      child.once('error', error => {
        clearTimeout(timeout);
        reject(error);
      });
      child.once('exit', code => {
        if (!didLock) {
          clearTimeout(timeout);
          reject(new Error(`Writer exited before acquiring the cookie vault lock (${code}): ${stderr}`));
        }
      });
    });

    await lockReady;
    let resetSettled = false;
    const reset = clearEncryptedCookieSnapshotsAsync([cookiePath], {
      clearProfile: async () => { profileCleared = true; }
    }).finally(() => { resetSettled = true; });
    await new Promise(resolve => setTimeout(resolve, 75));
    assert.equal(resetSettled, false, 'reset must wait while another process is saving the snapshot');
    assert.equal(await childExit, 0, stderr);
    await reset;
    assert.equal(stdout.includes('SAVED'), true);
    assert.equal(profileCleared, true);
    assert.equal(fs.existsSync(cookiePath), false, 'reset must remove a snapshot written before its lock is acquired');
    assert.equal(getCookieVaultGeneration(cookiePath), 1);
  } finally {
    if (previous === undefined) delete process.env.RECON_USER_DATA_DIR;
    else process.env.RECON_USER_DATA_DIR = previous;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

// Fails the first `failures` attempts to take the vault lock the way Windows does while the lock folder is being deleted.
async function withFailingVaultLock(t, { platform, code, failures }, run) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-vault-lock-error-'));
  const previous = process.env.RECON_USER_DATA_DIR;
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const { lock, lockSync } = properLockfile;
  let attempts = 0;
  const failOr = real => (...args) => {
    attempts += 1;
    if (attempts <= failures) throw Object.assign(new Error(`${code}: operation not permitted, mkdir`), { code, syscall: 'mkdir' });
    return real(...args);
  };
  const mocks = [t.mock.method(properLockfile, 'lock', failOr(lock)), t.mock.method(properLockfile, 'lockSync', failOr(lockSync))];
  try {
    process.env.RECON_USER_DATA_DIR = tempDir;
    Object.defineProperty(process, 'platform', { ...realPlatform, value: platform });
    await run(path.join(tempDir, 'cookies.json'), () => attempts);
  } finally {
    Object.defineProperty(process, 'platform', realPlatform);
    mocks.forEach(mocked => mocked.mock.restore());
    if (previous === undefined) delete process.env.RECON_USER_DATA_DIR;
    else process.env.RECON_USER_DATA_DIR = previous;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

const VAULT_LOCK_USERS = {
  sync: async cookiePath => getCookieVaultGeneration(cookiePath),
  async: cookiePath => clearEncryptedCookieSnapshotsAsync([cookiePath])
};

test('a Windows lock folder that is still being deleted is waited for', async t => {
  for (const [name, takeLock] of Object.entries(VAULT_LOCK_USERS)) {
    for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
      await withFailingVaultLock(t, { platform: 'win32', code, failures: 1 }, async (cookiePath, attempts) => {
        await takeLock(cookiePath);
        assert.equal(attempts(), 2, `${name} ${code}`);
      });
    }
  }
});

test('a lasting permission error on the vault lock is reported as itself, at once outside Windows', async t => {
  for (const [name, takeLock] of Object.entries(VAULT_LOCK_USERS)) {
    await withFailingVaultLock(t, { platform: 'win32', code: 'EPERM', failures: Infinity }, async (cookiePath, attempts) => {
      let now = Date.now();
      const clock = t.mock.method(Date, 'now', () => (now += 1000)); // reach the wait limit without waiting for it
      try {
        await assert.rejects(takeLock(cookiePath), { code: 'EPERM' });
      } finally {
        clock.mock.restore();
      }
      assert.ok(attempts() > 1, `${name} must retry before giving up`);
    });
    await withFailingVaultLock(t, { platform: 'linux', code: 'EPERM', failures: Infinity }, async (cookiePath, attempts) => {
      await assert.rejects(takeLock(cookiePath), { code: 'EPERM' });
      assert.equal(attempts(), 1, name);
    });
  }
});

test('async cookie reset never leaves synchronous vault readers blocked on its event loop', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-async-cookie-reset-event-loop-'));
  const cookiePath = path.join(tempDir, 'cookies.json');
  let profileCleanupStarted;
  const cleanupStarted = new Promise(resolve => { profileCleanupStarted = resolve; });
  let allowProfileCleanup;
  const cleanupGate = new Promise(resolve => { allowProfileCleanup = resolve; });
  let resetSettled = false;

  try {
    saveEncryptedCookies(cookiePath, [{ name: 'session', value: 'reset-me', domain: '.flipkart.com' }]);
    const reset = clearEncryptedCookieSnapshotsAsync([cookiePath], {
      clearProfile: async () => {
        profileCleanupStarted();
        await cleanupGate;
      }
    }).finally(() => { resetSettled = true; });

    await cleanupStarted;
    assert.throws(() => getCookieVaultGeneration(cookiePath), error => error?.code === 'COOKIE_VAULT_BUSY');

    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(resetSettled, false, 'the event loop should continue while reset awaits profile cleanup');
    allowProfileCleanup();
    await reset;
    assert.equal(getCookieVaultGeneration(cookiePath), 1);
    assert.equal(fs.existsSync(cookiePath), false);
  } finally {
    allowProfileCleanup();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('same-process async cookie resets queue while synchronous readers fail fast', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-async-cookie-reset-queue-'));
  const cookiePath = path.join(tempDir, 'cookies.json');
  let firstCleanupStarted;
  const firstStarted = new Promise(resolve => { firstCleanupStarted = resolve; });
  let finishFirstCleanup;
  const firstCleanupGate = new Promise(resolve => { finishFirstCleanup = resolve; });
  const order = [];
  let secondSettled = false;

  try {
    const firstReset = clearEncryptedCookieSnapshotsAsync([cookiePath], {
      clearProfile: async () => {
        order.push('first-start');
        firstCleanupStarted();
        await firstCleanupGate;
        order.push('first-finish');
      }
    });
    await firstStarted;
    const secondReset = clearEncryptedCookieSnapshotsAsync([cookiePath], {
      clearProfile: async () => { order.push('second'); }
    }).finally(() => { secondSettled = true; });

    assert.throws(() => getCookieVaultGeneration(cookiePath), error => error?.code === 'COOKIE_VAULT_BUSY');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(order, ['first-start']);
    assert.equal(secondSettled, false, 'the next async reset should wait without blocking the event loop');

    finishFirstCleanup();
    await Promise.all([firstReset, secondReset]);
    assert.deepEqual(order, ['first-start', 'first-finish', 'second']);
  } finally {
    finishFirstCleanup();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('atomic cookie snapshot replacement preserves the previous file when rename fails', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-vault-atomic-write-'));
  const cookiePath = path.join(tempDir, 'cookies.json');
  const originalRenameSync = fs.renameSync;

  try {
    saveEncryptedCookies(cookiePath, [{ name: 'old-session', value: 'preserve-me', domain: '.flipkart.com' }]);
    saveEncryptedCookies(cookiePath, [{ name: 'latest-session', value: 'replace-me', domain: '.flipkart.com' }]);
    const originalSnapshot = fs.readFileSync(cookiePath, 'utf8');
    assert.deepEqual(loadEncryptedCookies(cookiePath).map(cookie => cookie.name), ['latest-session']);
    fs.renameSync = function failAtomicReplacement() {
      throw new Error('simulated atomic replacement failure');
    };

    assert.throws(
      () => saveEncryptedCookies(cookiePath, [{ name: 'new-session', value: 'not-committed', domain: '.flipkart.com' }]),
      /simulated atomic replacement failure/
    );

    fs.renameSync = originalRenameSync;
    assert.equal(fs.readFileSync(cookiePath, 'utf8'), originalSnapshot);
    assert.deepEqual(loadEncryptedCookies(cookiePath).map(cookie => cookie.name), ['latest-session']);
    assert.deepEqual(fs.readdirSync(tempDir).filter(name => name.endsWith('.tmp')), []);
  } finally {
    fs.renameSync = originalRenameSync;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('scraper starts on the authenticated Seller Hub tab selected by its retained browser session', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-selected-seller-tab-'));
  const staleNavigations = [];
  const authenticatedNavigations = [];
  const makePage = (navigations, authenticated) => {
    let currentUrl = 'about:blank';
    return {
      on() {}, off() {},
      goto: async url => { currentUrl = url; navigations.push(url); },
      evaluate: async fn => fn.name === 'inspectFlipkartLoginState'
        ? { surface: 'flipkart', stage: authenticated ? 'authenticated' : 'public', authenticated, loginFormVisible: false, challengeVisible: false, publicLanding: !authenticated }
        : false,
      url: () => currentUrl,
      title: () => 'Seller Hub',
      isClosed: () => false,
      cookies: async () => [],
      screenshot: async () => Buffer.from('test screenshot')
    };
  };
  const stalePage = makePage(staleNavigations, false);
  const authenticatedPage = makePage(authenticatedNavigations, true);
  const browser = { pages: async () => [stalePage, authenticatedPage], close: async () => {} };
  const runtime = { launch: async () => browser, getPage: () => authenticatedPage };
  try {
    const result = await scrapeFlipkartRateCards({
      marketplace: 'flipkart',
      fsnCatalog: [],
      scopeVerticals: [],
      requiredVerticals: []
    }, {
      runtime,
      executablePath: 'test-chrome',
      browserProfileDir: path.join(tempDir, 'profile'),
      cookiesPath: path.join(tempDir, 'cookies.json'),
      fallbackCookiesPath: path.join(tempDir, 'fallback.json'),
      stagingDir: path.join(tempDir, 'staging'),
      delay: async () => {},
      onProgress: () => {}
    });

    assert.deepEqual(staleNavigations, [], 'the stale public tab must not be reused for extraction');
    assert.deepEqual(authenticatedNavigations, [FLIPKART_MANUAL_LOGIN_URL, FLIPKART_DASHBOARD_URL]);
    assert.match(result.error, /No database FSNs are available/i, 'the fixture stops after proving the authenticated tab was chosen');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('scraping opens Seller Hub root, verifies dashboard session, and requires auth before extraction', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-manual-login-'));
  const cookiePath = path.join(tempDir, 'cookies.json');
  const navigations = [];
  let currentUrl = 'about:blank';
  let loggedIn = false;
  let searchInput = '';
  let searchRoute = '#dashboard/payments/rate-card';
  const page = {
    on() {}, off() {},
    goto: async url => { currentUrl = url; navigations.push(url); },
    reload: async () => {},
    setCookie: async () => {},
    waitForSelector: async () => {},
    type: async (_selector, text) => { searchInput = text; },
    cookies: async () => [{ name: 'session', value: 'saved', domain: '.flipkart.com' }],
    url: () => currentUrl,
    title: () => 'Seller Hub',
    screenshot: async () => Buffer.from('test screenshot'),
    evaluate: async (fn, ...args) => {
      if (fn.name === 'isFlipkartAuthenticated') return loggedIn && currentUrl.includes('#dashboard');
      if (fn.toString().includes('HTMLInputElement')) { searchInput = ''; return undefined; }
      if (fn.toString().includes('?.value')) return searchInput;
      if (fn.toString() === '() => location.hash') return searchRoute;
      if (fn.toString().includes('KeyboardEvent')) {
        const query = JSON.parse(decodeURIComponent(currentUrl.split('?query=')[1]));
        searchRoute = `#dashboard/payments/rate-card?query=${encodeURIComponent(JSON.stringify({ ...query, fsn: searchInput }))}`;
        return true;
      }
      return [];
    }
  };
  const browser = { pages: async () => [page], newPage: async () => page, close: async () => {} };
  const runtime = { partition: 'persist:test', launch: async () => browser };
  try {
    const result = await scrapeFlipkartRateCards({
      marketplace: 'flipkart',
      fsnCatalog: [{ marketplace: 'flipkart', category: 'kurta', brand: 'Fixture', sample_fsn: 'ABCDEFGHIJKLMNOP' }],
      scopeVerticals: ['kurta'],
      requiredVerticals: ['kurta']
    }, {
      runtime,
      cookiesPath: cookiePath,
      fallbackCookiesPath: path.join(tempDir, 'fallback.json'),
      stagingDir: path.join(tempDir, 'staging'),
      delay: async () => {},
      onProgress: () => {},
      onSessionExpiry: async () => {
        loggedIn = true;
        saveEncryptedCookies(cookiePath, [{ name: 'session', value: 'saved', domain: '.flipkart.com' }]);
        return true;
      }
    });

    assert.equal(navigations[0], FLIPKART_MANUAL_LOGIN_URL);
    assert(navigations.includes(FLIPKART_DASHBOARD_URL));
    assert.equal(result.success, false, 'no fee responses were provided, so the extraction must be rejected');
    assert.match(result.error, /Missing rate responses/);
    assert.equal(fs.existsSync(result.stagingFile || ''), false, 'incomplete extraction must not be staged');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('scraper releases profile ownership when persistent-profile setup fails before Chromium launch', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-profile-setup-failure-'));
  const profileParentFile = path.join(tempDir, 'not-a-directory');
  fs.writeFileSync(profileParentFile, 'file blocks profile directory creation');
  let releaseCount = 0;
  let launchCount = 0;

  try {
    const result = await scrapeFlipkartRateCards({ marketplace: 'flipkart', fsnCatalog: [], scopeVerticals: [], requiredVerticals: [] }, {
      runtime: { launch: async () => { launchCount += 1; throw new Error('launch must not run'); } },
      executablePath: 'test-chrome',
      browserProfileDir: path.join(profileParentFile, 'profile'),
      cookiesPath: path.join(tempDir, 'cookies.json'),
      fallbackCookiesPath: path.join(tempDir, 'fallback.json'),
      stagingDir: path.join(tempDir, 'staging'),
      delay: async () => {},
      onProgress: () => {},
      acquireProfileOwnership: async () => async () => { releaseCount += 1; }
    });

    assert.equal(result.success, false);
    assert.match(result.error, /ENOTDIR|not a directory/i);
    assert.equal(launchCount, 0);
    assert.equal(releaseCount, 1, 'the acquired profile lease must be released if setup fails before launch');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('a slowly hydrating Seller Hub dashboard is accepted before manual sign-in is requested', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-slow-dashboard-'));
  let currentUrl = '';
  let authChecks = 0;
  let searchInput = '';
  let searchRoute = '#dashboard/payments/rate-card';
  let reauthenticationPrompts = 0;
  const page = {
    on() {}, off() {},
    goto: async url => { currentUrl = url; },
    reload: async () => {},
    waitForSelector: async () => {},
    type: async (_selector, text) => { searchInput = text; },
    cookies: async () => [],
    url: () => currentUrl,
    title: () => 'Seller Hub',
    screenshot: async () => Buffer.from('test screenshot'),
    evaluate: async (fn) => {
      if (fn.name === 'inspectFlipkartLoginState') {
        authChecks++;
        const authenticated = authChecks >= 8;
        return { surface:'flipkart', stage:authenticated ? 'authenticated' : 'portal', authenticated, loginFormVisible:false, challengeVisible:false, publicLanding:false };
      }
      if (fn.toString().includes('HTMLInputElement')) { searchInput = ''; return undefined; }
      if (fn.toString().includes('?.value')) return searchInput;
      if (fn.toString() === '() => location.hash') return searchRoute;
      if (fn.toString().includes('KeyboardEvent')) {
        const query = JSON.parse(decodeURIComponent(currentUrl.split('?query=')[1]));
        searchRoute = `#dashboard/payments/rate-card?query=${encodeURIComponent(JSON.stringify({ ...query, fsn: searchInput }))}`;
        return true;
      }
      return [];
    }
  };
  const runtime = { partition: 'persist:test', launch: async () => ({ pages: async () => [page], newPage: async () => page, close: async () => {} }) };
  try {
    const result = await scrapeFlipkartRateCards({
      marketplace: 'flipkart',
      fsnCatalog: [{ marketplace:'flipkart', category:'kurta', brand:'Fixture', sample_fsn:'ABCDEFGHIJKLMNOP' }],
      scopeVerticals: ['kurta'],
      requiredVerticals: ['kurta']
    }, {
      runtime,
      cookiesPath: path.join(tempDir, 'cookies.json'),
      fallbackCookiesPath: path.join(tempDir, 'fallback.json'),
      stagingDir: path.join(tempDir, 'staging'),
      delay: async () => {},
      onProgress: () => {},
      onSessionExpiry: async () => { reauthenticationPrompts++; return false; }
    });

    assert.equal(authChecks, 8, 'the session check should continue beyond five transient misses');
    assert.equal(reauthenticationPrompts, 0, 'slow dashboard hydration must not trigger a false sign-in prompt');
    assert.equal(result.success, false, 'the fixture provides no actual rate-card responses');
    assert.match(result.error, /Missing rate responses/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('a rejected FSN search falls back to the catalog alternate instead of aborting the run', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-fsn-fallback-'));
  let currentUrl = '';
  let authChecks = 0;
  let searchInput = '';
  let searchRoute = '#dashboard/payments/rate-card';
  const typedFsns = [];
  const page = {
    on() {}, off() {},
    goto: async url => { currentUrl = url; },
    reload: async () => {},
    waitForSelector: async () => {},
    type: async (_selector, text) => { searchInput = text; typedFsns.push(text); },
    cookies: async () => [],
    url: () => currentUrl,
    title: () => 'Seller Hub',
    screenshot: async () => Buffer.from('test screenshot'),
    evaluate: async (fn) => {
      if (fn.name === 'inspectFlipkartLoginState') {
        authChecks++;
        const authenticated = authChecks >= 8;
        return { surface:'flipkart', stage:authenticated ? 'authenticated' : 'portal', authenticated, loginFormVisible:false, challengeVisible:false, publicLanding:false };
      }
      if (fn.toString().includes('HTMLInputElement')) { searchInput = ''; return undefined; }
      if (fn.toString().includes('?.value')) return searchInput;
      if (fn.toString() === '() => location.hash') return searchRoute;
      if (fn.toString().includes('KeyboardEvent')) {
        // Seller Hub rejects the dead primary listing; only the alternate is accepted.
        if (searchInput !== 'QRSTUVWXYZ123456') return true;
        const query = JSON.parse(decodeURIComponent(currentUrl.split('?query=')[1]));
        searchRoute = `#dashboard/payments/rate-card?query=${encodeURIComponent(JSON.stringify({ ...query, fsn: searchInput }))}`;
        return true;
      }
      return [];
    }
  };
  const runtime = { partition: 'persist:test', launch: async () => ({ pages: async () => [page], newPage: async () => page, close: async () => {} }) };
  try {
    const result = await scrapeFlipkartRateCards({
      marketplace: 'flipkart',
      fsnCatalog: [{ marketplace:'flipkart', category:'kurta', brand:'Fixture', sample_fsn:'ABCDEFGHIJKLMNOP', sample_sku:'SKU-DEAD',
        alternate_fsns:[{ fsn:'QRSTUVWXYZ123456', sku:'SKU-ALIVE' }] }],
      scopeVerticals: ['kurta'],
      requiredVerticals: ['kurta']
    }, {
      runtime,
      cookiesPath: path.join(tempDir, 'cookies.json'),
      fallbackCookiesPath: path.join(tempDir, 'fallback.json'),
      stagingDir: path.join(tempDir, 'staging'),
      delay: async () => {},
      onProgress: () => {},
      onSessionExpiry: async () => false
    });

    assert(typedFsns.includes('QRSTUVWXYZ123456'), 'the alternate FSN is searched after the primary is rejected');
    assert.equal(result.success, false, 'the fixture provides no actual rate-card responses');
    assert.match(result.error, /Missing rate responses/, 'the accepted alternate search proceeds to capture instead of aborting on the dead primary');
    assert.doesNotMatch(result.error, /did not accept FSN search/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('visible external scraping activates its Seller Hub tab before navigating', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-visible-tab-'));
  const actions = [];
  let currentUrl = 'about:blank';
  const page = {
    on() {}, off() {},
    bringToFront: async () => actions.push('bring-to-front'),
    goto: async url => { actions.push('navigate'); currentUrl = url; },
    setCookie: async () => {},
    evaluate: async fn => fn.name === 'isFlipkartAuthenticated' ? false : [],
    cookies: async () => [],
    url: () => currentUrl,
    title: () => 'Seller Hub',
    screenshot: async () => Buffer.from('test screenshot')
  };
  const browser = { pages: async () => [page], close: async () => {} };
  const runtime = { launch: async () => browser };
  try {
    const result = await scrapeFlipkartRateCards({ marketplace: 'flipkart', visible: true }, {
      runtime,
      executablePath: 'test-chrome',
      browserProfileDir: path.join(tempDir, 'profile'),
      cookiesPath: path.join(tempDir, 'cookies.json'),
      fallbackCookiesPath: path.join(tempDir, 'fallback.json'),
      stagingDir: path.join(tempDir, 'staging'),
      delay: async ms => actions.push(`wait:${ms}`),
      onProgress: () => {},
      onSessionExpiry: async () => false
    });

    assert.equal(result.success, false, 'the fixture remains logged out and must stop before extraction');
    assert.equal(actions[0], 'wait:1000', 'visible Chromium waits before its first page interaction');
    assert.equal(actions[1], 'bring-to-front', 'the selected Seller Hub page is made the visible Chrome tab');
    assert(actions.indexOf('bring-to-front') < actions.indexOf('navigate'));
    assert.equal(actions[2], 'wait:1000', 'navigation retains the sequential interaction delay');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('headless session expiry reopens the same persistent Chrome profile visibly before manual sign-in', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-visible-reauth-'));
  const profileDir = path.join(tempDir, 'profile');
  const urls = ['', '', ''];
  const makePage = index => ({
    on() {}, off() {},
    goto: async url => { urls[index] = url; },
    setCookie: async () => {},
    evaluate: async fn => fn.name === 'isFlipkartAuthenticated' ? urls[index].includes('#dashboard') && index > 0 : [],
    cookies: async () => [],
    url: () => urls[index],
    title: () => 'Seller Hub',
    isClosed: () => false,
    screenshot: async () => Buffer.from('test screenshot')
  });
  const pages = [makePage(0), makePage(1)];
  const authenticatedTab = makePage(2);
  const browsers = pages.map(page => ({ pages: async () => [page], newPage: async () => page, close: async function () { this.closed = true; } }));
  const launchOptions = [];
  let callbackVisibility;
  const runtime = {
    launch: async options => {
      launchOptions.push(options);
      if (launchOptions.length === 2) assert.equal(browsers[0].closed, true, 'headless Chrome must release the profile before visible relaunch');
      return browsers[launchOptions.length - 1];
    }
  };
  try {
    const result = await scrapeFlipkartRateCards({ marketplace: 'flipkart', fsnCatalog: [], scopeVerticals: [], requiredVerticals: [] }, {
      runtime,
      executablePath: 'test-chrome',
      browserProfileDir: profileDir,
      cookiesPath: path.join(tempDir, 'cookies.json'),
      fallbackCookiesPath: path.join(tempDir, 'fallback.json'),
      stagingDir: path.join(tempDir, 'staging'),
      delay: async () => {},
      onProgress: () => {},
      canShowBrowser: () => true,
      onSessionExpiry: async (page, state) => {
        assert.equal(page.url(), FLIPKART_MANUAL_LOGIN_URL, 'manual sign-in must use the relaunched external Chrome page at the Seller Hub root');
        callbackVisibility = state.visible;
        browsers[1].pages = async () => [pages[1], authenticatedTab];
        return authenticatedTab;
      }
    });
    assert.equal(launchOptions.length, 2);
    assert.equal(launchOptions[0].headless, 'new');
    assert.equal(launchOptions[1].headless, false);
    assert.equal(launchOptions[0].userDataDir, profileDir);
    assert.equal(launchOptions[1].userDataDir, profileDir);
    assert.equal(callbackVisibility, true);
    assert.equal(urls[1], FLIPKART_MANUAL_LOGIN_URL, 'the stale public tab should remain unused after sign-in opens a second tab');
    assert.equal(urls[2], FLIPKART_DASHBOARD_URL, 'the scraper should continue on the authenticated Seller Hub tab');
    assert.match(result.error, /No database FSNs are available/i, 'the test stops before scraping because it has no catalog rows');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('headless session expiry fails promptly when no desktop display is available', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-no-display-reauth-'));
  let launches = 0;
  let expiryCallbackCalled = false;
  let currentUrl = '';
  const page = {
    on() {}, off() {},
    goto: async url => { currentUrl = url; },
    setCookie: async () => {},
    evaluate: async fn => fn.name === 'isFlipkartAuthenticated' ? false : [],
    cookies: async () => [],
    url: () => currentUrl,
    title: () => 'Signed out',
    screenshot: async () => Buffer.from('test screenshot')
  };
  const browser = { pages: async () => [page], newPage: async () => page, close: async () => {} };
  try {
    const result = await scrapeFlipkartRateCards({ marketplace: 'flipkart' }, {
      runtime: { launch: async () => { launches++; return browser; } },
      executablePath: 'test-chrome',
      browserProfileDir: path.join(tempDir, 'profile'),
      cookiesPath: path.join(tempDir, 'cookies.json'),
      fallbackCookiesPath: path.join(tempDir, 'fallback.json'),
      stagingDir: path.join(tempDir, 'staging'),
      delay: async () => {},
      onProgress: () => {},
      canShowBrowser: () => false,
      onSessionExpiry: async () => { expiryCallbackCalled = true; return true; }
    });
    assert.equal(launches, 1);
    assert.equal(expiryCallbackCalled, false);
    assert.match(result.error, /no desktop display/i);
    assert.equal(fs.existsSync(result.stagingFile || ''), false);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('an initialized legacy profile with no verified state still imports encrypted cookies', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-empty-profile-'));
  const profileDir = path.join(tempDir, 'profile');
  const cookiePath = path.join(tempDir, 'cookies.json');
  fs.mkdirSync(profileDir);
  const cookieStore = path.join(profileDir, 'Default', 'Network', 'Cookies');
  fs.mkdirSync(path.dirname(cookieStore), { recursive: true });
  fs.writeFileSync(cookieStore, 'initialized-without-seller-session');
  saveEncryptedCookies(cookiePath, [{ name: 'valid-session', value: 'restorable', domain: '.flipkart.com' }]);
  let launchedWith;
  let setCookieCalls = 0;
  let currentUrl = '';
  const page = {
    on() {}, off() {},
    goto: async url => { currentUrl = url; },
    setCookie: async () => { setCookieCalls++; },
    evaluate: async fn => fn.name === 'inspectFlipkartLoginState'
      ? { surface:'flipkart', stage:'public', authenticated:false, loginFormVisible:false, challengeVisible:false, publicLanding:true }
      : false,
    url: () => currentUrl,
    title: () => 'Signed out',
    screenshot: async () => Buffer.from('test screenshot')
  };
  const browser = { pages: async () => [page], newPage: async () => page, close: async () => {} };
  const runtime = { launch: async options => { launchedWith = options; return browser; } };
  try {
    const result = await scrapeFlipkartRateCards({ marketplace: 'flipkart', browserProfileDir: profileDir }, {
      runtime,
      executablePath: 'test-chrome',
      browserProfileDir: profileDir,
      cookiesPath: cookiePath,
      fallbackCookiesPath: path.join(tempDir, 'fallback.json'),
      stagingDir: path.join(tempDir, 'staging'),
      delay: async () => {},
      onProgress: () => {}
    });
    assert.equal(launchedWith.userDataDir, profileDir);
    assert(launchedWith.args.includes('--restore-last-session'), 'existing profiles must restore their saved Seller Hub session on launch');
    assert.equal(setCookieCalls, 1, 'an initialized generic Chromium store must not block a valid cookie snapshot');
    assert.equal(result.success, false);
    assert.match(result.error, /login required/i);
    assert.equal(readSellerHubProfileState(profileDir), 'signed_out',
      'a visible public login landing must suppress automatic replay of an expired snapshot');
    assert.equal(fs.existsSync(cookiePath), true,
      'confirmed sign-out must retain the encrypted cookie snapshot for recovery');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('an ambiguous dashboard redirect preserves the verified profile and encrypted cookies', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-transient-session-'));
  const profileDir = path.join(tempDir, 'profile');
  const cookiePath = path.join(tempDir, 'cookies.json');
  fs.mkdirSync(profileDir, { recursive: true });
  writeSellerHubProfileState(profileDir, 'authenticated');
  saveEncryptedCookies(cookiePath, [{ name: 'session', value: 'fixture', domain: '.flipkart.com' }]);
  let currentUrl = '';
  let inspections = 0;
  const page = {
    on() {}, off() {},
    goto: async url => { currentUrl = url; },
    setCookie: async () => {},
    evaluate: async fn => {
      if (fn.name === 'inspectFlipkartLoginState') {
        inspections++;
        return { surface:'flipkart', stage:'portal', authenticated:false, loginFormVisible:false, challengeVisible:false, publicLanding:false };
      }
      return false;
    },
    url: () => currentUrl,
    title: () => 'Seller Hub loading',
    screenshot: async () => Buffer.from('test screenshot')
  };
  const browser = { pages: async () => [page], newPage: async () => page, close: async () => {} };
  const runtime = { launch: async () => browser };
  try {
    const result = await scrapeFlipkartRateCards({ marketplace: 'flipkart', browserProfileDir: profileDir }, {
      runtime,
      executablePath: 'test-chrome',
      browserProfileDir: profileDir,
      cookiesPath: cookiePath,
      fallbackCookiesPath: path.join(tempDir, 'fallback.json'),
      stagingDir: path.join(tempDir, 'staging'),
      delay: async () => {},
      onProgress: () => {}
    });

    assert.equal(result.success, false);
    assert.match(result.error, /login required/i);
    assert.equal(inspections, 15, 'session validation should allow an approximately 30-second hydration window');
    assert.equal(readSellerHubProfileState(profileDir), 'authenticated',
      'an unrecognized redirect must not overwrite the last verified session state');
    assert.equal(fs.existsSync(cookiePath), true,
      'a transient redirect must not delete the encrypted cookie snapshot');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('a confirmed signed-out browser profile is not overwritten by stale cookie snapshots', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-profile-session-'));
  const profileDir = path.join(tempDir, 'profile');
  const cookiePath = path.join(tempDir, 'cookies.json');
  const cookieStore = path.join(profileDir, 'Default', 'Network', 'Cookies');
  fs.mkdirSync(path.dirname(cookieStore), { recursive: true });
  fs.writeFileSync(cookieStore, 'chromium-cookie-store');
  writeSellerHubProfileState(profileDir, 'signed_out');
  saveEncryptedCookies(cookiePath, [{ name: 'old-session', value: 'expired', domain: '.flipkart.com' }]);
  let launchedWith;
  let setCookieCalls = 0;
  let currentUrl = '';
  const page = {
    on() {}, off() {},
    goto: async url => { currentUrl = url; },
    setCookie: async () => { setCookieCalls++; },
    evaluate: async fn => fn.name === 'isFlipkartAuthenticated' ? false : [],
    url: () => currentUrl,
    title: () => 'Signed out',
    screenshot: async () => Buffer.from('test screenshot')
  };
  const browser = { pages: async () => [page], newPage: async () => page, close: async () => {} };
  const runtime = { launch: async options => { launchedWith = options; return browser; } };
  try {
    const result = await scrapeFlipkartRateCards({ marketplace: 'flipkart', browserProfileDir: profileDir }, {
      runtime,
      executablePath: 'test-chrome',
      browserProfileDir: profileDir,
      cookiesPath: cookiePath,
      fallbackCookiesPath: path.join(tempDir, 'fallback.json'),
      stagingDir: path.join(tempDir, 'staging'),
      delay: async () => {},
      onProgress: () => {}
    });
    assert.equal(launchedWith.userDataDir, profileDir);
    assert.equal(setCookieCalls, 0, 'stale cookie snapshots must not restore a logged-out session');
    assert.equal(result.success, false);
    assert.match(result.error, /login required/i);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
