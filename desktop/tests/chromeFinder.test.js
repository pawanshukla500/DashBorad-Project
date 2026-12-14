import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findCachedChromeForTesting } from '../chromeFinder.js';

function cacheWith(entries) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'puppeteer-cache-'));
  for (const file of entries) {
    const full = path.join(root, 'chrome', ...file.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, '');
  }
  return root;
}

test('finds the newest cached Chrome for Testing on Linux (numeric, not alphabetical, version order)', () => {
  const root = cacheWith([
    'linux-99.0.1.1/chrome-linux64/chrome',
    'linux-158.0.8127.88/chrome-linux64/chrome',
    'linux-158.0.10.1/chrome-linux64/chrome',
  ]);
  try {
    assert.equal(findCachedChromeForTesting({ platform: 'linux', cacheDir: root }),
      path.join(root, 'chrome', 'linux-158.0.8127.88', 'chrome-linux64', 'chrome'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('skips a version folder without the binary and knows the Windows and macOS layouts', () => {
  const root = cacheWith([
    'win64-160.0.1.1/README',
    'win64-158.0.1.1/chrome-win64/chrome.exe',
    'mac_arm-158.0.1.1/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  ]);
  try {
    assert.equal(findCachedChromeForTesting({ platform: 'win32', cacheDir: root }),
      path.join(root, 'chrome', 'win64-158.0.1.1', 'chrome-win64', 'chrome.exe'));
    assert.match(findCachedChromeForTesting({ platform: 'darwin', arch: 'arm64', cacheDir: root }), /chrome-mac-arm64/);
    // An Intel Mac cannot run the cached arm64 build, so it is not offered.
    assert.equal(findCachedChromeForTesting({ platform: 'darwin', arch: 'x64', cacheDir: root }), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an Apple Silicon Mac falls back to an x64 build, and an Intel Mac uses its own build', () => {
  const root = cacheWith(['mac-158.0.1.1/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing']);
  try {
    assert.match(findCachedChromeForTesting({ platform: 'darwin', arch: 'arm64', cacheDir: root }), /chrome-mac-x64/);
    assert.match(findCachedChromeForTesting({ platform: 'darwin', arch: 'x64', cacheDir: root }), /chrome-mac-x64/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('without an explicit cache it looks in the puppeteer cache under the real home folder', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'home-'));
  const binary = path.join(home, '.cache', 'puppeteer', 'chrome', 'linux-158.0.1.1', 'chrome-linux64', 'chrome');
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, '');
  const savedCache = process.env.PUPPETEER_CACHE_DIR;
  delete process.env.PUPPETEER_CACHE_DIR;
  try {
    assert.equal(findCachedChromeForTesting({ platform: 'linux', homeDir: home }), binary);
  } finally {
    if (savedCache !== undefined) process.env.PUPPETEER_CACHE_DIR = savedCache;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('returns null when there is no cache or no usable binary', () => {
  assert.equal(findCachedChromeForTesting({ platform: 'linux', cacheDir: path.join(os.tmpdir(), 'no-such-puppeteer-cache-dir') }), null);
  const root = cacheWith(['linux-158.0.1.1/README']);
  try {
    assert.equal(findCachedChromeForTesting({ platform: 'linux', cacheDir: root }), null);
    assert.equal(findCachedChromeForTesting({ platform: 'aix', cacheDir: root }), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
