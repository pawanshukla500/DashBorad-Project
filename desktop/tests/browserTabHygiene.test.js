import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { closeOtherPages, guardSingleTab } from '../browserTabGuard.js';
import { createExternalBrowserSession, releaseOnClose } from '../externalBrowserSession.js';
import { scrapeFlipkartRateCards } from '../portalScraper.js';

function fakePage(name, { authenticated = false } = {}) {
  const page = {
    name,
    closed: false,
    closeOptions: null,
    isClosed: () => page.closed,
    async close(options) { page.closed = true; page.closeOptions = options; },
    on() {}, off() {},
    url: () => `https://seller.flipkart.com/${name}`,
    title: () => name,
    goto: async () => {},
    evaluate: async fn => fn.name === 'inspectFlipkartLoginState'
      ? { surface: 'flipkart', stage: authenticated ? 'authenticated' : 'public', authenticated, loginFormVisible: false, challengeVisible: false, publicLanding: !authenticated }
      : false,
    cookies: async () => [],
    screenshot: async () => Buffer.from('test screenshot')
  };
  return page;
}

function fakeBrowser(pages) {
  const events = new EventEmitter();
  const browser = Object.assign(events, {
    closed: false,
    async pages() { return this.closed ? [] : pages.filter(page => !page.closed); },
    async newPage() { throw new Error('the worker must not open a tab'); },
    async close() { this.closed = true; }
  });
  return browser;
}

const target = page => ({ type: () => 'page', page: async () => page });

test('closeOtherPages closes restored tabs and keeps the one the worker drives', async () => {
  const restored = fakePage('restored-1');
  const kept = fakePage('kept');
  const other = fakePage('restored-2');
  const browser = fakeBrowser([restored, kept, other]);

  assert.equal(await closeOtherPages(browser, kept), 2);
  assert.equal(restored.closed, true);
  assert.equal(other.closed, true);
  assert.equal(kept.closed, false);
  assert.deepEqual(restored.closeOptions, { runBeforeUnload: false }, 'a blocking beforeunload prompt must not stall cleanup');
});

test('a new tab is closed as it appears, unless a sign-in is waiting for it', async () => {
  const kept = fakePage('kept');
  const tabs = [kept];
  const browser = fakeBrowser(tabs);
  const guard = guardSingleTab(browser, { keep: () => kept });
  const openTab = page => { tabs.push(page); browser.emit('targetcreated', target(page)); };

  const popup = fakePage('popup');
  openTab(popup);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(popup.closed, true, 'a popup opened during a scrape must not stay open');

  guard.allowNewTabs(true);
  const signIn = fakePage('sign-in');
  openTab(signIn);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(signIn.closed, false, 'the manual sign-in needs its own tab');

  guard.allowNewTabs(false);
  assert.equal(await guard.sweep(), 1, 'the sign-in tab is closed once the dashboard is verified');
  assert.equal(signIn.closed, true);
  assert.equal(kept.closed, false, 'the tab the worker drives is never closed');
});

test('a guard that is disposed stops closing tabs and removes its listener', async () => {
  const kept = fakePage('kept');
  const browser = fakeBrowser([kept]);
  const guard = guardSingleTab(browser, { keep: () => kept });
  assert.equal(browser.listenerCount('targetcreated'), 1);

  guard.dispose();
  assert.equal(browser.listenerCount('targetcreated'), 0);
  const later = fakePage('later');
  browser.emit('targetcreated', target(later));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(later.closed, false);
});

test('a scrape starts on one tab and closes its browser when it finishes', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-tab-hygiene-'));
  const restored = fakePage('restored-seller-tab', { authenticated: true });
  const kept = fakePage('kept-seller-tab', { authenticated: true });
  const browser = fakeBrowser([restored, kept]);
  const runtime = { launch: async () => browser, getPage: () => kept };
  try {
    const result = await scrapeFlipkartRateCards({ marketplace: 'flipkart', fsnCatalog: [], scopeVerticals: [], requiredVerticals: [] }, {
      runtime,
      executablePath: 'test-chrome',
      browserProfileDir: path.join(tempDir, 'profile'),
      cookiesPath: path.join(tempDir, 'cookies.json'),
      fallbackCookiesPath: path.join(tempDir, 'fallback.json'),
      stagingDir: path.join(tempDir, 'staging'),
      delay: async () => {},
      onProgress: () => {}
    });
    assert.equal(result.success, false, 'the empty catalog fails before any search, so only tab hygiene is under test');
    assert.equal(restored.closed, true, 'the restored tab must be closed');
    assert.equal(kept.closed, false);
    assert.equal(browser.closed, true, 'the scrape must close its browser when it finishes');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('releaseOnClose ends a visible scrape browser that the session retained for a sign-in', async () => {
  const launched = [];
  const runtime = {
    async launch(options) {
      const browser = fakeBrowser([fakePage('seller')]);
      browser.options = options;
      launched.push(browser);
      return browser;
    }
  };
  const session = createExternalBrowserSession();
  const lease = await session.acquire(runtime, { headless: false, userDataDir: 'profile' }, { profileKey: 'profile', keepOpen: true });
  assert.equal(lease.retained, true);

  const scrape = releaseOnClose(lease.browser, () => session.close({ profileKey: 'profile', reason: 'scrape-finished' }));
  await scrape.close();

  assert.equal(launched[0].closed, true, 'a visible scrape must not leave its browser open');
  assert.equal(session.hasBrowser(), false);
});
