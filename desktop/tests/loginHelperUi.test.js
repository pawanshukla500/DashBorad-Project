import test from 'node:test';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { getChromeExecutablePath } from '../chromeFinder.js';

// Drives the real saved-login pop-up page in Chrome, with the preload bridge mocked.
// Skipped locally where no Chrome is installed; CI has Chrome, so there a missing Chrome fails the file.
const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');
const chromePath = (() => { try { const found = getChromeExecutablePath(); return fs.existsSync(found) ? found : null; } catch { return null; } })();
if (!chromePath && process.env.CI) throw new Error('Chrome is required for the pop-up UI tests on CI; install it or fix desktop/chromeFinder.js.');
const SECRET = 'S3cret-pass-123';
const ACCOUNT = { id: 7, label: 'Flipkart (VB Exports)', loginId: 'vb.exports@example.com', hasPassword: true };

function bridge({ state = { success: true, account: ACCOUNT }, reveal = { success: true, password: SECRET }, copy = { success: true, clearsAfterSeconds: 45 } } = {}) {
  return `(() => {
    const responses = ${JSON.stringify({ state, reveal, copy })};
    window.__calls = [];
    const call = (name, args) => { window.__calls.push([name, ...args]); return Promise.resolve(responses[name] ?? { success: true }); };
    window.loginHelper = {
      getState: () => call('state', []),
      revealPassword: () => call('reveal', []),
      copy: field => call('copy', [field]),
      close: () => call('close', [])
    };
  })();`;
}

async function withPage(t, options, run, theme = 'light') {
  const browser = await puppeteer.launch({ executablePath: chromePath, headless: 'new', args: ['--no-sandbox', '--disable-gpu'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.evaluateOnNewDocument(bridge(options));
  await page.goto(new URL(`../ui/loginHelper.html?theme=${theme}`, import.meta.url).href, { waitUntil: 'load' });
  await run(page);
  assert.deepEqual(errors, [], 'the pop-up must load without script or CSP errors');
}

const text = (page, selector) => page.$eval(selector, node => node.textContent.trim());
const calls = page => page.evaluate(() => window.__calls);
const waitFor = (page, fn, ...args) => page.waitForFunction(fn, { timeout: 5000 }, ...args);
const skip = chromePath ? false : 'no Chrome executable found for the pop-up UI test';

test('the saved login loads: login ID is filled, password stays hidden, copy works', { skip }, async t => {
  await withPage(t, {}, async page => {
    await waitFor(page, () => !document.getElementById('lh-fields').hidden);
    assert.equal(await text(page, '#lh-account'), 'Flipkart (VB Exports)');
    assert.equal(await page.$eval('#lh-login-id', node => node.value), ACCOUNT.loginId);
    assert.equal(await page.$eval('#lh-login-id', node => node.readOnly), true);
    assert.equal(await page.$eval('#lh-password', node => node.type), 'password');
    assert.equal(await page.$eval('#lh-password', node => node.value), '');
    assert.equal(await page.$eval('#lh-copy-login', node => node.disabled), false);
    assert.equal(await page.$eval('#lh-retry', node => node.hidden), true);
  });
});

test('Show reveals the password once, Hide clears it from the field and the page', { skip }, async t => {
  await withPage(t, {}, async page => {
    await waitFor(page, () => !document.getElementById('lh-fields').hidden);
    await page.click('#lh-toggle');
    await waitFor(page, () => document.getElementById('lh-password').type === 'text');
    assert.equal(await page.$eval('#lh-password', node => node.value), 'S3cret-pass-123');
    assert.equal(await text(page, '#lh-toggle'), 'Hide');
    assert.equal(await page.$eval('#lh-toggle', node => node.getAttribute('aria-pressed')), 'true');
    assert.equal(await text(page, '#lh-status'), 'Password shown.');
    await page.click('#lh-toggle');
    await waitFor(page, () => document.getElementById('lh-password').type === 'password');
    assert.equal(await text(page, '#lh-status'), 'Password hidden.');
    assert.equal(await page.$eval('#lh-password', node => node.value), '');
    assert.equal(await text(page, '#lh-toggle'), 'Show');
    assert.equal((await page.content()).includes('S3cret-pass-123'), false, 'a hidden password must not remain in the page');
    assert.deepEqual((await calls(page)).filter(([name]) => name === 'reveal').length, 1, 'the reveal is requested once per Show');
  });
});

test('copying reports the 45 second clipboard clear and sends the right field', { skip }, async t => {
  await withPage(t, {}, async page => {
    await waitFor(page, () => !document.getElementById('lh-fields').hidden);
    await page.click('#lh-copy-login');
    await waitFor(page, () => document.getElementById('lh-status').textContent.includes('copied'));
    assert.equal(await text(page, '#lh-status'), 'Login ID copied. The clipboard clears in 45 seconds.');
    await page.click('#lh-copy-password');
    await waitFor(page, () => document.getElementById('lh-status').textContent.startsWith('Password copied'));
    assert.deepEqual((await calls(page)).filter(([name]) => name === 'copy').map(([, field]) => field), ['login_id', 'password']);
  });
});

test('a forbidden reveal (not operator or admin) disables password actions and explains why', { skip }, async t => {
  await withPage(t, { reveal: { success: false, forbidden: true, error: 'Only an operator or admin can see the saved password.' } }, async page => {
    await waitFor(page, () => !document.getElementById('lh-fields').hidden);
    await page.click('#lh-toggle');
    await waitFor(page, () => document.getElementById('lh-toggle').disabled);
    assert.equal(await page.$eval('#lh-copy-password', node => node.disabled), true);
    assert.equal(await page.$eval('#lh-password', node => node.placeholder), 'Not available');
    assert.match(await text(page, '#lh-status'), /Only an operator or admin/);
    assert.equal(await page.$eval('#lh-copy-login', node => node.disabled), false, 'the login ID stays available');
  });
});

test('no saved login shows guidance and hides the fields; no saved password disables password actions', { skip }, async t => {
  await withPage(t, { state: { success: true, account: null } }, async page => {
    await waitFor(page, () => document.getElementById('lh-account').textContent.includes('No Flipkart login is saved'));
    assert.equal(await page.$eval('#lh-fields', node => node.hidden), true);
  });
  await withPage(t, { state: { success: true, account: { ...ACCOUNT, hasPassword: false } } }, async page => {
    await waitFor(page, () => !document.getElementById('lh-fields').hidden);
    assert.equal(await page.$eval('#lh-toggle', node => node.disabled), true);
    assert.equal(await page.$eval('#lh-copy-password', node => node.disabled), true);
    assert.match(await text(page, '#lh-status'), /No password is saved/);
  });
});

test('a failed load shows the reason and Retry loads the login again', { skip }, async t => {
  await withPage(t, { state: { success: false, error: 'ReconCentral is unreachable.' } }, async page => {
    await waitFor(page, () => !document.getElementById('lh-retry').hidden);
    assert.equal(await text(page, '#lh-account'), 'ReconCentral is unreachable.');
    await page.evaluate(() => { window.loginHelper.getState = () => Promise.resolve({ success: true, account: { id: 7, label: 'Retried', loginId: 'again@example.com', hasPassword: true } }); });
    await page.click('#lh-retry');
    await waitFor(page, () => !document.getElementById('lh-fields').hidden);
    assert.equal(await text(page, '#lh-account'), 'Retried');
  });
});

test('Escape and the close button both ask the main process to close the pop-up', { skip }, async t => {
  await withPage(t, {}, async page => {
    await waitFor(page, () => !document.getElementById('lh-fields').hidden);
    await page.keyboard.press('Escape');
    await waitFor(page, () => window.__calls.some(([name]) => name === 'close'));
    await page.click('#lh-close');
    await waitFor(page, () => window.__calls.filter(([name]) => name === 'close').length === 2);
  });
});

test('the theme passed by the main window is applied to the pop-up', { skip }, async t => {
  await withPage(t, {}, async page => {
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
  }, 'dark');
});
