import test from 'node:test';
import assert from 'node:assert/strict';
import { isClosedSessionError, restoreCookiesOnLivePage, SIGN_IN_BROWSER_CLOSED } from '../cookieRestore.js';

const COOKIES = [{ name: 'session', value: 'x', domain: '.flipkart.com' }];
const sessionClosed = () => Object.assign(new Error('Protocol error (Network.deleteCookies): Session closed. Most likely the page has been closed.'), {});

function livePage({ fail = null, connected = true } = {}) {
  const calls = [];
  return {
    calls,
    isClosed: () => false,
    browser: () => ({ isConnected: () => connected }),
    setCookie: async (...cookies) => {
      calls.push(cookies);
      if (fail) throw fail;
    },
  };
}

test('a closed-session protocol error is recognised; an unrelated error is not', () => {
  assert.equal(isClosedSessionError(sessionClosed()), true);
  assert.equal(isClosedSessionError(new Error('Target closed.')), true);
  assert.equal(isClosedSessionError(new Error('Invalid cookie domain')), false);
});

test('cookies are applied to an open page', async () => {
  const page = livePage();
  assert.deepEqual(await restoreCookiesOnLivePage(page, COOKIES), { restored: 1 });
  assert.deepEqual(page.calls, [COOKIES]);
});

test('before navigation, a page that closed is skipped: the profile already holds the session', async () => {
  const skipped = [];
  const page = livePage({ fail: sessionClosed() });
  const result = await restoreCookiesOnLivePage(page, COOKIES, { onSkip: entry => skipped.push(entry) });
  assert.equal(result.restored, 0);
  assert.equal(skipped.length, 1);
});

test('after a sign-in, a closed page is a transient error with a clear message, never a raw protocol error', async () => {
  await assert.rejects(
    restoreCookiesOnLivePage(livePage({ fail: sessionClosed() }), COOKIES, { afterSignIn: true }),
    error => {
      assert.equal(error.code, SIGN_IN_BROWSER_CLOSED);
      assert.equal(error.transient, true);
      assert.match(error.message, /closed during sign-in/);
      return true;
    }
  );
});

test('after a sign-in, a browser that disconnected is caught before any protocol call', async () => {
  const page = livePage({ connected: false });
  await assert.rejects(restoreCookiesOnLivePage(page, COOKIES, { afterSignIn: true }), { code: SIGN_IN_BROWSER_CLOSED });
  assert.equal(page.calls.length, 0);
});

test('other failures are still raised', async () => {
  await assert.rejects(restoreCookiesOnLivePage(livePage({ fail: new Error('Invalid cookie') }), COOKIES, { afterSignIn: true }), /Invalid cookie/);
});

test('nothing to restore is a no-op', async () => {
  assert.deepEqual(await restoreCookiesOnLivePage(livePage(), []), { restored: 0 });
});
