// Computes the default Profit & Loss report after the data changes, so that a first visit reads it from the report cache.
// It runs the data router in-process: the same middleware, key and compute limit as a visitor's request, and no listener
// that would answer without a sign-in.
import { EventEmitter } from 'node:events';
import { codeFingerprint, currentDataVersion, reportCacheEnabled } from './reportCache.js';
import { ORDER_FACTS } from './reportStore.js';

// What the page asks for with no filter set (FilterContext's groupBy default).
export const WARMED_REPORTS = [{ path: '/profit-analysis', query: { groupBy: 'month' } }];

// A cached report is dropped as soon as the data version (IST date included) changes, so this is only a backstop.
const WARM_TTL_MS = 24 * 60 * 60_000;
const RETRY_AFTER_FAILURE_MS = 5 * 60_000;

/** GET `path` on `router` as the API mounts it; resolves with the status and the X-Report-Cache header. */
function readReport(router, { path, query }) {
  return new Promise((resolve, reject) => {
    const headers = {};
    const res = Object.assign(new EventEmitter(), {
      statusCode: 200,
      locals: { reportCacheTtlMs: WARM_TTL_MS },
      set(name, value) { headers[name] = value; return this; },
      status(code) { this.statusCode = code; return this; },
      json() {
        this.writableEnded = true;
        this.emit('finish'); // frees the report's compute slot
        resolve({ statusCode: this.statusCode, cache: headers['X-Report-Cache'], partial: this.locals.reportCacheSkip });
        return this;
      },
    });
    const req = { method: 'GET', url: path, path, baseUrl: '/api', query, headers: {} };
    router(req, res, error => {
      res.emit('close'); // no response will come: free the compute slot
      reject(error || new Error(`no route for ${path}`));
    });
  });
}

/**
 * Look every interval. Compute only when the data version has not moved since the last look (an upload is over) and the
 * stored order rows are current, so the report is read from them and not from the slow live join.
 */
export function startReportWarmer(pool, router, { intervalMs = 20_000 } = {}) {
  let lastVersion = null;
  let retryAt = 0;
  let running = false;
  const tick = async () => {
    if (running || !reportCacheEnabled()) return;
    running = true;
    try {
      const version = await currentDataVersion();
      const quiet = version !== null && version === lastVersion;
      lastVersion = version;
      if (!quiet || retryAt > Date.now()) return;
      const { rows } = await pool.query(`SELECT 1 FROM report_store_state WHERE store = $1 AND code_version = $2
        AND NOT EXISTS (SELECT 1 FROM report_store_dirty WHERE store = $1)`, [ORDER_FACTS, codeFingerprint()]);
      if (!rows.length) return;
      for (const report of WARMED_REPORTS) {
        const started = Date.now();
        const { statusCode, cache, partial } = await readReport(router, report);
        // A partial report is never stored, so it would be computed again at every look.
        if (statusCode !== 200 || partial) throw new Error(`${report.path} answered ${partial ? 'a partial report' : statusCode}`);
        if (cache === 'MISS') console.log(`[report warm] ${report.path} computed in ${Date.now() - started} ms`);
      }
    } catch (error) {
      retryAt = Date.now() + RETRY_AFTER_FAILURE_MS;
      console.warn(`[report warm] failed, retrying later: ${error.message}`);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return { tick, stop: () => clearInterval(timer) };
}
