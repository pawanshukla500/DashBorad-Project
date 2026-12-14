/**
 * Restores saved Seller Hub cookies onto the live browser page.
 *
 * Puppeteer's page.setCookie first sends Network.deleteCookies for each cookie it sets,
 * so a page or browser that has already closed fails with "Protocol error
 * (Network.deleteCookies): Session closed". Two cases differ:
 * - before navigation, the profile already holds the session: the restore is skipped;
 * - after a sign-in, the cookies were just saved from the verified page, so a closed
 *   page is a sign-in that did not survive. That is a transient error, and the scrape
 *   retries on a fresh browser that reuses the saved profile.
 */
export const SIGN_IN_BROWSER_CLOSED = 'SIGN_IN_BROWSER_CLOSED';

export function isClosedSessionError(error) {
  return /Session closed|Target closed|Most likely the page has been closed|Browser (?:has been )?closed|Connection closed/i
    .test(String(error?.message || error || ''));
}

const isOpenPage = page => Boolean(page) && !(typeof page.isClosed === 'function' && page.isClosed());
const isConnected = browser => (typeof browser?.isConnected === 'function' ? browser.isConnected() : true);

function browserOf(page, browser) {
  if (browser) return browser;
  try {
    return typeof page?.browser === 'function' ? page.browser() : null;
  } catch {
    return null;
  }
}

export async function restoreCookiesOnLivePage(page, cookies, { browser = null, afterSignIn = false, onSkip = () => {} } = {}) {
  if (!Array.isArray(cookies) || cookies.length === 0) return { restored: 0 };
  const owner = browserOf(page, browser);
  const closed = !isOpenPage(page) || !isConnected(owner);
  if (!closed) {
    try {
      await page.setCookie(...cookies);
      return { restored: cookies.length };
    } catch (error) {
      if (!afterSignIn && isClosedSessionError(error)) {
        onSkip({ reason: error.message });
        return { restored: 0, skipped: error.message };
      }
      if (!isClosedSessionError(error)) throw error;
    }
  }
  if (!afterSignIn) {
    onSkip({ reason: 'the page closed before the saved cookies were applied' });
    return { restored: 0, skipped: 'the page closed' };
  }
  throw Object.assign(new Error('The Seller Hub browser closed during sign-in. Its session cookies were saved, so the scrape retries on a fresh browser.'), {
    code: SIGN_IN_BROWSER_CLOSED, transient: true
  });
}
