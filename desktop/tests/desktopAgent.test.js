import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createAgentRunner, GAP_CHECK_MS } from '../agentRunner.js';
import { dueDeliveries, enqueueDelivery, listDeliveries, outboxSummary } from '../outbox.js';
import { planRecovery } from '../agentState.js';
import { applyRefusals, loadBackfillState, nextBackfillItem, markBackfillRunning, recoverInterruptedBackfill, saveBackfillState } from '../historicalBackfill.js';
import * as client from '../workerClient.js';

// The real runner and HTTP client against a fake ReconCentral that can be unreachable, mid-deploy or failing.
const operator = { idToken: 'fixture', user: { role: 'operator' } };
const config = { scheduleEnabled: true, scheduledHour: 12, scheduledMinute: 0 };
const cards = [{ marketplace: 'flipkart', category: 'kurta' }];
const rateRun = { marketplaceCards: cards, localDate: '2026-12-25', attempt: 1, marketplaces: ['flipkart'], runStartedAt: 'R1', source: 'desktop_schedule' };

async function withReconCentral(run) {
  const server = { down: false, proxy404: 0, resultsRejected: false, resultsFailures: 0, documentFailures: 0, gaps: {}, jobs: new Map(), results: [], runs: [], documents: [], requests: [] };
  const listener = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (server.down) return req.socket.destroy();
      const json = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
      if (req.url === '/api/health') return json(200, { dataSource: 'sql' });
      server.requests.push(`${req.method} ${req.url}`);
      // Traefik's plain-text 404 while a deploy replaces the container.
      if (server.proxy404 > 0) { server.proxy404 -= 1; res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('404 page not found'); }
      const payload = body ? JSON.parse(body) : null;
      if (req.url === '/api/worker-jobs') {
        const existing = server.jobs.get(payload.idempotency_key);
        if (existing) return json(200, { success: true, job: existing, existing: true });
        const job = { id: server.jobs.size + 1, status: 'queued' };
        server.jobs.set(payload.idempotency_key, job);
        return json(201, { success: true, job });
      }
      if (req.url.endsWith('/results')) {
        if (server.resultsRejected) return json(400, { error: 'card refused' });
        if (server.resultsFailures > 0) { server.resultsFailures -= 1; return json(500, { error: 'database busy' }); }
        const id = Number(req.url.split('/')[3]);
        [...server.jobs.values()].find(job => job.id === id).status = 'completed';
        server.results.push({ id, results: payload.results });
        return json(200, { success: true });
      }
      if (req.url === '/api/agent/documents') {
        if (server.documentFailures > 0) { server.documentFailures -= 1; return json(400, { error: 'document rejected' }); }
        server.documents.push(payload);
        return json(200, { success: true });
      }
      if (req.url === '/api/agent/runs') { server.runs.push(payload); return json(200, { success: true }); }
      if (req.url.startsWith('/api/agent/gaps')) return json(200, { success: true, missing: server.gaps });
      return json(404, { error: 'Not found' });
    });
  });
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const previous = { node: process.env.NODE_ENV, api: process.env.API_SERVER_URL };
  const originalFetch = globalThis.fetch;
  process.env.NODE_ENV = 'test';
  process.env.API_SERVER_URL = `http://127.0.0.1:${listener.address().port}`;
  globalThis.fetch = (url, options) => String(url).startsWith(process.env.API_SERVER_URL) ? originalFetch(url, options) : Promise.reject(new Error('External network disabled in fixture test'));
  client.clearCachedActiveServer();

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-'));
  const clock = { at: new Date(2026, 11, 25, 13, 0, 0) };
  const changes = [], delivered = [];
  let session = operator;
  // A new runner on the same folder is what a restart of the app (or of Windows) looks like.
  const start = (overrides = {}) => createAgentRunner({
    dir, now: () => clock.at, authorize: async () => session, workerId: () => 'worker-test',
    onSignInChange: change => changes.push(change), onDelivered: entry => delivered.push(entry),
    api: {
      reportRuns: client.reportScheduledExtractionViaApi, reportRun: client.reportAgentRunViaApi,
      uploadDocument: client.uploadAgentDocumentViaApi, fetchGaps: client.fetchAgentGapsViaApi
    },
    ...overrides
  });
  const advance = ms => { clock.at = new Date(clock.at.getTime() + ms); };
  try {
    await run({ server, dir, start, clock, advance, changes, delivered, signInAs: value => { session = value; } });
  } finally {
    client.clearCachedActiveServer();
    globalThis.fetch = originalFetch;
    if (previous.node === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous.node;
    if (previous.api === undefined) delete process.env.API_SERVER_URL; else process.env.API_SERVER_URL = previous.api;
    listener.closeAllConnections();
    await new Promise(resolve => listener.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a run made while the server is unreachable survives a restart and is delivered exactly once', async () => {
  await withReconCentral(async ({ server, dir, start, advance, delivered }) => {
    server.down = true;
    const before = start();
    const delivery = before.queueRateCardRun(rateRun);
    await before.flush();
    assert.equal(before.isQueued(delivery.id), true);
    assert.deepEqual(before.queuedCardDates(), ['2026-12-25']);
    assert.equal(listDeliveries(dir)[0].attempts, 1);

    server.down = false;
    const after = start();
    await after.flush(); // still inside the back-off window
    assert.equal(server.results.length, 0);
    advance(2 * 60 * 1000);
    await after.flush();
    await after.flush();
    assert.equal(server.jobs.size, 1);
    assert.equal(server.results.length, 1);
    assert.equal(after.isQueued(delivery.id), false);
    assert.equal(delivered.length, 1);
  });
});

test('a deploy answering a plain-text 404 is retried inside the same attempt', async () => {
  await withReconCentral(async ({ server, start }) => {
    server.proxy404 = 1;
    const agent = start();
    agent.queueRateCardRun(rateRun);
    await agent.flush();
    assert.equal(server.results.length, 1);
    assert.equal(agent.summary().outbox.pending, 0);
  });
});

test('results the server could not save are sent again under the same job, never as a failed run', async () => {
  await withReconCentral(async ({ server, start, advance }) => {
    server.resultsFailures = 100;
    const agent = start();
    agent.queueRateCardRun(rateRun);
    await agent.flush();
    assert.equal(agent.summary().outbox.pending, 1);
    assert.match(agent.summary().outbox.lastError, /database busy/);
    assert.equal(server.requests.some(request => request.includes('/fail')), false);

    server.resultsFailures = 0;
    advance(31 * 60 * 1000);
    await agent.flush();
    assert.equal(server.jobs.size, 1);
    assert.equal(server.results.length, 1);
    assert.equal(agent.summary().outbox.pending, 0);
  });
});

test('a duplicate of an already completed run sends no results again', async () => {
  await withReconCentral(async ({ server, start }) => {
    const agent = start();
    agent.queueRateCardRun(rateRun);
    await agent.flush();
    agent.queueRateCardRun(rateRun);
    await agent.flush();
    assert.equal(server.results.length, 1);
    assert.equal(agent.summary().outbox.pending, 0);
  });
});

test('a result queued during a pass goes out with the caller\'s own flush, and a failing callback never requeues it', async () => {
  await withReconCentral(async ({ server, start }) => {
    let entered, release;
    const underway = new Promise(resolve => { entered = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    // The pass asks for the sign-in after it has read what is due, so holding it here holds a pass in progress.
    const agent = start({
      authorize: async () => { entered(); await held; return operator; },
      onDelivered: () => { throw new Error('config not writable'); }
    });
    agent.queueRateCardRun(rateRun);
    void agent.flush();
    await underway;
    agent.queueRateCardRun({ ...rateRun, localDate: '2026-12-24', runStartedAt: 'R2' });
    const own = agent.flush();
    release();
    await own;
    assert.equal(server.results.length, 2);
    assert.equal(agent.summary().outbox.pending, 0);
  });
});

test('a queued file that cannot be read is kept and reported, never silently dropped', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-'));
  enqueueDelivery(dir, { kind: 'agent_run', payload: {} });
  const broken = path.join(dir, 'outbox', '0-broken.json');
  fs.writeFileSync(broken, '{"kind":');
  fs.writeFileSync(path.join(dir, 'outbox', '1-null.json'), 'null');
  assert.equal(dueDeliveries(dir).length, 1);
  const summary = outboxSummary(dir);
  assert.equal(summary.pending, 3);
  assert.match(summary.lastError, /^2 queued result file\(s\) cannot be read/);
  assert.ok(fs.existsSync(broken));
});

test('a card the server refuses leaves the queue and is reported to whoever queued it', async () => {
  await withReconCentral(async ({ server, start }) => {
    server.resultsRejected = true;
    const agent = start();
    const delivery = agent.queueRateCardRun(rateRun);
    await agent.flush();
    assert.equal(agent.isQueued(delivery.id), false);
    assert.match(agent.rejectionOf(delivery.id), /^flipkart: card refused/);
    assert.match(start().rejectionOf(delivery.id), /^flipkart: card refused/, 'still known after a restart');
  });
});

test('a job cancelled on ReconCentral is not sent again and never passes for delivered results', async () => {
  await withReconCentral(async ({ server, start }) => {
    server.jobs.set('schedule:flipkart:default:2026-12-25:1:R1', { id: 1, status: 'cancelled' });
    const agent = start();
    const delivery = agent.queueRateCardRun(rateRun);
    await agent.flush();
    assert.equal(server.results.length, 0);
    assert.match(agent.rejectionOf(delivery.id), /^flipkart: The job was cancelled/);
  });
});

test('two runs of one account in the same minute are two records', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-'));
  const agent = createAgentRunner({ dir, api: {}, authorize: async () => null });
  const run = { account: 'myntra_vb', reportType: 'myntra_logistics', status: 'failed', at: new Date(2026, 11, 25, 13, 0, 0) };
  const keys = [agent.queueAgentRun(run), agent.queueAgentRun(run)].map(entry => entry.payload.run.run_key);
  assert.notEqual(keys[0], keys[1]);
  assert.match(keys[0], /^[0-9a-f]{64}$/);
});

test('a backfill date whose queued card is refused later is tried again', () => {
  const state = {
    items: [{ date: '2026-12-01', status: 'done', attempts: 0, deliveryId: 'd1' }, { date: '2026-12-02', status: 'done', attempts: 0, deliveryId: 'd2' }],
    samples: { '2026-12-01': 'a', '2026-12-02': 'b' }
  };
  assert.equal(applyRefusals(state, id => (id === 'd1' ? 'flipkart: card refused' : null), Date.now()), true);
  assert.deepEqual(state.items.map(item => [item.status, item.error ?? null]), [['pending', 'flipkart: card refused'], ['done', null]]);
  assert.deepEqual(state.samples, { '2026-12-02': 'b' });
  assert.equal(applyRefusals(state, () => null, Date.now()), false);
});

test('dates past the backfill limit keep all their recovery tries', () => {
  const plan = planRecovery({ recoveries: {} }, { missing: ['2026-12-02', '2026-12-01'], limit: 1 });
  assert.deepEqual(plan.dates, ['2026-12-01']);
  assert.deepEqual(plan.state.recoveries, { '2026-12-01': 1 });
});

test('nothing is sent without an operator or admin sign-in, and nothing is dropped', async () => {
  await withReconCentral(async ({ server, start, signInAs }) => {
    const agent = start();
    agent.queueRateCardRun(rateRun);
    for (const session of [null, { idToken: 'x', user: { role: 'analyst' } }]) {
      signInAs(session);
      await agent.flush();
    }
    assert.deepEqual(server.requests, []);
    assert.equal(agent.summary().outbox.pending, 1);
  });
});

test('a signed-out portal pauses only its account, notifies once, survives a restart and clears on sign-in', async () => {
  await withReconCentral(async ({ server, start, changes }) => {
    const agent = start();
    assert.equal(agent.setSignedIn('flipkart_shopsy', false, 'Seller Hub sign-in required'), true);
    assert.equal(agent.setSignedIn('flipkart_shopsy', false, 'Seller Hub sign-in required'), false);
    assert.equal(changes.length, 1);
    await agent.flush();
    assert.deepEqual(server.runs.map(run => [run.marketplace, run.status, run.error_code, run.worker_id]),
      [['flipkart', 'signin_required', 'SIGNIN_REQUIRED', 'worker-test']]);

    const restarted = start();
    assert.equal(restarted.needsSignIn('flipkart_shopsy'), true);
    assert.equal(restarted.needsSignIn('myntra_vb'), false);
    assert.equal(restarted.needsSignIn('myntra_ej'), false);
    assert.deepEqual(restarted.summary().accounts.map(item => [item.account, item.state]), [['flipkart_shopsy', 'needs_login']]);
    assert.equal(restarted.setSignedIn('flipkart_shopsy', true), true);
    assert.deepEqual(restarted.signInRequired(), []);
  });
});

test('VB and EJ keep separate schedules: one signed out or already run never holds the other', async () => {
  await withReconCentral(async ({ start, clock }) => {
    const agent = start();
    const signedIn = () => true;
    assert.equal(agent.dueMyntraAccount(config, signedIn), 'myntra_vb');
    agent.setSignedIn('myntra_vb', false, 'expired');
    assert.equal(agent.dueMyntraAccount(config, signedIn), 'myntra_ej');
    agent.recordMyntraAttempt(config, 'myntra_ej', clock.at, { success: true });
    assert.equal(agent.dueMyntraAccount(config, signedIn), null);
    agent.setSignedIn('myntra_vb', true);
    assert.equal(agent.dueMyntraAccount(config, signedIn), 'myntra_vb');
    assert.equal(agent.dueMyntraAccount(config, () => false), null, 'an account never signed in on this PC is not scheduled');
  });
});

test('a Myntra run is recorded only after its documents are stored, under its own account', async () => {
  await withReconCentral(async ({ server, start, advance }) => {
    server.documentFailures = 1;
    const agent = start();
    for (const account of ['myntra_vb', 'myntra_ej']) {
      agent.queueAgentRun({ account, reportType: 'myntra_logistics', status: 'success',
        documents: [{ marketplace: account, seller_account: account, checksum: 'abc' }] });
    }
    await agent.flush();
    assert.deepEqual(server.runs.map(run => run.seller_account), ['myntra_ej'], 'VB documents failed, so no VB run');
    advance(2 * 60 * 1000);
    await agent.flush();
    assert.deepEqual(server.runs.map(run => [run.marketplace, run.seller_account]), [['myntra_ej', 'myntra_ej'], ['myntra_vb', 'myntra_vb']]);
    assert.deepEqual(server.documents.map(document => document.seller_account), ['myntra_ej', 'myntra_vb']);
  });
});

test('missed dates are queued oldest first, once, and resume after an interrupted scrape', async () => {
  await withReconCentral(async ({ server, dir, start, advance }) => {
    server.gaps = { flipkart: ['2026-12-21', '2026-12-20'], shopsy: ['2026-12-21', '2026-12-22', '2026-12-25'] };
    const agent = start();
    assert.deepEqual(await agent.recoverMissingDates(), ['2026-12-20', '2026-12-21', '2026-12-22'], 'today is not a missed date');
    assert.deepEqual(await agent.recoverMissingDates(), [], 'checked again only every six hours');
    advance(GAP_CHECK_MS + 1000);
    assert.deepEqual(await start().recoverMissingDates(), [], 'dates already waiting are not queued twice');

    // Power loss in the middle of the first date: after the restart it is taken up again.
    const state = loadBackfillState(dir);
    markBackfillRunning(state, '2026-12-20', Date.now());
    saveBackfillState(dir, state);
    const resumed = recoverInterruptedBackfill(loadBackfillState(dir));
    assert.equal(nextBackfillItem(resumed, Date.now() + 60 * 60 * 1000).date, '2026-12-20');
  });
});

test('no dates are asked for while Seller Hub is signed out, and signing in checks at once', async () => {
  await withReconCentral(async ({ server, start }) => {
    server.gaps = { flipkart: ['2026-12-23'] };
    const agent = start();
    agent.setSignedIn('flipkart_shopsy', false, 'expired');
    assert.deepEqual(await agent.recoverMissingDates(), []);
    assert.equal(server.requests.some(request => request.includes('/gaps')), false);
    agent.setSignedIn('flipkart_shopsy', true);
    assert.deepEqual(await agent.recoverMissingDates(), ['2026-12-23']);
  });
});
