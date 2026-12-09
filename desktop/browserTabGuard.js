// Keeps the worker's Chromium on the one page it drives. Session restore and
// page popups would otherwise leave extra tabs open for the operator to close.
// New tabs are allowed only while a manual sign-in is waiting for them.

function isOpen(page) {
  return Boolean(page) && !(typeof page.isClosed === 'function' && page.isClosed());
}

async function closeUnlessKept(page, keep) {
  if (!isOpen(page) || page === keep || typeof page.close !== 'function') return false;
  try {
    await page.close({ runBeforeUnload: false });
    return true;
  } catch {
    return false;
  }
}

/** Closes every open page except `keep`; returns how many were closed. */
export async function closeOtherPages(browser, keep) {
  let closed = 0;
  for (const page of await browser.pages()) {
    if (await closeUnlessKept(page, keep)) closed += 1;
  }
  return closed;
}

/**
 * Closes each new page as it appears until disposed. While `allowNewTabs` is
 * set, popups stay open so a sign-in can finish; `keep()` is never closed.
 */
export function guardSingleTab(browser, { keep = () => null } = {}) {
  let allowNewTabs = false;
  let disposed = false;
  const onTargetCreated = async target => {
    if (disposed || allowNewTabs || typeof target?.type !== 'function' || target.type() !== 'page') return;
    let page = null;
    try { page = await target.page(); } catch { return; }
    await closeUnlessKept(page, keep());
  };
  browser.on?.('targetcreated', onTargetCreated);
  return {
    allowNewTabs(value) { allowNewTabs = value === true; },
    sweep: () => closeOtherPages(browser, keep()),
    dispose() {
      disposed = true;
      if (typeof browser.off === 'function') browser.off('targetcreated', onTargetCreated);
      else browser.removeListener?.('targetcreated', onTargetCreated);
    }
  };
}
