// Recovery for "stale release" failures.
//
// Every page is a lazily loaded, content-hashed chunk. A tab that was opened
// before a deploy still holds the old index.html, so its next navigation asks
// for chunk names that no longer exist and the import rejects. Reloading once
// fetches the new index.html and the new chunk names; the timestamp guard
// stops a genuinely broken build from reloading in a loop.

const STORAGE_KEY = 'rc:chunk-reload-at';
const MIN_INTERVAL_MS = 30_000;

const CHUNK_ERROR_PATTERNS = [
  /Failed to fetch dynamically imported module/i,
  /error loading dynamically imported module/i,
  /Importing a module script failed/i,
  /Unable to preload CSS/i,
  /ChunkLoadError/i,
  /Loading (CSS )?chunk [\w-]+ failed/i,
  /'text\/html' is not a valid JavaScript MIME type/i,
];

export function isChunkLoadError(error) {
  const text = `${error?.name || ''} ${error?.message || error || ''}`;
  return CHUNK_ERROR_PATTERNS.some(re => re.test(text));
}

/**
 * Reload the page at most once per MIN_INTERVAL_MS. Returns true when a reload
 * was started. If sessionStorage is unavailable the guard cannot be kept, so it
 * does not reload (the error boundary still offers a manual reload).
 */
export function reloadOnceForNewRelease({ storage, now = Date.now(), reload } = {}) {
  let store = storage;
  try {
    store = store || window.sessionStorage;
    const last = Number(store.getItem(STORAGE_KEY) || 0);
    if (now - last < MIN_INTERVAL_MS) return false;
    store.setItem(STORAGE_KEY, String(now));
  } catch {
    return false;
  }
  (reload || (() => window.location.reload()))();
  return true;
}

/** Vite fires `vite:preloadError` when a dynamic import's chunk fails to load. */
export function installChunkErrorRecovery(target = window) {
  target.addEventListener('vite:preloadError', (event) => {
    if (reloadOnceForNewRelease()) event.preventDefault();
  });
}
