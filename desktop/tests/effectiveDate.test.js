import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const admin = { idToken: 'fixture', user: { role: 'admin' } };
const cards = [{ marketplace: 'flipkart', category: 'kurta' }];

async function withFixtureBackend(handler, run) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      requests.push({ url: req.url, body });
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/health') return res.end(JSON.stringify({ dataSource: 'sql' }));
      if (req.url === '/api/worker-jobs') return res.end(JSON.stringify({ success: true, job: { id: 'sync-1' } }));
      if (req.url.endsWith('/results')) return res.end(JSON.stringify({ success: true }));
      if (req.url.endsWith('/publish')) return handler(req, res, body);
      res.statusCode = 404;
      return res.end('{}');
    });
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

test('only a real, marketplace-documented date can start a version', async () => {
  const { assertDocumentedEffectiveDate } = await import('../workerClient.js');
  assert.equal(assertDocumentedEffectiveDate('2026-11-01'), '2026-11-01');
  assert.equal(assertDocumentedEffectiveDate(' 2026-02-28 '), '2026-02-28');
  for (const bad of [undefined, null, '', 'tomorrow', 'Immediate', '2026-13-45', '2026-02-30', '01/11/2026', 20261101]) {
    assert.throws(() => assertDocumentedEffectiveDate(bad), /marketplace documented/, `rejects ${String(bad)}`);
  }
});

test('publication without the reviewer\'s date never creates a job or reaches the backend', async () => {
  await withFixtureBackend(() => assert.fail('publish must not be called'), async (client, requests) => {
    await assert.rejects(client.publishReviewedRatesViaApi(admin, cards, { flipkart: 'fingerprint' }), /marketplace documented/);
    await assert.rejects(client.publishReviewedRatesViaApi(admin, cards, { flipkart: 'fingerprint' }, 'default', () => true, 'Immediate'), /marketplace documented/);
    assert.deepEqual(requests, [], 'no job is created or submitted when the date is missing');
  });
});

test('the documented date is sent to the publish endpoint', async () => {
  await withFixtureBackend((req, res) => res.end(JSON.stringify({ success: true, publishResult: { published: true, diffCount: 1, versionName: 'v-test', message: 'ok' } })), async (client, requests) => {
    const result = await client.publishReviewedRatesViaApi(admin, cards, { flipkart: 'fingerprint' }, 'default', () => true, '2026-11-01');
    assert.equal(result.updated, true);
    const publish = requests.find(request => request.url.endsWith('/publish'));
    assert.deepEqual(JSON.parse(publish.body), { effectiveDate: '2026-11-01' });
  });
});

test('an account switch while the backend is being discovered cancels the publish request', async () => {
  await withFixtureBackend(() => assert.fail('publish must not be called'), async (client, requests) => {
    let checks = 0;
    // current through submission (start, two checks while submitting, one after), then the account changes
    // during backend discovery: the fifth check is the one made right before the publish request
    const isCurrent = () => ++checks < 5;
    await assert.rejects(client.publishReviewedRatesViaApi(admin, cards, { flipkart: 'fingerprint' }, 'default', isCurrent, '2026-11-01'), /account changed/);
    assert.equal(requests.some(request => request.url.endsWith('/publish')), false);
  });
});

test('the review modal requires the date and the app never assumes one', () => {
  const html = fs.readFileSync(path.join(desktopDir, 'ui/index.html'), 'utf8');
  const renderer = fs.readFileSync(path.join(desktopDir, 'ui/renderer.js'), 'utf8');
  const main = fs.readFileSync(path.join(desktopDir, 'main.js'), 'utf8');
  const standalone = fs.readFileSync(path.join(desktopDir, 'desktopServer.mjs'), 'utf8');
  assert.match(html, /<input type="date" id="modal-effective-date"[^>]*\brequired\b[^>]*aria-describedby="modal-effective-date-help"/);
  assert.match(html, /<label for="modal-effective-date"/, 'the field has an accessible label');
  assert.ok(renderer.includes('documentedEffectiveDateValue()') && renderer.includes('effectiveDate,'), 'the renderer sends the entered date');
  assert.ok(/modal-effective-date'\)\?\.addEventListener\('input', \(\) => \{[\s\S]*?refreshApprovePublishState\(\)/.test(renderer), 'the approve button follows the date field');
  assert.ok(main.includes('isCurrent, options.effectiveDate)'), 'Electron main passes the reviewer\'s date');
  assert.ok(standalone.includes('isCurrent, body.options?.effectiveDate)'), 'the standalone server passes the reviewer\'s date');
  assert.ok(!/Effective Date: '\s*\+\s*\(currentEffectiveDate \|\| 'Immediate'\)/.test(renderer), 'the scrape date is no longer presented as the effective date');
  assert.ok(renderer.includes('effectiveDateReviewKey !== currentReviewKey()') && renderer.includes('resetEffectiveDateField();'), 'a date typed for one review is never reused for another');
  const css = fs.readFileSync(path.join(desktopDir, 'ui/style.css'), 'utf8');
  assert.match(css, /\.btn:disabled[\s\S]*cursor:\s*not-allowed/, 'a disabled publish button must look disabled');
  assert.ok(renderer.includes('currentReviewKey() !== reviewKeyAtStart'), 'a review replaced while publishing starts must not be published with the old date');
  assert.ok(!/btnApprovePublish\.disabled = false/.test(renderer), 'the approve button is re-enabled only through the date gate');
  assert.ok(renderer.includes('[Autonomous Auto-Sync] Skipped') && !renderer.includes("executePublishToDatabase({ autonomous: true })"), 'unattended auto-sync cannot publish without a documented date');
});
