import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.NODE_ENV = 'test';
const { workerRequest, isTransientTransportError, isRetryableStatus, retryDelayMs } = await import('../workerTransport.js');
const { submitJobResultsTo } = await import('../workerClient.js');

const noSleep = async () => {};

function startServer(handler) {
  return new Promise(resolve => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}
const stop = server => new Promise(resolve => server.close(() => resolve()));
const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

test('a connection dropped while the body is arriving is retried on a new connection', async () => {
  let hits = 0;
  const { server, url } = await startServer((req, res) => {
    hits += 1;
    if (hits === 1) {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '200' });
      res.write('{"success":');
      setTimeout(() => res.socket.destroy(), 20);
      return;
    }
    json(res, 200, { success: true, job: { status: 'queued' } });
  });
  const events = [];
  try {
    const res = await workerRequest(`${url}/api/worker-jobs/1`, { idempotent: true, timeoutMs: 2000, sleep: noSleep, observer: event => events.push(event) });
    assert.equal(res.ok, true);
    assert.equal((await res.json()).job.status, 'queued');
    assert.equal(hits, 2);
    assert.equal(events.length, 1);
    assert.equal(events[0].event, 'worker.request.retry');
  } finally {
    await stop(server);
  }
});

test('a connection reset before any answer is retried on a new connection', async () => {
  let hits = 0;
  const { server, url } = await startServer((req, res) => {
    hits += 1;
    if (hits === 1) {
      req.socket.destroy();
      return;
    }
    res.end('{"ok":true}');
  });
  try {
    const res = await workerRequest(`${url}/api/workers/heartbeat`, { idempotent: true, method: 'POST', timeoutMs: 2000, sleep: noSleep });
    assert.equal((await res.json()).ok, true);
    assert.equal(hits, 2);
  } finally {
    await stop(server);
  }
});

test('a request that is not idempotent is sent once, and its failure says so', async () => {
  let hits = 0;
  const { server, url } = await startServer((req, res) => {
    hits += 1;
    req.socket.destroy();
  });
  try {
    await assert.rejects(
      workerRequest(`${url}/api/workers/jobs/claim`, { method: 'POST', body: '{}', timeoutMs: 2000, sleep: noSleep }),
      error => {
        assert.equal(error.attempts, 1);
        assert.equal(error.transient, true);
        assert.equal(error.method, 'POST');
        return true;
      }
    );
    assert.equal(hits, 1);
  } finally {
    await stop(server);
  }
});

test('idempotent calls retry 5xx answers, return the last answer, and never retry a 4xx', async () => {
  let hits = 0;
  const statuses = [503, 200];
  const { server, url } = await startServer((req, res) => {
    const status = statuses[Math.min(hits, statuses.length - 1)];
    hits += 1;
    json(res, status, { status });
  });
  try {
    const res = await workerRequest(`${url}/a`, { idempotent: true, timeoutMs: 2000, sleep: noSleep });
    assert.equal(res.status, 200);
    assert.equal(hits, 2);
  } finally {
    await stop(server);
  }
  hits = 0;
  const second = await startServer((req, res) => {
    hits += 1;
    json(res, 404, { error: 'missing' });
  });
  try {
    const res = await workerRequest(`${second.url}/b`, { idempotent: true, timeoutMs: 2000, sleep: noSleep });
    assert.equal(res.status, 404);
    assert.equal(hits, 1);
  } finally {
    await stop(second.server);
  }
});

test('an idempotent call that keeps failing returns its final 5xx answer after the last attempt', async () => {
  let hits = 0;
  const { server, url } = await startServer((req, res) => {
    hits += 1;
    json(res, 503, { error: 'busy' });
  });
  try {
    const res = await workerRequest(`${url}/busy`, { idempotent: true, timeoutMs: 2000, sleep: noSleep, maxAttempts: 3 });
    assert.equal(res.status, 503);
    assert.equal(hits, 3);
  } finally {
    await stop(server);
  }
});

test('connection drops are transient; rejected requests and untrusted URLs are not', () => {
  assert.equal(isTransientTransportError(new Error('Connection lost while reading the response: ECONNRESET: The socket connection was closed unexpectedly.')), true);
  assert.equal(isTransientTransportError(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) })), true);
  assert.equal(isTransientTransportError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })), true);
  assert.equal(isTransientTransportError(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })), true);
  assert.equal(isTransientTransportError(new Error('Untrusted backend URL.')), false);
  assert.equal(isTransientTransportError(Object.assign(new Error('Job is not running'), { status: 409 })), false);
  assert.equal(isRetryableStatus(503), true);
  assert.equal(isRetryableStatus(404), false);
  assert.equal(retryDelayMs(3, { baseMs: 500, maxMs: 8000, random: () => 0.5 }), 2000);
  assert.equal(retryDelayMs(10, { baseMs: 500, maxMs: 8000, random: () => 0.5 }), 8000);
});

test('results whose answer was lost after the server saved them are not sent again: the completed job is the success', async () => {
  let posts = 0;
  let statusChecks = 0;
  const { server, url } = await startServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/worker-jobs/7/results') {
      posts += 1;
      req.on('data', () => {});
      req.on('end', () => req.socket.destroy());
      return;
    }
    if (req.method === 'GET' && req.url === '/api/worker-jobs/7') {
      statusChecks += 1;
      json(res, 200, { success: true, job: { id: 7, status: 'completed' } });
      return;
    }
    json(res, 404, { error: 'not found' });
  });
  try {
    const result = await submitJobResultsTo(url, { idToken: 'token' }, 7, [{ category: 'kurta' }], null, () => true, { sleep: noSleep });
    assert.equal(result.success, true);
    assert.equal(result.recovered, true);
    assert.equal(posts, 1);
    assert.equal(statusChecks, 1);
  } finally {
    await stop(server);
  }
});

test('a 503 from the results endpoint is retried while the job is still open', async () => {
  let posts = 0;
  const { server, url } = await startServer((req, res) => {
    if (req.method === 'POST') {
      posts += 1;
      req.resume();
      req.on('end', () => {
        if (posts === 1) json(res, 503, { error: 'Database temporarily unavailable', code: 'DATABASE_UNAVAILABLE', retryable: true });
        else json(res, 200, { success: true, job: { status: 'completed' } });
      });
      return;
    }
    json(res, 200, { success: true, job: { id: 8, status: 'running' } });
  });
  try {
    const result = await submitJobResultsTo(url, { idToken: 'token' }, 8, [{ category: 'kurta' }], null, () => true, { sleep: noSleep });
    assert.equal(result.job.status, 'completed');
    assert.equal(posts, 2);
  } finally {
    await stop(server);
  }
});

test('a 409 for a job the server already completed is a success, not a second submission', async () => {
  let posts = 0;
  const { server, url } = await startServer((req, res) => {
    if (req.method === 'POST') {
      posts += 1;
      req.resume();
      req.on('end', () => json(res, 409, { error: 'Job is not running', code: 'JOB_NOT_ACTIVE' }));
      return;
    }
    json(res, 200, { success: true, job: { id: 9, status: 'completed' } });
  });
  try {
    const result = await submitJobResultsTo(url, { idToken: 'token' }, 9, [{ category: 'kurta' }], null, () => true, { sleep: noSleep });
    assert.equal(result.recovered, true);
    assert.equal(posts, 1);
  } finally {
    await stop(server);
  }
});

test('a rejected submission is final: no retry and no status probe', async () => {
  let posts = 0;
  let statusChecks = 0;
  const { server, url } = await startServer((req, res) => {
    if (req.method === 'POST') {
      posts += 1;
      req.resume();
      req.on('end', () => json(res, 400, { error: 'All rate observations must share one effective date.', code: 'INVALID_EFFECTIVE_DATE' }));
      return;
    }
    statusChecks += 1;
    json(res, 200, { success: true, job: { status: 'running' } });
  });
  try {
    await assert.rejects(
      submitJobResultsTo(url, { idToken: 'token' }, 10, [{ category: 'kurta' }], null, () => true, { sleep: noSleep }),
      error => {
        assert.equal(error.status, 400);
        assert.equal(error.code, 'INVALID_EFFECTIVE_DATE');
        assert.equal(error.attempts, 1);
        return true;
      }
    );
    assert.equal(posts, 1);
    assert.equal(statusChecks, 0);
  } finally {
    await stop(server);
  }
});

test('a 500 keeps the server\'s reason in the message, cut short so the outbox can still show it', async () => {
  const { server, url } = await startServer((req, res) => {
    if (req.method === 'POST') {
      req.resume();
      req.on('end', () => json(res, 500, { error: 'Failed to process job results', code: 'RESULTS_PROCESSING_FAILED', details: `Duplicate active rc_commission rows. ${'x'.repeat(400)}` }));
      return;
    }
    json(res, 200, { success: true, job: { status: 'running' } });
  });
  try {
    await assert.rejects(
      submitJobResultsTo(url, { idToken: 'token' }, 12, [{ category: 'kurta' }], null, () => true, { sleep: noSleep, maxAttempts: 2 }),
      error => {
        assert.match(error.message, /^Failed to process job results: Duplicate active rc_commission rows\. x+ \(after 2 attempts, HTTP 500/);
        assert.ok(error.message.length < 300);
        return true;
      }
    );
  } finally {
    await stop(server);
  }
});

test('when every attempt is lost, the failure reports the attempts, the transport error and the payload size', async () => {
  let posts = 0;
  const { server, url } = await startServer((req, res) => {
    if (req.method === 'POST') {
      posts += 1;
      req.socket.destroy();
      return;
    }
    json(res, 200, { success: true, job: { status: 'running' } });
  });
  try {
    await assert.rejects(
      submitJobResultsTo(url, { idToken: 'token' }, 11, [{ category: 'kurta', blob: 'x'.repeat(4096) }], null, () => true, { sleep: noSleep, maxAttempts: 3 }),
      error => {
        assert.equal(error.attempts, 3);
        assert.match(error.message, /after 3 attempts/);
        assert.match(error.message, /payload \d+ KB/);
        return true;
      }
    );
    assert.equal(posts, 3);
  } finally {
    await stop(server);
  }
});
