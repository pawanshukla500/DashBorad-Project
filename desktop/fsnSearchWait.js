// Seller Hub writes the searched FSN into its route only after the search widget handles Enter, and that can
// lag a slow page. Poll for the route for a bounded time instead of checking once, then let the caller fail.
const defaultPause = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function waitForFsnSearchAccepted(page, { fsn, marketplace, fulfilment }, { attempts = 20, intervalMs = 500, pause = defaultPause } = {}) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const accepted = await page.evaluate((expected, channel, mode) => {
      try {
        const q = JSON.parse(decodeURIComponent(location.hash.split('?query=')[1] || ''));
        return q.fsn === expected && q.marketplace === channel && q.fulfillment === mode;
      } catch { return false; }
    }, fsn, marketplace, fulfilment);
    if (accepted === true) return true;
    await pause(intervalMs);
  }
  return false;
}
