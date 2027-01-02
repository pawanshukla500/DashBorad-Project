import express from 'express';
import dataRoutes from './data.js';
import { invalidateReportCache } from '../services/reportCache.js';
import statementRoutes from './statement.js';
import rateCardRoutes from './rateCard.js';
import returnTrackingRoutes from './returnTracking.js';
import amazonUploadRoutes from './amazonUpload.js';
import meeshoUploadRoutes from './meeshoUpload.js';
import meeshoImportRoutes from './meeshoImport.js';
import meeshoReconcileRoutes from './meeshoReconcile.js';
import amazonFcRoutes from './amazonFc.js';
import amazonSyncRoutes from './amazonSync.js';
import omsguruSyncRoutes from './omsguruSync.js';
import uploadRoutes from './upload.js';
import myntraUploadRoutes from './myntraUpload.js';
import flipkartSettlementRoutes from './flipkartSettlement.js';
import reconcileRoutes from './reconcile.js';
import chargesRoutes from './charges.js';
import insightsRoutes from './insights.js';
import mpSettlementRoutes from './mpSettlement.js';
import authRoutes from './auth.js';
import auditRoutes from './audit.js';
import exceptionsRoutes from './exceptions.js';
import disputesRoutes from './disputes.js';
import exportRoutes from './export.js';
import uploadHealthRoutes from './uploadHealth.js';
import sorRoutes from './sor.js';
import sorUploadRoutes from './sorUpload.js';
import marketplaceAccountsRoutes from './marketplaceAccounts.js';
import marketplaceAnalysisRoutes from './marketplaceAnalysis.js';
import { workersRouter, workerJobsRouter } from './workerJobs.js';
import desktopAgentRoutes from './desktopAgent.js';
import apiKeysRoutes from './apiKeys.js';
import {
  authMiddleware,
  mutationAccessGuard,
  rateCardAccessGuard,
  requireRole,
} from '../utils/authMiddleware.js';
import { auditMutationMiddleware } from '../services/auditLog.js';

function protectMutations(app, path) {
  app.use(path, mutationAccessGuard);
}

// Control-plane writes that only touch worker bookkeeping (`workers`,
// `worker_jobs`) and never change a report result. The desktop worker
// heartbeats and polls for jobs every 2 s, so treating these as data writes
// wiped the whole report cache continuously and every tab load re-ran its
// 0.5-6 s aggregate SQL. Publishing results (`/worker-jobs/:id/publish`)
// writes rate cards and still invalidates.
const NON_REPORT_MUTATION_PATHS = [
  /^\/workers(?:\/|$)/,
  /^\/agent(?:\/|$)/,
  /^\/worker-jobs\/?$/,
  /^\/worker-jobs\/[^/]+\/(?:progress|fail|results|discard-results|cancel)\/?$/,
  /^\/api-keys(?:\/|$)/,
  // Reads that are POSTs only because their filters travel in the body.
  /^\/(?:fetch|rate-card\/(?:calculate|compare))\/?$/,
];

export function mutationChangesReportData(method, path) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return false;
  return !NON_REPORT_MUTATION_PATHS.some(pattern => pattern.test(path || ''));
}

export function mountApiRoutes(app) {
  // Express 5 leaves the body undefined when a request sends none, and the handlers read fields from it.
  app.use('/api', (req, _res, next) => { req.body ??= {}; next(); });
  app.use('/api', auditMutationMiddleware);
  app.use('/api/auth', express.json({ limit: '1mb' }));
  app.use('/api/auth', authRoutes);

  // Everything below this line requires a valid Firebase identity or API key (except public health checks).
  app.use('/api', (req, res, next) => {
    const isHealthCheck = (req.method === 'GET' || req.method === 'HEAD')
      && (req.path === '/health' || req.originalUrl === '/api/health');
    if (isHealthCheck) return next();
    return authMiddleware(req, res, next);
  });
  // No report reads a list, and PostgreSQL stores no NUL character: either one crashed the handler (500) or matched nothing.
  app.use('/api', (req, res, next) => {
    const invalid = req.originalUrl.includes('%00') || Object.values(req.query).some(value => typeof value !== 'string');
    return invalid
      ? res.status(400).json({ error: 'Send each filter once, as plain text.', code: 'INVALID_VALUE' })
      : next();
  });
  // Large JSON bodies (bulk rate-card / catalog saves, screenshots) are only
  // buffered for requests whose Firebase token has already been verified.
  const largeJson = express.json({ limit: '50mb' });
  app.use('/api', (req, res, next) => (req.user ? largeJson(req, res, next) : next()));

  // The report cache is safe only until a successful write. Invalidate it
  // after every mutation so an upload, rate change, or correction is visible
  // on the next tab load. Background import jobs (which respond before they
  // write) invalidate again when they finish, and services/reportCache.js
  // also checks PostgreSQL's write counters on every hit.
  app.use('/api', (req, res, next) => {
    if (mutationChangesReportData(req.method, req.path)) {
      res.on('finish', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) invalidateReportCache();
      });
    }
    next();
  });

  // Read-heavy reports with a small number of explicitly protected commands.
  protectMutations(app, '/api/settlement/push-report');
  app.use('/api', dataRoutes);
  app.use('/api/audit', auditRoutes);
  app.use('/api/exceptions', exceptionsRoutes);

  // Statement routes own the /api/statement namespace used by the frontend.
  protectMutations(app, '/api/statement');
  app.use('/api/statement', statementRoutes);

  protectMutations(app, '/api/amazon-sync');
  app.use('/api/amazon-sync', amazonSyncRoutes);

  protectMutations(app, '/api/omsguru-sync');
  app.use('/api/omsguru-sync', omsguruSyncRoutes);

  protectMutations(app, '/api/amazon-fc');
  app.use('/api', amazonFcRoutes);

  app.use('/api/rate-card', rateCardAccessGuard);
  app.use('/api/rate-card', rateCardRoutes);

  protectMutations(app, '/api/returns');
  app.use('/api/returns', returnTrackingRoutes);

  protectMutations(app, '/api/disputes');
  app.use('/api/disputes', disputesRoutes);
  // Exports contain marketplace financial detail. The UI exposes them to
  // analysts and above, so enforce the same boundary at the API layer.
  app.use('/api/export', requireRole('analyst', 'operator', 'admin'));
  app.use('/api/export', exportRoutes);

  // One canonical upload namespace. Amazon settlement ingestion lives only in
  // amazonUploadRoutes; generic CSV/XLSX uploads remain in uploadRoutes.
  protectMutations(app, '/api/upload');
  // Dedicated layouts: Myntra uses Order Release ID / Order Line ID rather
  // than the generic marketplace header convention.
  app.use('/api/upload/myntra', myntraUploadRoutes);
  // Meesho native import jobs (orders / returns / payment). Before the generic /api/upload mount below, which would otherwise
  // answer these paths. The old synchronous payment importer's URL stays as a deprecated alias of the payment job.
  app.use('/api/upload/meesho', meeshoImportRoutes);
  app.use('/api/upload', uploadHealthRoutes);
  app.use('/api/upload', amazonUploadRoutes);
  app.use('/api/upload/meesho-settlement', meeshoUploadRoutes);
  app.use('/api/upload', uploadRoutes);
  app.use('/api/upload/flipkart-settlement', flipkartSettlementRoutes);

  // Reports are read-only; the outstanding-config PUT changes the payment
  // matrix for everyone, so it needs operator / admin like other writes.
  protectMutations(app, '/api/reconcile');
  app.use('/api/reconcile', reconcileRoutes);
  app.use('/api/charges', chargesRoutes);
  app.use('/api/insights', insightsRoutes);

  protectMutations(app, '/api/mp-settlement');
  app.use('/api/mp-settlement', mpSettlementRoutes);

  protectMutations(app, '/api/marketplace-accounts');
  app.use('/api/marketplace-accounts', marketplaceAccountsRoutes);

  // Marketplace Analysis report library: any signed-in role reads; imports
  // need operator / admin and deletes need admin (mutationAccessGuard).
  protectMutations(app, '/api/mp-analysis');
  app.use('/api/mp-analysis', marketplaceAnalysisRoutes);

  // Meesho reconciliation read model (suborder rollup, reports). Reads follow the router's own role checks; writes need operator / admin.
  protectMutations(app, '/api/meesho');
  app.use('/api/meesho', meeshoReconcileRoutes);

  // SOR (Sales Order Reconciliation) — invoice-grain outstanding ledger
  // across Myntra Jabong, Zepto, AJIO, Cocoblu. Read-only endpoints —
  // the four upload streams (invoice/payment/return/deduction) live in
  // portal-specific routes added in Phases 1–4. Role-gated to analyst+
  // (matches the workspace's nav-level gate in frontend/src/navigation.js).
  // Reads (ledger, statement, report, templates) are analyst+; uploads
  // (POST /api/sor/:portal/upload/:stream) need operator / admin like every
  // other data upload.
  app.use('/api/sor', requireRole('analyst', 'operator', 'admin'));
  protectMutations(app, '/api/sor');
  app.use('/api/sor', sorRoutes);
  app.use('/api/sor', sorUploadRoutes);

  // Issue, list and revoke API keys (admin sign-in only).
  app.use('/api/api-keys', apiKeysRoutes);

  // Distributed Rate Card Workers & Background Job Queue
  protectMutations(app, '/api/workers');
  app.use('/api/workers', workersRouter);
  protectMutations(app, '/api/worker-jobs');
  app.use('/api/worker-jobs', workerJobsRouter);
  // Desktop agent: run log, captured documents, missed dates and the dashboard's status (reads are analyst+).
  protectMutations(app, '/api/agent');
  app.use('/api/agent', desktopAgentRoutes);
}
