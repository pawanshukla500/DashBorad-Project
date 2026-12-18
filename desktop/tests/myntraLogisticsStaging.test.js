import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { stageMyntraLogisticsCapture, removeStagedCapture, captureSettledCookies, myntraBootSellerId, isExpectedMyntraBoot } from '../myntraLogisticsCapture.js';

const PDF_A = Buffer.from('%PDF-1.7 card a');
const PDF_B = Buffer.from('%PDF-1.7 card b different');
const sha = buf => createHash('sha256').update(buf).digest('hex');

function fakeFetch({ sellerId = '45833', storeId = 777, pdfs = {} } = {}) {
  const docs = [
    { id: 11, name: 'Logistics & Other Charges Rate Card', description: 'nov', enabled: true, createdOn: 300, documentURL: 'https://x/nov.pdf' },
    { id: 12, name: 'Logistics & Other Charges Rate Card', description: 'apr', enabled: true, createdOn: 200, documentURL: 'https://x/apr.pdf' },
  ];
  return async (url) => {
    const u = String(url);
    if (u.endsWith('/api/boot/partners')) {
      return { ok: true, status: 200, json: async () => ({ session: { sellerId, storeList: [{ newId: storeId }] } }) };
    }
    if (u.includes('/ratecard/user?storeId=')) return { ok: true, status: 200, json: async () => ({ data: docs }) };
    if (u.includes('/api/file-manager/getDownloadUrl?url=')) {
      const docUrl = decodeURIComponent(u.split('url=')[1]);
      const body = pdfs[docUrl];
      return { ok: body !== undefined, status: body !== undefined ? 200 : 404, arrayBuffer: async () => Buffer.from(body || Buffer.alloc(0)) };
    }
    throw new Error(`unexpected url ${u}`);
  };
}

const goodCookies = () => [
  { name: 'session', value: 's3cret-never-printed', domain: '.myntrainfo.com' },
  { name: 'other', value: 'flipkart-cookie', domain: '.flipkart.com' },
];

function stagingDir() {
  return mkdtempSync(path.join(tmpdir(), 'myntra-staging-'));
}

test('boot seller helpers read the session seller id', () => {
  assert.equal(myntraBootSellerId({ session: { sellerId: 45833 } }), '45833');
  assert.equal(myntraBootSellerId({}), '');
  assert.equal(myntraBootSellerId(null), '');
  assert.equal(isExpectedMyntraBoot({ session: { sellerId: '10708' } }, '10708'), true);
  assert.equal(isExpectedMyntraBoot({ session: { sellerId: '10708' } }, '45833'), false);
});

test('no saved cookies fails SIGNIN_REQUIRED and writes nothing', async () => {
  const dir = path.join(stagingDir(), 'staging');
  const out = await stageMyntraLogisticsCapture({
    account: 'myntra_ej', cookiesPath: '/nonexistent/cookies_myntra_ej.json', stagingDir: dir,
    loadCookies: () => [], fetchFn: fakeFetch({ pdfs: {} }),
  });
  assert.equal(out.success, false);
  assert.equal(out.code, 'SIGNIN_REQUIRED');
  assert.equal(readdirSync(path.dirname(dir)).includes('staging'), false);
  rmSync(path.dirname(dir), { recursive: true, force: true });
});

test('wrong-account session fails WRONG_ACCOUNT and stages nothing', async () => {
  const base = stagingDir(); const dir = path.join(base, 'staging');
  const out = await stageMyntraLogisticsCapture({
    account: 'myntra_ej', cookiesPath: '/x/cookies_myntra_ej.json', stagingDir: dir,
    loadCookies: goodCookies, fetchFn: fakeFetch({ sellerId: '10708', pdfs: { 'https://x/nov.pdf': PDF_A } }),
  });
  assert.equal(out.success, false);
  assert.equal(out.code, 'WRONG_ACCOUNT');
  assert.match(out.error, /45833/);
  assert.match(out.error, /10708/);
  assert.equal(existsSync(dir) ? readdirSync(dir).length : 0, 0);
  rmSync(base, { recursive: true, force: true });
});

test('malformed (non-PDF) download fails MALFORMED_PDF and writes no report', async () => {
  const base = stagingDir(); const dir = path.join(base, 'staging');
  const out = await stageMyntraLogisticsCapture({
    account: 'myntra_ej', cookiesPath: '/x/cookies_myntra_ej.json', stagingDir: dir,
    loadCookies: goodCookies,
    fetchFn: fakeFetch({ pdfs: { 'https://x/nov.pdf': Buffer.from('<html>login</html>'), 'https://x/apr.pdf': PDF_B } }),
  });
  assert.equal(out.success, false);
  assert.equal(out.code, 'MALFORMED_PDF');
  assert.equal(existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith('.json')).length : 0, 0);
  rmSync(base, { recursive: true, force: true });
});

test('happy path stages private PDFs+report, then compares unchanged/changed', async () => {
  const base = stagingDir(); const dir = path.join(base, 'staging');
  const pdfs = { 'https://x/nov.pdf': PDF_A, 'https://x/apr.pdf': PDF_B };
  const run = banner => stageMyntraLogisticsCapture({
    account: 'myntra_ej', cookiesPath: '/x/cookies_myntra_ej.json', stagingDir: dir,
    loadCookies: goodCookies, fetchFn: fakeFetch({ pdfs }), onProgress: msg => assert.doesNotMatch(msg, /s3cret/),
  });
  const first = await run();
  assert.equal(first.success, true);
  assert.equal(first.sellerId, '45833');
  assert.equal(first.storeId, 777);
  assert.deepEqual(first.comparisons.map(c => c.status), ['new', 'new']);
  const files = readdirSync(dir).sort();
  assert.deepEqual(files, ['myntra-logistics-myntra_ej-last.json', 'myntra-myntra_ej-11.pdf', 'myntra-myntra_ej-12.pdf']);
  // POSIX permission bits are not enforced by Windows filesystems (0o666).
  if (process.platform !== 'win32') {
    for (const f of files) assert.equal(statSync(path.join(dir, f)).mode & 0o777, 0o600, f);
  }
  const report = JSON.parse(readFileSync(path.join(dir, 'myntra-logistics-myntra_ej-last.json'), 'utf8'));
  assert.equal(report.captures[0].checksum, sha(PDF_A));
  assert.equal('bytes' in report.captures[0], false);

  const second = await run();
  assert.deepEqual(second.comparisons.map(c => c.status), ['unchanged', 'unchanged']);

  pdfs['https://x/nov.pdf'] = Buffer.from('%PDF-1.7 republished nov');
  const third = await run();
  assert.deepEqual(third.comparisons.map(c => c.status), ['changed', 'unchanged']);
  assert.equal(third.files.length, 3);
  removeStagedCapture(third.files);
  assert.deepEqual(readdirSync(dir), []);
  rmSync(base, { recursive: true, force: true });
});

function fakeCdpPage(snapshots) {
  return {
    createCDPSession: async () => ({
      send: async method => (method === 'Network.getAllCookies' ? { cookies: snapshots.shift() || [] } : {}),
      detach: async () => {},
    }),
    cookies: async () => { throw new Error('page.cookies must not be used when CDP works'); },
  };
}

test('settled cookie capture polls all cookies via CDP until session appears', async () => {
  const page = fakeCdpPage([[{ name: '_ga' }], [{ name: '_ga' }, { name: 'session' }]]);
  const sleeps = [];
  const cookies = await captureSettledCookies(page, { attempts: 5, delayMs: 7, sleep: async ms => { sleeps.push(ms); } });
  assert.deepEqual(cookies.map(c => c.name), ['_ga', 'session']);
  assert.deepEqual(sleeps, [7]);
});

test('settled cookie capture falls back to page.cookies without CDP', async () => {
  const snapshots = [[{ name: '_ga' }], [{ name: 'session' }]];
  const page = {
    createCDPSession: async () => { throw new Error('no cdp'); },
    cookies: async () => snapshots.shift() || [],
  };
  const cookies = await captureSettledCookies(page, { attempts: 5, delayMs: 1, sleep: async () => {} });
  assert.deepEqual(cookies.map(c => c.name), ['session']);
});

test('settled cookie capture throws when the session cookie never appears', async () => {
  const page = fakeCdpPage([[{ name: '_ga' }], [{ name: '_ga' }], [{ name: '_ga' }], [{ name: '_ga' }]]);
  await assert.rejects(
    captureSettledCookies(page, { attempts: 2, delayMs: 1, sleep: async () => {} }),
    /refusing to save an incomplete session/,
  );
});

test('captureAllCookies returns every CDP cookie including host-only ones', async () => {
  const { captureAllCookies } = await import('../cookieVault.js');
  const all = [
    { name: 'session', domain: 'partnersapi.myntrainfo.com' },
    { name: '_ga', domain: '.myntrainfo.com' },
  ];
  const cookies = await captureAllCookies(fakeCdpPage([all]));
  assert.deepEqual(cookies.map(c => c.name), ['session', '_ga']);
});

test('captureAllCookies falls back to page.cookies without CDP', async () => {
  const { captureAllCookies } = await import('../cookieVault.js');
  const page = {
    createCDPSession: async () => { throw new Error('no cdp'); },
    cookies: async () => [{ name: 'SESSION' }],
  };
  assert.deepEqual((await captureAllCookies(page)).map(c => c.name), ['SESSION']);
});

test('expired vault session refreshes cookies from the profile once and stages', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'myntra-refresh-'));
  const dir = path.join(base, 'staging');
  let bootCalls = 0;
  let refreshedFor = null;
  const inner = fakeFetch({ pdfs: { 'https://x/nov.pdf': PDF_A, 'https://x/apr.pdf': PDF_B } });
  const seqFetch = async (url, opts) => {
    if (String(url).endsWith('/api/boot/partners')) {
      bootCalls += 1;
      if (bootCalls === 1) return { ok: true, status: 200, json: async () => ({ session: null }) };
    }
    return inner(url, opts);
  };
  const out = await stageMyntraLogisticsCapture({
    account: 'myntra_ej', cookiesPath: '/nonexistent/cookies_myntra_ej.json', stagingDir: dir,
    loadCookies: () => [{ name: 'stale', value: 'x', domain: '.myntrainfo.com' }],
    fetchFn: seqFetch,
    refreshCookies: async (acc) => { refreshedFor = acc; return goodCookies(); },
  });
  assert.equal(out.success, true);
  assert.equal(refreshedFor, 'myntra_ej');
  assert.equal(bootCalls, 2);
  rmSync(base, { recursive: true, force: true });
});

test('wrong-seller portal session never refreshes from the profile', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'myntra-wrong-'));
  const dir = path.join(base, 'staging');
  let refreshed = false;
  const out = await stageMyntraLogisticsCapture({
    account: 'myntra_ej', cookiesPath: '/nonexistent/cookies_myntra_ej.json', stagingDir: dir,
    loadCookies: goodCookies,
    fetchFn: fakeFetch({ sellerId: '10708', pdfs: { 'https://x/nov.pdf': PDF_A, 'https://x/apr.pdf': PDF_B } }),
    refreshCookies: async () => { refreshed = true; return goodCookies(); },
  });
  assert.equal(out.success, false);
  assert.equal(out.code, 'WRONG_ACCOUNT');
  assert.equal(refreshed, false);
  rmSync(base, { recursive: true, force: true });
});
