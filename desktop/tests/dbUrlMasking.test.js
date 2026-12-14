import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// Pins for the Settings database-URL mask (PR #148 follow-up to CodeAnt findings):
// the Show handler must be registered once at startup, and every settings
// (re)load must re-mask the field — Save or a user switch must never leave a
// revealed credential visible or stack duplicate handlers.
const renderer = fs.readFileSync(new URL('../ui/renderer.js', import.meta.url), 'utf8');
const indexHtml = fs.readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');

function functionBody(source, startMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing ${startMarker}`);
  const candidates = [
    source.indexOf('\nfunction ', start + startMarker.length),
    source.indexOf('\nasync function ', start + startMarker.length),
  ].filter(i => i !== -1);
  return source.slice(start, candidates.length ? Math.min(...candidates) : undefined);
}

test('database URL starts masked in the markup', () => {
  assert.match(indexHtml, /<input type="password"[^>]*id="cfg-db-url"/);
  assert.match(indexHtml, /<label for="cfg-db-url">DATABASE_URL/, 'visible label associated with the password field');
  assert.match(indexHtml, /<input type="checkbox" id="cfg-db-url-show">/);
});

test('show/hide handler is registered once, inside setupEventListeners', () => {
  const registrations = renderer.match(/cfg-db-url-show'\)\?\.addEventListener\('change'/g) || [];
  assert.equal(registrations.length, 1, 'exactly one cfg-db-url-show change registration');
  const body = functionBody(renderer, 'function setupEventListeners()');
  assert.ok(body.includes("cfg-db-url-show')?.addEventListener('change'"), 'handler lives in the once-at-startup setup');
});

test('loadInitialState re-masks the field and never registers the handler', () => {
  const body = functionBody(renderer, 'async function loadInitialState()');
  assert.ok(!body.includes("cfg-db-url-show')?.addEventListener"), 'loadInitialState must not addEventListener (reloads would stack handlers)');
  assert.ok(body.includes("dbUrlInput.type = 'password'"), 'reload must re-mask the input');
  assert.ok(body.includes('dbUrlShow.checked = false'), 'reload must clear the Show toggle');
});
