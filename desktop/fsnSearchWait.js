// Seller Hub's search widget needs the FSN in its input and then Enter before it writes the search into its route.
// Either step can miss: the typed text is reset while the page settles (the failure of 9 Dec 15:25 UTC had an empty
// input and a route without ?query=), and the route can lag. Each step is checked, and the search is submitted again
// a bounded number of times before the run is refused. A page operation that throws (for example while the page
// navigates and its context is destroyed) fails only that attempt, so the search is tried again.

/** True when the route names this FSN, channel and fulfilment; the route is `#…?query=<json>`. */
export function routeNamesSearch(hash, { fsn, marketplace, fulfilment }) {
  try {
    const query = JSON.parse(decodeURIComponent(String(hash).split('?query=')[1] || ''));
    return query.fsn === fsn && query.marketplace === marketplace && query.fulfillment === fulfilment;
  } catch {
    return false;
  }
}

const defaultPause = ms => new Promise(resolve => setTimeout(resolve, ms));
const readOrEmpty = async read => {
  try { return await read(); } catch { return ''; }
};

export async function submitFsnSearch(driver, search, { attempts = 3, polls = 20, pollIntervalMs = 500, settleMs = 300, pause = defaultPause } = {}) {
  let route = '';
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await driver.clearInput();
      await driver.typeFsn();
      await pause(settleMs);
      if (await readOrEmpty(() => driver.readInput()) !== search.fsn) continue;
      await driver.pressEnter();
      for (let poll = 0; poll < polls; poll++) {
        route = await readOrEmpty(() => driver.readRoute());
        if (routeNamesSearch(route, search)) return { accepted: true, attempts: attempt, route };
        await pause(pollIntervalMs);
      }
    } catch (error) {
      lastError = error;
    }
  }
  return { accepted: false, attempts, route, error: lastError ? String(lastError.message || lastError) : null };
}
