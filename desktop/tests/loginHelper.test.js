import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { pickFlipkartLoginAccount } from '../workerClient.js';
import { createLoginHelper, nextLoginHelperStep, LOGIN_HELPER_CLIPBOARD_CLEAR_MS } from '../loginHelperWindow.js';

// Windows checkouts use CRLF; the static checks match LF.
const readSource = file => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const FAKE_PASSWORD = 'fixture-not-a-real-password';
const session = { idToken: 'fixture-token', user: { role: 'operator' } };

const account = (id, marketplace, accountId, extra = {}) => ({ id, marketplace, account_id: accountId, display_name: `${marketplace} ${accountId}`, login_id: `login-${id}`, has_password: true, is_active: true, ...extra });

test('pickFlipkartLoginAccount: default first, inactive skipped, Shopsy uses Flipkart, none gives null', () => {
  const list = [account(1, 'amazon', 'default'), account(2, 'flipkart', 'second'), account(3, 'flipkart', 'default')];
  assert.equal(pickFlipkartLoginAccount(list).id, 3, 'account_id default wins');
  assert.equal(pickFlipkartLoginAccount(list, 'shopsy').id, 3, 'Shopsy shares the Flipkart login');
  assert.equal(pickFlipkartLoginAccount(list, 'flipkart_shopsy').id, 3);
  assert.equal(pickFlipkartLoginAccount([account(2, 'flipkart', 'second'), account(3, 'flipkart', 'default', { is_active: false })]).id, 2, 'inactive default skipped');
  assert.equal(pickFlipkartLoginAccount([account(4, 'shopsy', 'default')]), null, 'only Flipkart rows hold the Seller Hub login');
  assert.equal(pickFlipkartLoginAccount([account(5, 'flipkart', 'default', { is_active: false })]), null);
  assert.equal(pickFlipkartLoginAccount([]), null);
  assert.equal(pickFlipkartLoginAccount(null), null);
  assert.equal(pickFlipkartLoginAccount(list, 'myntra_vb'), null, 'not a Flipkart channel');
});

test('pickFlipkartLoginAccount: configured account, then a credentialed default, then any credentialed row', () => {
  const emptyDefault = account(1, 'flipkart', 'default', { login_id: null, has_password: false });
  const vb = account(2, 'flipkart', 'vb');
  const ej = account(3, 'flipkart', 'ej');
  assert.equal(pickFlipkartLoginAccount([emptyDefault, vb]).id, 2, 'the empty seeded default loses to a credentialed row');
  assert.equal(pickFlipkartLoginAccount([emptyDefault, vb], 'shopsy').id, 2, 'Shopsy uses the same Flipkart rows');
  assert.equal(pickFlipkartLoginAccount([account(4, 'flipkart', 'default'), vb, ej], 'flipkart', 'ej').id, 3, 'the configured account wins');
  assert.equal(pickFlipkartLoginAccount([vb, account(4, 'flipkart', 'default')], 'flipkart', 'missing').id, 4, 'a credentialed default wins without a configured match');
  assert.equal(pickFlipkartLoginAccount([emptyDefault, vb, account(5, 'flipkart', 'ej', { is_active: false })], 'flipkart', 'ej').id, 2, 'an inactive configured row is skipped');
  assert.equal(pickFlipkartLoginAccount([emptyDefault, account(6, 'flipkart', 'vb', { login_id: '', has_password: false })]).id, 1, 'nothing saved: the default row, so the pop-up says so');
  assert.equal(pickFlipkartLoginAccount([account(7, 'flipkart', 'vb', { login_id: '', has_password: false })]), null);
});

test('nextLoginHelperStep opens on a Flipkart sign-in wait and closes only when the wait ends', () => {
  assert.deepEqual(nextLoginHelperStep(false, { status: 'login_prompt', marketplace: 'flipkart_shopsy' }), { waiting: true, action: 'open' });
  assert.deepEqual(nextLoginHelperStep(true, { status: 'login_prompt', marketplace: 'flipkart_shopsy' }), { waiting: true, action: null }, 'repeat prompts do not reopen a closed pop-up');
  assert.deepEqual(nextLoginHelperStep(true, { status: 'navigating' }), { waiting: true, action: null }, 'sign-in navigation keeps it open');
  for (const status of ['completed', 'error', 'extracting', 'login_required', 'idle']) {
    assert.deepEqual(nextLoginHelperStep(true, { status }), { waiting: false, action: 'close' }, status);
  }
  assert.deepEqual(nextLoginHelperStep(false, { status: 'completed' }), { waiting: false, action: null }, 'an on-demand pop-up stays open');
  assert.deepEqual(nextLoginHelperStep(false, { status: 'login_prompt', marketplace: 'myntra_vb' }), { waiting: false, action: null });
});

async function withFixtureBackend(run, { accounts = [account(7, 'flipkart', 'default')], revealStatus = 200 } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/health') return res.end(JSON.stringify({ dataSource: 'sql' }));
    requests.push({ url: req.url, auth: req.headers.authorization });
    if (req.url === '/api/marketplace-accounts') return res.end(JSON.stringify({ accounts }));
    const reveal = req.url.match(/^\/api\/marketplace-accounts\/(\d+)\/reveal$/);
    if (reveal) {
      res.statusCode = revealStatus;
      return res.end(JSON.stringify(revealStatus === 200 ? { id: Number(reveal[1]), password: FAKE_PASSWORD } : { error: 'Forbidden' }));
    }
    res.statusCode = 404;
    return res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const previous = { node: process.env.NODE_ENV, api: process.env.API_SERVER_URL }, originalFetch = globalThis.fetch;
  process.env.NODE_ENV = 'test';
  process.env.API_SERVER_URL = `http://127.0.0.1:${server.address().port}`;
  globalThis.fetch = (url, options) => String(url).startsWith(process.env.API_SERVER_URL) ? originalFetch(url, options) : Promise.reject(new Error('External network disabled in fixture test'));
  const client = await import('../workerClient.js');
  client.clearCachedActiveServer();
  try {
    await run(client, requests);
  } finally {
    client.clearCachedActiveServer();
    globalThis.fetch = originalFetch;
    if (previous.node === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous.node;
    if (previous.api === undefined) delete process.env.API_SERVER_URL; else process.env.API_SERVER_URL = previous.api;
    await new Promise(resolve => server.close(resolve));
  }
}

class FakeWindow extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.destroyed = false;
    this.webContents = Object.assign(new EventEmitter(), { mainFrame: {}, setWindowOpenHandler: handler => { this.openHandler = handler; } });
    FakeWindow.instances.push(this);
  }
  isDestroyed() { return this.destroyed; }
  loadFile(file, options) { this.loaded = file; this.loadOptions = options; }
  showInactive() { this.shown = 'inactive'; }
  show() { this.shown = 'focused'; }
  close() { this.destroyed = true; this.emit('closed'); }
}
FakeWindow.instances = [];

function harness(client, extra = {}) {
  const handlers = new Map();
  const timers = [];
  // Asynchronous, as in Electron 44 and later.
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const clipboard = {
    text: '',
    async writeText(value) { await tick(); this.text = value; },
    async readText() { await tick(); return this.text; }
  };
  const helper = createLoginHelper({
    BrowserWindow: FakeWindow, clipboard,
    screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }) },
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    preloadPath: '/fake/loginHelperPreload.cjs', htmlPath: '/fake/ui/loginHelper.html',
    loadAccount: () => client.fetchSavedFlipkartLoginViaApi(session),
    revealPassword: id => client.revealMarketplacePasswordViaApi(session, id),
    setTimeoutFn: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeoutFn: () => {},
    ...extra
  });
  const win = () => FakeWindow.instances.at(-1);
  const invoke = (channel, ...args) => handlers.get(channel)({ sender: win().webContents, senderFrame: win().webContents.mainFrame }, ...args);
  return { helper, handlers, timers, clipboard, win, invoke };
}

test('the pop-up loads the login ID only; the password is requested only when asked, then dropped on close', async () => {
  await withFixtureBackend(async (client, requests) => {
    const { helper, invoke, win } = harness(client);
    helper.open();
    assert.deepEqual(win().loadOptions, { query: { theme: 'light' } }, 'opens in the light theme by default');
    const state = await invoke('login-helper:get-state');
    assert.deepEqual(state, { success: true, account: { label: 'flipkart default', loginId: 'login-7', hasPassword: true } });
    assert.deepEqual(requests.map(request => request.url), ['/api/marketplace-accounts'], 'no reveal until the user asks');
    assert.equal(requests[0].auth, 'Bearer fixture-token');
    assert.equal(JSON.stringify(state).includes(FAKE_PASSWORD), false);

    assert.deepEqual(await invoke('login-helper:reveal'), { success: true, password: FAKE_PASSWORD });
    await invoke('login-helper:reveal');
    assert.equal(requests.filter(request => request.url.endsWith('/reveal')).length, 1, 'kept in memory while open');

    win().close();
    assert.equal(helper.isOpen(), false);
    helper.open();
    await invoke('login-helper:reveal');
    assert.deepEqual(requests.map(request => request.url), ['/api/marketplace-accounts', '/api/marketplace-accounts/7/reveal',
      '/api/marketplace-accounts', '/api/marketplace-accounts/7/reveal'], 'closing dropped the cached account and password');
  });
});

test('an analyst (403 on reveal) still gets the login ID, with a clear note', async () => {
  await withFixtureBackend(async (client) => {
    const { helper, invoke } = harness(client);
    helper.open();
    assert.equal((await invoke('login-helper:get-state')).account.loginId, 'login-7');
    const reveal = await invoke('login-helper:reveal');
    assert.equal(reveal.success, false);
    assert.equal(reveal.forbidden, true);
    assert.match(reveal.error, /operator or admin/);
    assert.equal((await invoke('login-helper:copy', 'password')).forbidden, true);
    assert.equal((await invoke('login-helper:copy', 'login_id')).success, true);
  }, { revealStatus: 403 });
});

test('no saved Flipkart account gives a clear empty state and never asks for a password', async () => {
  await withFixtureBackend(async (client, requests) => {
    const { helper, invoke } = harness(client);
    helper.open();
    assert.deepEqual(await invoke('login-helper:get-state'), { success: true, account: null });
    const reveal = await invoke('login-helper:reveal');
    assert.equal(reveal.success, false);
    assert.equal(requests.some(request => request.url.endsWith('/reveal')), false);
  }, { accounts: [account(9, 'amazon', 'default')] });
});

test('copy goes through the main-process clipboard and clears it after 45 s only if it still holds the value', async () => {
  await withFixtureBackend(async (client) => {
    const { helper, invoke, timers, clipboard } = harness(client);
    helper.open();
    assert.deepEqual(await invoke('login-helper:copy', 'password'), { success: true, clearsAfterSeconds: 45 });
    assert.equal(clipboard.text, FAKE_PASSWORD);
    assert.equal(timers.at(-1).ms, LOGIN_HELPER_CLIPBOARD_CLEAR_MS);
    assert.equal(LOGIN_HELPER_CLIPBOARD_CLEAR_MS, 45_000);
    timers.at(-1).fn();
    await helper.dispose();
    assert.equal(clipboard.text, '', 'cleared');

    await invoke('login-helper:copy', 'login_id');
    assert.equal(clipboard.text, 'login-7');
    clipboard.text = 'something the user copied later';
    timers.at(-1).fn();
    await helper.dispose();
    assert.equal(clipboard.text, 'something the user copied later', 'never clears what the user copied afterwards');
    assert.equal((await invoke('login-helper:copy', 'cookies')).success, false, 'only the two fields can be copied');
  });
});

test('dispose clears a copied value at once, but never what the user copied afterwards; closing the pop-up disposes', async () => {
  await withFixtureBackend(async (client) => {
    const { helper, invoke, clipboard, win } = harness(client);
    helper.open();
    await invoke('login-helper:copy', 'password');
    await helper.dispose();
    assert.equal(clipboard.text, '', 'matching clipboard cleared immediately');

    await invoke('login-helper:copy', 'login_id');
    clipboard.text = 'something the user copied later';
    await helper.dispose();
    assert.equal(clipboard.text, 'something the user copied later', 'non-matching clipboard left alone');
    assert.equal(helper.dispose(), null, 'nothing pending: the app may quit at once');

    await invoke('login-helper:copy', 'password');
    win().close();
    await helper.dispose();
    assert.equal(clipboard.text, '', 'closing the pop-up runs the pending clear');

    helper.open();
    await invoke('login-helper:get-state');
    const copying = invoke('login-helper:copy', 'login_id');
    await new Promise(resolve => setImmediate(resolve));
    await helper.dispose();
    await copying;
    assert.equal(clipboard.text, '', 'a clear asked for during a copy waits for that copy');
  });
});

test('in the dark theme the window and page open dark (no white flash)', async () => {
  await withFixtureBackend(async (client) => {
    const { helper, win } = harness(client, { theme: () => 'dark' });
    helper.open();
    assert.equal(win().options.backgroundColor, '#1e293b');
    assert.deepEqual(win().loadOptions, { query: { theme: 'dark' } });
    helper.dispose();
  });
});

test('the pop-up is a sandboxed, isolated, always-on-top window with navigation denied, one at a time', async () => {
  await withFixtureBackend(async (client) => {
    const { helper, handlers, win } = harness(client);
    const before = FakeWindow.instances.length;
    helper.open();
    helper.open();
    assert.equal(FakeWindow.instances.length, before + 1, 'one pop-up at a time');
    const { options } = win();
    assert.deepEqual(options.webPreferences, { preload: '/fake/loginHelperPreload.cjs', nodeIntegration: false, contextIsolation: true, sandbox: true });
    assert.equal(options.alwaysOnTop, true);
    assert.equal(options.resizable, false);
    assert.equal(options.useContentSize, true, 'the size is the page area, so the status line fits');
    assert.equal(options.backgroundColor, '#ffffff');
    assert.ok(options.height >= 300);
    assert.match(readSource('ui/loginHelper.css'), /body \{[^}]*height: 100vh;[^}]*overflow-y: auto;/, 'the pop-up page scrolls');
    assert.equal(options.x + options.width, 1920 - 12, 'right edge of the work area');
    assert.equal(win().loaded, '/fake/ui/loginHelper.html');
    assert.deepEqual(win().openHandler(), { action: 'deny' });
    let prevented = 0;
    for (const event of ['will-navigate', 'will-attach-webview']) win().webContents.emit(event, { preventDefault: () => { prevented += 1; } });
    assert.equal(prevented, 2);
    win().emit('ready-to-show');
    assert.equal(win().shown, 'inactive', 'an automatic pop-up does not steal focus');
    const foreign = await handlers.get('login-helper:reveal')({ sender: {}, senderFrame: {} });
    assert.deepEqual(foreign, { success: false, error: 'Untrusted login helper sender.' });
  });
});

test('the password never reaches a log, and the pop-up preload exposes only its four calls (static)', () => {
  const sources = { 'loginHelperWindow.js': readSource('loginHelperWindow.js'), 'ui/loginHelper.js': readSource('ui/loginHelper.js'), 'workerClient.js': readSource('workerClient.js') };
  for (const [file, source] of Object.entries(sources)) {
    assert.doesNotMatch(source, /(?:console\.\w+|desktopLogger\.\w+|\blog\w*)\([^;]*password/i, file);
  }
  assert.doesNotMatch(sources['ui/loginHelper.js'], /console\./);
  const preload = readSource('loginHelperPreload.cjs');
  assert.deepEqual([...preload.matchAll(/ipcRenderer\.invoke\('([^']+)'/g)].map(match => match[1]),
    ['login-helper:get-state', 'login-helper:reveal', 'login-helper:copy', 'login-helper:close']);
  const html = readSource('ui/loginHelper.html');
  assert.match(html, /Content-Security-Policy" content="default-src 'none'; script-src 'self'/);
  assert.match(html, /aria-label="Copy login ID"/);
  assert.match(html, /aria-label="Copy password"/);
  assert.match(html, /id="lh-account" class="lh-muted" aria-live="polite"/, 'a failed account lookup is announced');
});

test('main.js wires the pop-up to the sign-in wait, skips it in smoke mode, and reports manual runs (static)', () => {
  const main = readSource('main.js');
  const sync = main.slice(main.indexOf('function syncLoginHelper('), main.indexOf('function broadcastMonitorState('));
  assert.match(sync, /if \(smokeOutput\) return;/);
  assert.match(main, /function broadcastMonitorState\(patch = \{\}\) \{\n[^\n]*\n\s*syncLoginHelper\(monitorState\);/);
  const onDemand = main.slice(main.indexOf("registerHandler('login-helper-open'"));
  assert.match(onDemand.slice(0, 300), /if \(smokeOutput\) return \{ success: false/);
  assert.doesNotMatch(main, /decryptMarketplaceCredential\(/, 'the desktop never decrypts with a server key');
  assert.match(readSource('preload.cjs'), /showSavedLogin: \(\) => ipcRenderer\.invoke\('login-helper-open'\)/);
  assert.match(readSource('ui/index.html'), /id="btn-show-saved-login"/);

  const manual = main.slice(main.indexOf('async function reportManualExtraction('), main.indexOf('// ── Live Browser Monitor'));
  assert.match(manual, /source: 'desktop_manual'/);
  assert.match(manual, /\['operator', 'admin'\]\.includes\(session\.user\?\.role\)/);
  const scrape = main.slice(main.indexOf("registerHandler('start-scrape'"), main.indexOf('// Brand & FSN Live Catalog'));
  assert.match(scrape, /reportManualRun\(\{ error:/, 'a failed manual run reports its failure');
  assert.ok(scrape.indexOf('persistReview(') < scrape.indexOf('reportManualRun({ cards'), 'results are reported only after they are staged');
  const staging = scrape.slice(scrape.indexOf('catch (stageErr)'), scrape.indexOf("'scrape.staged'"));
  assert.match(staging, /reportManualRun\(\{ error: `Extraction review staging failed: \$\{stageErr\.message\}`/, 'a staging failure is reported as a failed run');
  assert.match(scrape, /scope: \{ brand: mergedOptions\.brand, verticals: verticalSelection\.scopeVerticals, coverage \}/, 'the run scope travels with every report');
  assert.match(manual, /source: 'desktop_manual', scope/);
  assert.match(main, /fetchSavedFlipkartLoginViaApi\(await loginHelperSession\(\), 'flipkart', String\(config\.seller_account \|\| config\.sellerAccount/, 'the pop-up loads the configured seller account');
  const quit = main.slice(main.indexOf("app.on('before-quit'"));
  assert.match(quit.slice(0, 120), /loginHelper\.dispose\(\);/, 'before-quit clears the copied password');
  assert.match(quit, /if \(!clipboardClear && [\s\S]*?\.then\(\(\) => loginHelper\.dispose\(\)\)\.then\(/, 'and quitting waits for that clear');
  assert.match(main, /theme: \(\) => loadConfig\(\)\.uiTheme/, 'the pop-up follows the saved light/dark theme');
  assert.match(readSource('ui/loginHelper.js'), /dataset\.theme = new URLSearchParams\(location\.search\)\.get\('theme'\) === 'dark'/);
  assert.match(main, /loginHelper\.dispose\(\);\n\s*autoUpdater\.quitAndInstall\(/, 'the update restart clears it too');
});

test('a brand- or vertical-scoped manual run sends nothing to the server; a full run reports', async () => {
  const { isFullManualRunScope } = await import('../workerClient.js');
  assert.equal(isFullManualRunScope(), true);
  assert.equal(isFullManualRunScope({ brand: 'all', verticals: [], coverage: { complete: true } }), true);
  assert.equal(isFullManualRunScope({ brand: 'ALL', coverage: {} }), true, 'unknown coverage is not incomplete');
  assert.equal(isFullManualRunScope({ brand: 'Acme' }), false);
  assert.equal(isFullManualRunScope({ verticals: ['kurta'] }), false);
  assert.equal(isFullManualRunScope({ coverage: { complete: false } }), false);

  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/health') return res.end(JSON.stringify({ dataSource: 'sql' }));
      requests.push({ url: req.url, body: body ? JSON.parse(body) : null });
      if (req.url === '/api/worker-jobs') return res.end(JSON.stringify({ success: true, job: { id: requests.length } }));
      return res.end(JSON.stringify({ success: true }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const previous = { node: process.env.NODE_ENV, api: process.env.API_SERVER_URL };
  process.env.NODE_ENV = 'test';
  process.env.API_SERVER_URL = `http://127.0.0.1:${server.address().port}`;
  const client = await import('../workerClient.js');
  client.clearCachedActiveServer();
  const run = scope => client.reportScheduledExtractionViaApi(session, { marketplaceCards: [{ marketplace: 'flipkart', category: 'kurta' }], localDate: '2026-12-04', marketplaces: ['flipkart'], runStartedAt: `S-${requests.length}`, source: 'desktop_manual', scope });
  try {
    assert.deepEqual(await run({ brand: 'Acme', verticals: [], coverage: { complete: true } }), [{ marketplace: 'flipkart', jobId: null, status: 'kept_local', error: null }]);
    assert.equal((await run({ brand: 'all', verticals: ['kurta'], coverage: { complete: true } }))[0].status, 'kept_local');
    assert.equal((await run({ brand: 'all', verticals: [], coverage: { complete: false } }))[0].status, 'kept_local');
    assert.equal(requests.length, 0, 'scoped runs send nothing');
    assert.equal((await run({ brand: 'all', verticals: [], coverage: { complete: true } }))[0].status, 'submitted');
    assert.equal(requests[0].url, '/api/worker-jobs', 'a full run reports');
    const scheduled = await client.reportScheduledExtractionViaApi(session, { marketplaceCards: [{ marketplace: 'flipkart', category: 'kurta' }], localDate: '2026-12-04', marketplaces: ['flipkart'], runStartedAt: 'S-sched', scope: { brand: 'Acme' } });
    assert.equal(scheduled[0].status, 'submitted', 'the scope rule applies to manual runs only');
  } finally {
    client.clearCachedActiveServer();
    if (previous.node === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous.node;
    if (previous.api === undefined) delete process.env.API_SERVER_URL; else process.env.API_SERVER_URL = previous.api;
    await new Promise(resolve => server.close(resolve));
  }
});

test('a manual run report uses source desktop_manual, its own key and MANUAL_RUN_FAILED', async () => {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/health') return res.end(JSON.stringify({ dataSource: 'sql' }));
      requests.push({ url: req.url, body: body ? JSON.parse(body) : null });
      if (req.url === '/api/worker-jobs') return res.end(JSON.stringify({ success: true, job: { id: requests.length } }));
      return res.end(JSON.stringify({ success: true }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const previous = { node: process.env.NODE_ENV, api: process.env.API_SERVER_URL };
  process.env.NODE_ENV = 'test';
  process.env.API_SERVER_URL = `http://127.0.0.1:${server.address().port}`;
  const client = await import('../workerClient.js');
  client.clearCachedActiveServer();
  try {
    const ok = await client.reportScheduledExtractionViaApi(session, { marketplaceCards: [{ marketplace: 'flipkart', category: 'kurta' }], localDate: '2026-12-04', marketplaces: ['flipkart'], runStartedAt: 'M1', source: 'desktop_manual' });
    assert.equal(ok[0].status, 'submitted');
    assert.deepEqual(requests[0].body, { marketplace: 'flipkart', seller_account: 'default', job_type: 'RATE_CARD_SYNC', idempotency_key: 'manual:flipkart:default:2026-12-04:1:M1', parameters: { source: 'desktop_manual' } });
    const failed = await client.reportScheduledExtractionViaApi(session, { error: 'Seller Hub sign-in required', localDate: '2026-12-04', marketplaces: ['shopsy'], runStartedAt: 'M2', source: 'desktop_manual' });
    assert.equal(failed[0].status, 'failure_reported');
    assert.equal(requests.at(-1).body.error_code, 'MANUAL_RUN_FAILED');
  } finally {
    client.clearCachedActiveServer();
    if (previous.node === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous.node;
    if (previous.api === undefined) delete process.env.API_SERVER_URL; else process.env.API_SERVER_URL = previous.api;
    await new Promise(resolve => server.close(resolve));
  }
});
