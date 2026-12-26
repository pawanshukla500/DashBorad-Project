import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// A historical scrape runs for about 25 minutes, longer than a sign-in token lasts, so its result is queued on
// disk and sent with a sign-in verified at send time (desktopAgent.test.js exercises the sending).
const here = path.dirname(fileURLToPath(import.meta.url));
// Windows checkouts may use CRLF line endings.
const main = fs.readFileSync(path.join(here, '..', 'main.js'), 'utf8').replace(/\r\n/g, '\n');

test('a historical scrape is queued before it is reported', () => {
  const body = main.slice(main.indexOf('async function runBackfillTick'), main.indexOf('async function reportManualExtraction'));
  const queued = body.indexOf('agent.queueRateCardRun(');
  assert.ok(queued > 0 && queued < body.indexOf('ok: true, fingerprint'), 'the run is on disk before the date is marked done');
  assert.match(body, /agent\.rejectionOf\(delivery\.id\)/, 'a card the server refused is not marked done');
  assert.match(body, /localDate: item\.date/);
  assert.match(main, /authorize: \(\) => authorizeSession\(\),/);
});

test('a scheduled run the server refused never counts the day as done', () => {
  assert.match(main, /entry\.payload\.error \|\| agent\.rejectionOf\(entry\.id\)\) return;/);
  assert.match(main, /if \(rejected\) error \|\|= /);
});
