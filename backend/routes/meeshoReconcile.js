// Read-only Meesho reconciliation API, mounted at /api/meesho. Any signed-in role may read; the workbook export needs analyst or above.
// Every endpoint is scoped by seller_account (default 'default'). Design: docs/MEESHO_RECONCILIATION.md.
import express from 'express';
import { getPool, isDbConfigured } from '../db/index.js';
import { requireRole } from '../utils/authMiddleware.js';
import { reportCacheMiddleware } from '../services/reportCache.js';
import {
  ReportInputError, exportWorkbook, linkageReport, listSuborders, listTransactions, nonOrderReport, parseExport, parsePaging, parseScope,
  parseSuborderFilters, summaryReport, suborderDetail, transactionDetail,
} from '../services/meesho/reports.js';

const router = express.Router();

// Aggregates share the version-validated report cache and its compute gate (services/reportCache.js). Row lists, drill-downs and
// the export stay uncached.
const CACHED_PATHS = new Set(['/summary', '/linkage', '/non-order']);
router.use(reportCacheMiddleware(req => CACHED_PATHS.has(req.path)));

function reply(handler) {
  return async (req, res) => {
    try {
      if (!(await isDbConfigured())) return res.json({ configured: false });
      return res.json(await handler(getPool(), req));
    } catch (error) {
      if (error instanceof ReportInputError) return res.status(error.status).json({ error: error.message });
      if (error?.name === 'DatabaseUnavailableError') return res.status(503).json({ error: 'The database is unavailable. Try again shortly.' });
      console.error('[meesho-reconcile]', req.path, error?.message ?? error);
      return res.status(500).json({ error: 'The Meesho report could not be produced.' });
    }
  };
}

router.get('/summary', reply((pool, req) => summaryReport(pool, parseScope(req.query))));

router.get('/suborders', reply((pool, req) => listSuborders(pool, parseScope(req.query), parseSuborderFilters(req.query), parsePaging(req.query), req.query)));
router.get('/suborders/:suborderNo', reply((pool, req) => suborderDetail(pool, parseScope(req.query).account, req.params.suborderNo)));

router.get('/transactions', reply((pool, req) => listTransactions(pool, parseScope(req.query), req.query, parsePaging(req.query))));
router.get('/transactions/:transactionId', reply((pool, req) => transactionDetail(pool, parseScope(req.query).account, req.params.transactionId, parsePaging(req.query, { defaultPageSize: 100 }))));

router.get('/non-order', reply((pool, req) => nonOrderReport(pool, parseScope(req.query))));
router.get('/linkage', reply((pool, req) => linkageReport(pool, parseScope(req.query).account)));

// Financial detail: analyst, operator and admin only (the same boundary as /api/export).
router.get('/export', requireRole('analyst', 'operator', 'admin'), async (req, res) => {
  try {
    if (!(await isDbConfigured())) return res.status(503).json({ error: 'The database is not configured.' });
    const { buffer, rows, fileName } = await exportWorkbook(getPool(), parseExport(req.query));
    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${fileName}"`,
      'X-Row-Count': String(rows),
      'Cache-Control': 'no-store',
    });
    return res.end(buffer);
  } catch (error) {
    if (error instanceof ReportInputError) return res.status(error.status).json({ error: error.message });
    if (error?.name === 'DatabaseUnavailableError') return res.status(503).json({ error: 'The database is unavailable. Try again shortly.' });
    console.error('[meesho-reconcile] export', error?.message ?? error);
    return res.status(500).json({ error: 'The Meesho export could not be produced.' });
  }
});

export default router;
