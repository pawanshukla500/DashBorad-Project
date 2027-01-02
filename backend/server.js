import express from 'express';
import cors from 'cors';
import compression from 'compression';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { mountApiRoutes } from './routes/index.js';
import { startRateCardAlertSweeper } from './services/rateCardAlerts.js';
import { startReportStoreBuilder } from './services/reportStore.js';
import { startReportWarmer } from './services/reportWarmer.js';
import dataRoutes from './routes/data.js';
import { recoverMeeshoJobs } from './services/meesho/jobs.js';
import { getAmazonSyncEngine } from './services/amazonSpApi/index.js';
import { startAmazonSyncScheduler } from './services/amazonSpApi/sync.js';
import { startOmsguruScheduler } from './services/omsguruSync.js';
import { initDb, finishSorSchema, finishMarketplaceAnalysisSchema, finishAmazonRefundFeeBackfill, finishReversalNettingRebuild, schemaMigrationsEnabled } from './db/initDb.js';
import {
  getDatabaseStatus,
  getPool,
  isDbConfigured,
  isDbOffline,
  recoverDatabaseConnection,
  startDatabaseHealthMonitor,
  waitForDatabase,
} from './db/index.js';
import { syncFirebaseRoleClaims } from './services/firebaseRoleClaims.js';
import { publicApiError } from './utils/apiError.js';
import { mountApiDocs } from './routes/apiDocs.js';
import { closeRedis, redisStatus, verifyRedis } from './services/redisClient.js';
import { activeBackgroundJobs, waitForBackgroundJobs, runInBackground } from './utils/backgroundJobs.js';
import { loadEnvFiles } from './utils/loadEnv.js';
import { mountClient } from './utils/staticClient.js';

// ── Crash safety net ───────────────────────────────────────────────────────
// If an unhandled rejection or exception escapes all try/catch blocks the
// process is about to crash. Close the DB pool so PostgreSQL can reclaim the
// connections immediately instead of waiting for TCP keepalive to expire.
process.on('unhandledRejection', (reason) => {
  console.error('[server] Unhandled promise rejection:', reason);
});
process.on('uncaughtException', (error) => {
  console.error('[server] Uncaught exception — closing DB pool before exit:', error);
  try {
    const pool = getPool();
    pool.end().catch(() => {});
  } catch { /* pool may not exist yet */ }
  process.exit(1);
});

// Ensure .env is loaded reliably whether started from root, backend, or sub-processes.
// Skipped under a test runner (see utils/loadEnv.js).
const serverDir = path.dirname(fileURLToPath(import.meta.url));
loadEnvFiles([
  path.resolve(serverDir, '.env'),
  path.resolve(serverDir, '../.env'),
  path.resolve(process.cwd(), '.env'),
  path.resolve(process.cwd(), 'backend/.env')
]);

export const app = express();
app.disable('x-powered-by');
// Production is reached only through Traefik, so the caller's address is the last one Traefik added. Without this every audit
// row and rate limit saw the proxy's own address.
if (process.env.NODE_ENV === 'production') app.set('trust proxy', 1);

// What the built client loads besides itself: Google Fonts, Firebase sign-in (its iframe, and reCAPTCHA when the project turns it
// on) and marketplace logos. Inline styles are React's and the chart library's; inline or foreign scripts never run.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' https://apis.google.com https://www.google.com/recaptcha/ https://www.gstatic.com/recaptcha/",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:",
  "connect-src 'self' https://*.googleapis.com https://www.google.com/recaptcha/",
  "frame-src 'self' https://*.firebaseapp.com https://www.google.com/recaptcha/",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join('; ');

// Apply standard defensive HTTP headers
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
  // Production is only served over HTTPS (Traefik terminates TLS).
  if (process.env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }
  next();
});

const PORT = process.env.PORT || 3001;
let databaseSchemaReady = false;

export function setDatabaseSchemaReadyForTesting(ready = true) {
  databaseSchemaReady = Boolean(ready);
}

function configuredCorsOrigins() {
  return new Set(
    String(process.env.CORS_ORIGINS || '')
      .split(',')
      .map(origin => origin.trim().replace(/\/$/, ''))
      .filter(Boolean),
  );
}

function isPrivateDevelopmentOrigin(origin) {
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:') return false;
    const host = url.hostname.toLowerCase();
    if (host === 'localhost' || host === '::1' || host === '127.0.0.1') return true;
    if (/^10\./.test(host) || /^192\.168\./.test(host)) return true;
    const match = host.match(/^172\.(\d{1,3})\./);
    return Boolean(match && Number(match[1]) >= 16 && Number(match[1]) <= 31);
  } catch {
    return false;
  }
}

const corsOrigins = configuredCorsOrigins();
const isProduction = process.env.NODE_ENV === 'production';

app.use(cors({
  origin(origin, callback) {
    // Health checks and server-to-server calls do not include an Origin.
    if (!origin) return callback(null, true);
    const normalized = origin.replace(/\/$/, '');
    if (corsOrigins.has(normalized)) return callback(null, true);
    // Keep the START.bat same-LAN workflow working without allowing arbitrary
    // internet origins during development. Production must name its UI origin.
    if (!isProduction && isPrivateDevelopmentOrigin(normalized)) return callback(null, true);
    return callback(null, false);
  },
  methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Authorization', 'Content-Type'],
  maxAge: 86_400,
}));

// gzip / deflate responses. Dashboard and ProfitAnalysis JSONs are several
// hundred KB; without compression the browser parses 5-10x more bytes than
// needed on every tab navigation and focus re-fetch. We skip already-compressed
// image / font responses and tiny payloads below ~1 KB where the CPU cost of
// compressing outweighs the bandwidth saved.
app.use(compression({
  threshold: 1024,
  level: 6,
  filter(req, res) {
    if (req.headers['x-no-compression']) return false;
    const type = res.getHeader('Content-Type') || '';
    if (typeof type === 'string' && /(image|video|font)\//i.test(type)) return false;
    return compression.filter(req, res);
  },
}));

// JSON bodies are parsed in routes/index.js: small bodies for the auth routes,
// and the 50 MB limit only after the Firebase token is verified, so an
// anonymous client cannot make the API buffer and parse huge request bodies.

// Weak ETag for GET /api/* responses that did not set their own. The body is
// hashed after the handler runs, so a matching If-None-Match saves the
// transfer and browser JSON parse (the query has already run by then; the
// report caches in routes/data.js are what avoid repeat database work).
app.set('etag', 'weak');
// Express 5 would read a[]=1 as a parameter named "a[]", so a filter sent that way would be ignored without a word.
app.set('query parser', 'extended');
app.use((req, res, next) => {
  if (req.method !== 'GET') return next();
  // Static asset middleware already sets strong ETags from file mtimes.
  if (req.path.startsWith('/assets/') || req.path.startsWith('/static/')) return next();
  // Routes opt out by setting res.noEtag = true before flushing.
  const originalJson = res.json.bind(res);
  res.json = (body) => {
    if (res.noEtag) return originalJson(body);
    let json;
    try {
      json = JSON.stringify(body);
    } catch {
      // Fall back to the default behaviour if serialisation fails.
      return originalJson(body);
    }
    if (typeof json !== 'string') return originalJson(body);
    const etag = `W/"${crypto.createHash('sha1').update(json).digest('base64').slice(0, 22)}"`;
    res.setHeader('ETag', etag);
    res.setHeader('Vary', 'Accept-Encoding');
    const inm = req.headers['if-none-match'];
    if (typeof inm === 'string' && inm === etag) {
      res.status(304);
      return res.end();
    }
    // Send the string already produced for the hash. Large report payloads
    // were previously serialised twice on the event loop.
    if (!res.get('Content-Type')) res.set('Content-Type', 'application/json; charset=utf-8');
    return res.send(json);
  };
  next();
});

// The container's own loopback (Docker HEALTHCHECK, the deploy job's
// `docker exec`) gets pool and transport detail. Every other caller — the
// endpoint is public — gets the status without raw PostgreSQL error text.
function isLoopbackRequest(req) {
  const address = req.socket?.remoteAddress || '';
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

export function publicDatabaseStatus(database) {
  return {
    configured: database.configured,
    connected: database.connected,
    lastSuccessAt: database.lastSuccessAt,
    schemaReady: database.schemaReady,
    engine: database.engine,
  };
}

export async function healthCheckHandler(req, res) {
  const configured = await isDbConfigured();
  let dbConnected = false;
  if (configured) {
    try {
      getPool();
      dbConnected = await Promise.race([
        recoverDatabaseConnection(),
        new Promise(resolve => setTimeout(() => resolve(false), 6_000)),
      ]);
    } catch {
      dbConnected = false;
    }
  }
  const database = getDatabaseStatus();
  const databaseEngine = 'PostgreSQL';
  const databaseDetail = { ...database, schemaReady: databaseSchemaReady, engine: databaseEngine.toLowerCase() };
  res.status(configured && dbConnected ? 200 : 503).json({
    status: configured && dbConnected ? 'ok' : 'degraded',
    dataSource: 'sql',
    dbConnected,
    database: isLoopbackRequest(req) ? databaseDetail : publicDatabaseStatus(databaseDetail),
    redis: redisStatus(),
    message: dbConnected
      ? `${databaseEngine} connected`
      : `${databaseEngine} is unavailable; automatic reconnection is active. No empty-data fallback is used.`,
  });
}

// Public health check endpoints for liveness probes, monitoring, and deployments
app.get('/health', healthCheckHandler);
app.get('/api/health', healthCheckHandler);
const clientDist = process.env.CLIENT_DIST_PATH
  ? path.resolve(process.env.CLIENT_DIST_PATH)
  : path.resolve(process.cwd(), '../frontend/dist');

// The only other public addresses: the API documentation. It lists endpoints, never data.
mountApiDocs(app, clientDist);

// Do not let a newly started server run dashboard reads while initDb is
// acquiring schema locks. Previously that race blocked report queries and
// exhausted the connection pool. Firebase authentication itself does not need
// PostgreSQL, but the browser no longer calls a database-backed session route.
app.use('/api', (_req, res, next) => {
  if (databaseSchemaReady) return next();
  return res.status(503).json({
    error: 'The data service is preparing its database connection. Please retry in a moment.',
    code: 'DATABASE_STARTING',
  });
});

mountApiRoutes(app);

if (mountClient(app, clientDist)) {
  console.log(`[server] Serving static frontend from ${clientDist}`);
}

// Multer and Express's JSON parser can fail before a route handler gets the
// request. Keep those failures structured and safe for the React client; do
// not fall back to Express's HTML error page or expose an internal stack.
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const response = publicApiError(error);
  console.error(`[api] ${req.method} ${req.originalUrl} failed:`, error?.message || error);
  return res.status(response.status).json(response.body);
});

async function initialiseDatabaseWhenReachable() {
  if (!(await isDbConfigured())) {
    console.warn('[db] DATABASE_URL/PG settings are missing. Database recovery cannot start.');
    return;
  }
  try {
    await waitForDatabase();
    startDatabaseHealthMonitor();
    await initDb();
    databaseSchemaReady = true;
    console.log('[db] Database schema is ready.');
    // Backfill legacy SQL directory roles into Firebase once at startup. All
    // request authentication still verifies Firebase only; this is solely a
    // migration of existing access metadata.
    void syncFirebaseRoleClaims(getPool())
      .then(result => console.log(`[firebase roles] checked ${result.checked}; updated ${result.updated}; unchanged ${result.unchanged}; skipped ${result.skipped}.`))
      .catch(error => console.warn('[firebase roles] Startup sync failed:', error.message));
    // One-time SOR data backfill; never delays readiness. Same gate as the
    // schema migrations, so a development backend never writes it.
    if (schemaMigrationsEnabled()) {
      void finishSorSchema(getPool()).catch(error => console.error('[db] SOR schema finish failed:', error.message));
      void finishAmazonRefundFeeBackfill(getPool())
        .catch(error => console.error('[db] Amazon refund fee backfill failed:', error.message))
        .then(() => finishReversalNettingRebuild(getPool()))
        .catch(error => console.error('[db] Reversal netting rebuild failed:', error.message));
      void finishMarketplaceAnalysisSchema(getPool()).catch(error => console.error('[db] Marketplace Analysis schema finish failed:', error.message));
      startRateCardAlertSweeper(getPool());
      startReportStoreBuilder(getPool());
      startReportWarmer(getPool(), dataRoutes);
      // Meesho imports cut short by the previous process: marked interrupted and resumed from their stored file.
      void recoverMeeshoJobs(getPool())
        .then(r => console.log(`[meesho] import jobs: ${r.interrupted} interrupted, ${r.requeued} resumed, ${r.purgedFiles} expired files and ${r.purgedRejects} rejected-row lists purged.`))
        .catch(error => console.error('[meesho] job recovery failed:', error.message));
      // Weekly Amazon SP-API sync: off unless AMAZON_SYNC_ENABLED=true, and (like every writer here) only where migrations are enabled.
      startAmazonSyncScheduler({ pool: getPool(), engine: getAmazonSyncEngine(getPool()), runInBackground });
      // Weekly OMSGuru SKU mapping sync: off unless OMSGURU_SYNC_ENABLED=true.
      startOmsguruScheduler({ pool: getPool(), runInBackground });
    }
  } catch (error) {
    // waitForDatabase normally does not return until success. Keep this guard
    // so a schema issue never brings down the HTTP process.
    console.error('[db] Database initialisation failed:', error.message);
    setTimeout(() => void initialiseDatabaseWhenReachable(), 5_000).unref?.();
  }
}

let activeServer = null;
let shuttingDown = false;
// Development keeps a short drain so nodemon restarts stay quick. Production
// gives in-flight uploads and background imports time to commit and rebuild
// their read models: 5 s cut them mid-way on every deploy, leaving totals stale
// and no upload_log row. docker-compose.production.yml's stop_grace_period must
// stay above this value or Docker SIGKILLs the container first.
// Compose durations are Go-style ("90s", "2m", "1m30s"); parse h/m/s parts so
// a "1m" grace still caps the drain instead of being silently ignored.
export function parseGracePeriodMs(value) {
  const m = /^\s*(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?\s*$/.exec(String(value ?? ''));
  if (!m || (m[1] == null && m[2] == null && m[3] == null)) return null;
  return Math.round(((Number(m[1]) || 0) * 3600 + (Number(m[2]) || 0) * 60 + (Number(m[3]) || 0)) * 1000);
}

export function resolveShutdownTimeoutMs(env = process.env) {
  // 105 s stays above the 90 s read statement timeout, so a legitimate
  // in-flight aggregate finishes (or times out in PostgreSQL) before the
  // drain ends instead of being SIGKILLed mid-query during a deploy.
  const fallback = env.NODE_ENV === 'production' ? 105_000 : 5_000;
  const raw = env.SHUTDOWN_TIMEOUT_MS;
  // Whole milliseconds only: parseInt('1000ms') is 1000 and silently cut the
  // 105 s production drain to 1 s.
  let timeout = raw != null && /^\s*\d+\s*$/.test(String(raw)) ? Number(raw) : fallback;
  if (timeout < 1_000 || timeout > 10 * 60_000) timeout = fallback;
  // Compose passes its stop_grace_period in as STOP_GRACE_PERIOD ("120s"). The
  // drain must end before Docker SIGKILLs the container, so it stays 5 s
  // under that grace period.
  const graceMs = parseGracePeriodMs(env.STOP_GRACE_PERIOD);
  if (graceMs != null) {
    const cap = graceMs - 5_000;
    if (cap >= 1_000 && timeout > cap) {
      console.warn(`[server] SHUTDOWN_TIMEOUT_MS ${timeout} exceeds STOP_GRACE_PERIOD ${graceMs / 1_000}s - 5s; using ${cap} ms.`);
      timeout = cap;
    }
  }
  return timeout;
}

const SHUTDOWN_TIMEOUT_MS = resolveShutdownTimeoutMs();

async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[server] Received ${signal} — shutting down gracefully…`);

  // Force-exit safety net: if drain + pool.end() take longer than
  // SHUTDOWN_TIMEOUT_MS (e.g. a stuck transaction), exit anyway so
  // nodemon can restart without waiting forever.
  const forceExitTimer = setTimeout(() => {
    console.warn(`[server] Graceful shutdown timed out after ${SHUTDOWN_TIMEOUT_MS}ms — forcing exit.`);
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExitTimer.unref?.();

  // Block new API requests immediately so the load balancer / browser
  // retries hit the new server instead of draining ones.
  databaseSchemaReady = false;

  // 1. Stop accepting new HTTP requests.
  const shutdownStarted = Date.now();
  if (activeServer) {
    await new Promise(resolve => activeServer.close(resolve));
    console.log('[server] HTTP server closed.');
  }

  // 1b. Let background imports (which outlive their HTTP response) finish
  //     before the pool closes under them, within the drain budget.
  if (activeBackgroundJobs()) {
    console.log(`[server] Waiting for ${activeBackgroundJobs()} background import(s)…`);
    const budget = SHUTDOWN_TIMEOUT_MS - (Date.now() - shutdownStarted) - 2_000;
    const stillRunning = await waitForBackgroundJobs(budget);
    if (stillRunning) console.warn(`[server] ${stillRunning} background import(s) still running at shutdown.`);
  }

  // 2. Drain the database pool so every in-flight query finishes, then
  //    close every idle and active connection. Without this, nodemon
  //    restarts leave orphaned connections on the PostgreSQL server.
  try {
    const pool = getPool();
    const status = getDatabaseStatus();
    if (status.pool) {
      console.log(`[server] Pool state before close: total=${status.pool.total} idle=${status.pool.idle} waiting=${status.pool.waiting}`);
    }
    await pool.end();
    console.log('[server] Database pool closed.');
  } catch (error) {
    console.warn('[server] Database pool close failed:', error?.message || error);
  }
  closeRedis();

  clearTimeout(forceExitTimer);
  process.exit(0);
}

process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => void gracefulShutdown('SIGINT'));

export function startServer(port = PORT) {
  // Start serving health/API traffic immediately, then keep retrying until the
  // database is connected and schema initialisation has completed.
  void initialiseDatabaseWhenReachable();
  void verifyRedis();
  // Bind 0.0.0.0 so containers and LAN/dev clients can receive traffic.
  const server = app.listen(port, '0.0.0.0', error => {
    if (error) throw error; // Express 5 reports a port that is taken here: stop, as the process manager expects.
    console.log(`Backend running at http://0.0.0.0:${port} [data source: sql]`);
  });
  server.timeout = 900000;
  activeServer = server;
  return server;
}

const isDirectRun = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) startServer();
