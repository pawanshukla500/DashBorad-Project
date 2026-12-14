import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readSellerHubSessionReport, sanitizeCookies, writeSellerHubSessionReport } from '../sellerHubSessionReport.js';

const SECRET = 'SECRET-COOKIE-VALUE';

test('cookie values never reach the report', () => {
  const [cookie] = sanitizeCookies([{ name: 'connect.sid', domain: 'seller.flipkart.com', value: SECRET, expires: 1786000000 }]);
  assert.deepEqual(Object.keys(cookie).sort(), ['domain', 'expires', 'name', 'session']);
  assert.equal(JSON.stringify(cookie).includes(SECRET), false);
});

test('session cookies have no expiry; persistent cookies expire at their timestamp', () => {
  const [session, persistent] = sanitizeCookies([{ name: 'a', expires: -1 }, { name: 'b', expires: 1786000000 }]);
  assert.equal(session.session, true);
  assert.equal(session.expires, null);
  assert.equal(persistent.session, false);
  assert.equal(persistent.expires, new Date(1786000000 * 1000).toISOString());
});

test('the report lists at most 60 cookies', () => {
  const many = Array.from({ length: 100 }, (_, index) => ({ name: `c${index}`, expires: -1 }));
  assert.equal(sanitizeCookies(many).length, 60);
});

test('write then read keeps the state and counts, and the file holds no value', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seller-hub-report-'));
  const written = writeSellerHubSessionReport(dir, {
    profileState: 'authenticated',
    cookies: [{ name: 'T', domain: '.flipkart.com', value: SECRET, expires: 1786000000 }],
    now: new Date('2026-12-10T08:00:00Z')
  });
  const read = readSellerHubSessionReport(dir);
  assert.equal(read.profileState, 'authenticated');
  assert.equal(read.cookieCount, 1);
  assert.equal(read.checkedAt, '2026-12-10T08:00:00.000Z');
  assert.deepEqual(read, written);
  assert.equal(fs.readFileSync(path.join(dir, 'seller-hub-session.json'), 'utf8').includes(SECRET), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a missing report reads as null', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seller-hub-empty-'));
  assert.equal(readSellerHubSessionReport(dir), null);
  fs.rmSync(dir, { recursive: true, force: true });
});
