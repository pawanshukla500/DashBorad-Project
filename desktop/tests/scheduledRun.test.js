import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRateCardCapture } from '../rateCardCapture.js';
import { parsePortalRateSnapshot } from '../portalRates.js';
import { normalizeScrapedCards } from '../scrapeResults.js';
import { rateFixture } from './fixtures/portalRateFixture.js';

const session = { idToken: 'fixture', user: { role: 'operator', firebase_uid: 'u1' } };
const readSource = file => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

function observeSettlement(capture, settlement) {
  capture.observe({
    url: 'https://seller.flipkart.com/orchestrator/graphql',
    postData: JSON.stringify({ variables: { input: { fsn: 'FSN1', serviceProfile: 'NON_FBF', partnerContext: 'flipkart', date: '2026-12-04', darwinTier: 'gold' } } }),
    status: 200,
    body: { data: { settlement } }
  });
}

test('unknown top-level settlement fees are recorded as evidence and reach the observation card', () => {
  const capture = createRateCardCapture();
  const longValue = { note: 'x'.repeat(5000) };
  observeSettlement(capture, { ...rateFixture().fees, __typename: 'Settlement', shippingSurcharge: { amount: '₹5' }, notOffered: null, bigFee: longValue });
  const snapshot = capture.snapshot({ fsn: 'FSN1', marketplace: 'flipkart', fulfilment: 'NON_FBF', date: '2026-12-04' });
  assert.deepEqual(snapshot.missing, [], 'unknown families never fail the run');
  assert.deepEqual(snapshot.unknownFees.map(fee => fee.key), ['shippingSurcharge', 'bigFee']);
  assert.equal(snapshot.unknownFees[0].sample, JSON.stringify({ amount: '₹5' }));
  assert.equal(snapshot.unknownFees[1].sample, JSON.stringify(longValue).slice(0, 2000));

  const options = { vertical: 'kurta', portalVertical: 'kurta', marketplace: 'flipkart', fulfilment: 'NON_FBF', effectiveDate: '2026-12-04', brand: 'General', fsn: 'FSN1' };
  const card = parsePortalRateSnapshot(snapshot, options);
  assert.deepEqual(card.portalEvidence.unknownFees, snapshot.unknownFees);
  assert.deepEqual(parsePortalRateSnapshot(rateFixture(), options).portalEvidence.unknownFees, [], 'defaults to an empty list');

  const [normalized] = normalizeScrapedCards([card]);
  assert.deepEqual(normalized.portalEvidence[0].unknownFees, snapshot.unknownFees, 'staged cards keep the evidence');
});

test('unknown agreementParameters stay fail-closed', () => {
  const snapshot = rateFixture();
  snapshot.fees.platformFee.slabs.asp[0].agreementParameters.surgeRate = '1%';
  assert.throws(() => parsePortalRateSnapshot(snapshot, { vertical: 'kurta', marketplace: 'flipkart', fulfilment: 'NON_FBF' }), /Unsupported Seller Hub agreement parameter/);
});

async function withFixtureBackend(run, { failResults = false, failStatus = 500 } = {}) {
  const requests = [];
  let nextId = 1;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/health') return res.end(JSON.stringify({ dataSource: 'sql' }));
      requests.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null });
      if (req.url === '/api/worker-jobs') return res.end(JSON.stringify({ success: true, job: { id: nextId++ } }));
      if (req.url.endsWith('/results')) {
        if (failResults) { res.statusCode = failStatus; return res.end(JSON.stringify({ error: 'results rejected' })); }
        return res.end(JSON.stringify({ success: true }));
      }
      if (req.url.endsWith('/fail')) return res.end(JSON.stringify({ success: true }));
      if (req.url.endsWith('/discard-results')) return res.end(JSON.stringify({ success: true, discarded: true }));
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

const cards = [{ marketplace: 'flipkart', category: 'kurta' }, { marketplace: 'shopsy', category: 'shopsy_kurta' }, { marketplace: 'flipkart', category: 'saree' }];

test('a successful scheduled run creates one RATE_CARD_SYNC job per marketplace and submits its cards', async () => {
  await withFixtureBackend(async (client, requests) => {
    const summary = await client.reportScheduledExtractionViaApi(session, { marketplaceCards: cards, localDate: '2026-12-04', attempt: 2, sellerAccount: 'default', runStartedAt: 'R1' });
    assert.deepEqual(summary.map(entry => [entry.marketplace, entry.status]), [['flipkart', 'submitted'], ['shopsy', 'submitted']]);
    const created = requests.filter(request => request.url === '/api/worker-jobs');
    assert.deepEqual(created.map(request => request.body), [
      { marketplace: 'flipkart', seller_account: 'default', job_type: 'RATE_CARD_SYNC', idempotency_key: 'schedule:flipkart:default:2026-12-04:2:R1', parameters: { source: 'desktop_schedule' } },
      { marketplace: 'shopsy', seller_account: 'default', job_type: 'RATE_CARD_SYNC', idempotency_key: 'schedule:shopsy:default:2026-12-04:2:R1', parameters: { source: 'desktop_schedule' } }
    ]);
    const results = requests.filter(request => request.url.endsWith('/results'));
    assert.deepEqual(results.map(request => [request.url, request.body.results.map(card => card.category)]),
      [['/api/worker-jobs/1/results', ['kurta', 'saree']], ['/api/worker-jobs/2/results', ['shopsy_kurta']]]);
    assert.equal(requests.some(request => request.url.endsWith('/fail')), false);
  });
});

test('a failed scheduled run reports SCHEDULED_RUN_FAILED for every scheduled marketplace', async () => {
  await withFixtureBackend(async (client, requests) => {
    const summary = await client.reportScheduledExtractionViaApi(session, { error: 'Seller Hub sign-in required', localDate: '2026-12-04', attempt: 1, marketplaces: ['flipkart', 'shopsy'] });
    assert.deepEqual(summary.map(entry => entry.status), ['failure_reported', 'failure_reported']);
    const fails = requests.filter(request => request.url.endsWith('/fail'));
    assert.deepEqual(fails.map(request => request.url), ['/api/worker-jobs/1/fail', '/api/worker-jobs/2/fail']);
    for (const request of fails) {
      assert.equal(request.body.error_message, 'Seller Hub sign-in required');
      assert.equal(request.body.error_code, 'SCHEDULED_RUN_FAILED');
    }
    assert.equal(requests.some(request => request.url.endsWith('/results')), false);
  });
});

test('a marketplace without cards, or whose results are rejected, is reported as failed', async () => {
  await withFixtureBackend(async (client, requests) => {
    const summary = await client.reportScheduledExtractionViaApi(session, { marketplaceCards: [cards[0]], localDate: '2026-12-04', attempt: 1, marketplaces: ['flipkart', 'shopsy'] });
    assert.deepEqual(summary.map(entry => entry.status), ['failure_reported', 'failure_reported']);
    const fails = requests.filter(request => request.url.endsWith('/fail'));
    assert.match(fails[0].body.error_message, /could not be submitted: results rejected/);
    assert.match(fails[1].body.error_message, /No rate cards were extracted for shopsy/);
  }, { failResults: true });
});

test('each run uses its own job key, so an unsaved schedule state never repeats one', async () => {
  await withFixtureBackend(async (client, requests) => {
    await client.reportScheduledExtractionViaApi(session, { marketplaceCards: [cards[0]], localDate: '2026-12-04', attempt: 1 });
    await new Promise(resolve => setTimeout(resolve, 5));
    await client.reportScheduledExtractionViaApi(session, { marketplaceCards: [cards[0]], localDate: '2026-12-04', attempt: 1 });
    const keys = requests.filter(request => request.url === '/api/worker-jobs').map(request => request.body.idempotency_key);
    assert.equal(keys.length, 2);
    assert.notEqual(keys[0], keys[1]);
  });
});

test('results the server rejected (400) are not failed again: the server already recorded and alerted the run', async () => {
  await withFixtureBackend(async (client, requests) => {
    const summary = await client.reportScheduledExtractionViaApi(session, { marketplaceCards: [cards[0]], localDate: '2026-12-04', attempt: 1, marketplaces: ['flipkart'] });
    assert.deepEqual(summary.map(entry => [entry.status, entry.error]), [['rejected_by_server', 'results rejected']]);
    assert.equal(requests.some(request => request.url.endsWith('/fail')), false);
  }, { failResults: true, failStatus: 400 });
});

test('a job that cannot be completed (account switched after it was created) is cancelled, never left queued', async () => {
  await withFixtureBackend(async (client, requests) => {
    let checks = 0;
    // current until the job is created, then the account changes before the results are submitted
    const isCurrent = () => ++checks <= 2;
    const summary = await client.reportScheduledExtractionViaApi(session, { marketplaceCards: [cards[0]], localDate: '2026-12-04', attempt: 1, marketplaces: ['flipkart'] }, isCurrent);
    assert.equal(summary[0].status, 'error');
    assert.equal(summary[0].discarded, true);
    assert.deepEqual(requests.map(request => request.url), ['/api/worker-jobs', '/api/worker-jobs/1/discard-results']);
  });
});

test('no request is made when the signed-in account changed', async () => {
  await withFixtureBackend(async (client, requests) => {
    const summary = await client.reportScheduledExtractionViaApi(session, { marketplaceCards: cards, localDate: '2026-12-04', attempt: 1 }, () => false);
    assert.deepEqual(summary.map(entry => entry.status), ['skipped', 'skipped']);
    assert.deepEqual(requests, []);
  });
});

test('main.js keeps the app running in the background and validates schedule settings (static)', () => {
  const main = readSource('main.js');
  assert.match(main, /app\.requestSingleInstanceLock\(\)/);
  assert.match(main, /app\.on\('second-instance'/);
  assert.match(main, /new Tray\(/);
  assert.match(main, /powerMonitor\.on\('resume'/);
  assert.match(main, /powerMonitor\.on\('unlock-screen'/);
  assert.match(main, /app\.setLoginItemSettings\(\{ openAtLogin, args: \['--hidden'\] \}\)/);
  assert.match(main, /reconcentral-ratecard-worker\.desktop/);
  assert.match(main, /const invalid = configPatchError\(config\);\s*if \(invalid\) return \{ success: false, error: invalid \};/);
  assert.match(main, /registerHandler\('get-schedule-status'/);
  assert.match(main, /reportRuns: reportScheduledExtractionViaApi/);
  // The due check runs before any session/network call in the scheduler.
  const scheduler = main.slice(main.indexOf('async function checkDailySchedule()'));
  assert.ok(scheduler.indexOf('isScheduleDue(') < scheduler.indexOf('authorizeSession('), 'isScheduleDue is evaluated before authorizeSession');
  assert.doesNotMatch(main, /Daily scrape completed/);
  assert.match(readSource('preload.cjs'), /getScheduleStatus: \(\) => ipcRenderer\.invoke\('get-schedule-status'\)/);
});

test('the scheduler defers to a starting remote job and only records a day as done once the server has the run (static)', () => {
  const main = readSource('main.js');
  const body = main.slice(main.indexOf('async function checkDailySchedule'), main.indexOf('// ── Live Browser Monitor'));
  assert.match(body, /withBrowserTask\.busy \|\| isWorkerExecutingJob \|\| stagedExtraction\.publicationInProgress\) return;/);
  assert.ok(body.indexOf('agent.queueRateCardRun(') < body.indexOf('await agent.flush()'), 'the run is on disk before it is sent');
  assert.ok(body.indexOf('await agent.flush()') < body.indexOf('recordScheduleAttempt('), 'the server report happens before the attempt is recorded');
  assert.match(body, /if \(runError \|\| !queued\) \{/);
  assert.match(body, /success: !runError/);
  // Signed out of the portal, or already waiting to be sent: no new scrape.
  assert.match(body, /agent\.needsSignIn\('flipkart_shopsy'\)\) return;/);
  assert.match(body, /agent\.queuedCardDates\(\)\.includes\(localDateKey\(startedAt\)\)\) return;/);
  assert.match(body, /\['operator', 'admin'\]\.includes\(reportSession\.user\?\.role\)/);
  // A channel without an extractor (Myntra, Meesho) never leaks into the schedule's scrape or its reports.
  assert.match(main, /const SCHEDULABLE_CHANNELS = \['flipkart', 'shopsy', 'flipkart_shopsy', 'both'\];/);
  assert.match(body, /executeScrapeProcess\(scheduleConfig, send\)/);
  assert.match(body, /marketplaces: scheduledMarketplaces\(scheduleConfig\.marketplace\)/);
  assert.ok(!/executeScrapeProcess\(config, send\)/.test(body));
});

test('turning off background running really ends the app when the window closes, macOS included (static)', () => {
  const main = readSource('main.js');
  const close = main.slice(main.indexOf("mainWindow.on('close'"), main.indexOf("mainWindow.on('closed'"));
  assert.match(close, /runInBackground === false[\s\S]*process\.platform === 'darwin'[\s\S]*app\.quit\(\)/);
  assert.match(close, /event\.preventDefault\(\);\s*mainWindow\.hide\(\);/);
});

test('settings page has the three labelled schedule checkboxes and a status line (static)', () => {
  const html = readSource('ui/index.html');
  for (const id of ['cfg-schedule-enabled', 'cfg-start-at-login', 'cfg-run-in-background']) {
    assert.match(html, new RegExp(`<label for="${id}"[\\s\\S]*?<input type="checkbox" id="${id}"`), id);
  }
  assert.match(html, /id="schedule-status"/);
  assert.doesNotMatch(html, /cfg-alert-email/);
  const renderer = readSource('ui/renderer.js');
  assert.doesNotMatch(renderer, /parseInt\(document\.getElementById\('cfg-hour'\)\.value\) \|\| 6/);
  assert.doesNotMatch(renderer, /cfg-alert-email/);
});
