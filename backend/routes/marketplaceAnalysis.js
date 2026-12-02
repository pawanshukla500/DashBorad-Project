// Marketplace Analysis API — /api/mp-analysis
//
//   GET    /meta                 report types, recognised columns, thresholds
//   GET    /overview             portfolio insights + action plan across reports
//   GET    /reports              search the stored report library
//   GET    /reports/:id          one report: summary, insights, action plan
//   GET    /reports/:id/rows     the stored rows, searchable and paged
//   POST   /reports              import a file (operator / admin)
//   DELETE /reports/:id          remove a report and its rows (admin)
//
// Reads are open to every signed-in role, like the other analytics pages.
// Writes are gated in routes/index.js by protectMutations('/api/mp-analysis').
import crypto from 'node:crypto';
import express from 'express';
import multer from 'multer';
import { getPool, isDbConfigured } from '../db/index.js';
import { parseSpreadsheet } from '../services/spreadsheetWorker.js';
import {
  ACCOUNT_PATTERN,
  FIELD_ALIASES,
  FIELD_LABELS,
  MARKETPLACE_PATTERN,
  MAX_REPORT_COLUMNS,
  MAX_REPORT_ROWS,
  REPORT_TYPES,
  THRESHOLDS,
  analyzeReport,
  buildPortfolioOverview,
  detectMapping,
  prepareStoredRows,
  storedHeaders,
} from '../services/marketplaceAnalysis.js';
import {
  MP_ANALYSIS_FEATURE,
  deleteReport,
  distinctMarketplaces,
  getReport,
  getReportRows,
  listReports,
  reportsForOverview,
  saveReport,
} from '../services/marketplaceAnalysisStore.js';
import { reportCacheMiddleware } from '../services/reportCache.js';
import { requireFeatureReady } from '../services/featureReadiness.js';
import { publicApiError } from '../utils/apiError.js';
import { pagination } from '../utils/requestParams.js';
import { sanitizeUploadFileName, spreadsheetFileFilter } from '../utils/uploadSecurity.js';

const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 1, fields: 8, parts: 10 },
  fileFilter: spreadsheetFileFilter,
});
// `raw: true` keeps CSV cells as exact text (dates are then read day-first by
// utils/dateNormalizer.js instead of SheetJS guessing month-first). XLSX date
// cells still arrive as Date objects. `transfer: true` moves the upload's
// memory into the parse worker: req.file.buffer is empty (detached) once
// parseSpreadsheet starts, so anything that needs the bytes reads them first.
const SHEET_OPTIONS = { read: { cellDates: true, raw: true }, sheets: 0, json: { defval: '' }, transfer: true };
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function sendError(res, err, label) {
  // A dropped database connection / pool timeout keeps its 503 and
  // DB_UNAVAILABLE code: frontend/src/api/client.js retries safe reads on
  // exactly that signal, as it does for every other page.
  if (err?.code === 'DB_UNAVAILABLE') {
    const { status, body } = publicApiError(err);
    return res.status(status).json(body);
  }
  if (err?.status === 503) {
    return res.status(503).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
  }
  const status = [400, 404, 409, 413].includes(err.status) ? err.status : 500;
  if (status === 500) console.error(`[mp-analysis] ${label} failed:`, err.message);
  return res.status(status).json({ error: status === 500 ? 'The request could not be completed. Please retry.' : err.message });
}

function reportId(value) {
  const id = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(id) || id < 1) throw Object.assign(new Error('Report not found'), { status: 404 });
  return id;
}

function cleanMarketplace(value, { required = false } = {}) {
  const mp = String(value ?? '').trim().toLowerCase();
  if (!mp) {
    if (required) throw badRequest('Choose the marketplace this report came from.');
    return '';
  }
  if (!MARKETPLACE_PATTERN.test(mp)) throw badRequest('Marketplace may only contain letters, digits, dot, dash and underscore.');
  return mp;
}

function cleanText(value, max) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function optionalDate(value, label) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  if (!DATE_PATTERN.test(text)) throw badRequest(`${label} must be YYYY-MM-DD`);
  // The shape alone lets 2026-02-30 (or year 0000) reach PostgreSQL's ::date cast, a 500 on every retry.
  const date = new Date(`${text}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== text || date.getUTCFullYear() < 1) {
    throw badRequest(`${label} must be a real calendar date (YYYY-MM-DD)`);
  }
  return text;
}

async function requireDb(res) {
  if (await isDbConfigured()) return true;
  res.status(503).json({ error: 'Database not configured' });
  return false;
}

// While the schema migration is pending (it failed at startup and retries in
// the background) every endpoint answers a clear 503 instead of SQL errors.
router.use(requireFeatureReady(MP_ANALYSIS_FEATURE));

// Library reads change only on import/delete (both invalidate the report
// cache), so they share the version-validated cache and compute gate.
router.use(reportCacheMiddleware(req => req.path === '/overview' || req.path === '/meta'));

router.get('/meta', (_req, res) => {
  res.json({
    reportTypes: Object.entries(REPORT_TYPES).map(([key, label]) => ({ key, label })),
    fields: Object.entries(FIELD_ALIASES).map(([key, aliases]) => ({ key, label: FIELD_LABELS[key], aliases })),
    thresholds: THRESHOLDS,
    limits: { maxRows: MAX_REPORT_ROWS, maxColumns: MAX_REPORT_COLUMNS, maxFileMb: 25 },
  });
});

router.get('/overview', async (req, res) => {
  try {
    if (!(await requireDb(res))) return undefined;
    const pool = getPool();
    const marketplace = cleanMarketplace(req.query.marketplace);
    const [reports, marketplaces] = await Promise.all([
      reportsForOverview(pool, { marketplace }),
      distinctMarketplaces(pool),
    ]);
    // reportsForOverview holds only the latest report of each marketplace ×
    // account × type, so "Reports on file" comes from distinctMarketplaces'
    // COUNT(*) over the whole library (scoped like the reports themselves).
    const totalReports = marketplaces
      .filter(m => !marketplace || m.marketplace === marketplace)
      .reduce((sum, m) => sum + Number(m.reports || 0), 0);
    return res.json({ ...buildPortfolioOverview(reports, { totalReports }), availableMarketplaces: marketplaces });
  } catch (err) {
    return sendError(res, err, 'overview');
  }
});

router.get('/reports', async (req, res) => {
  try {
    if (!(await requireDb(res))) return undefined;
    const { page, pageSize, offset } = pagination(req.query, { defaultPageSize: 20, maxPageSize: 100 });
    const reportType = String(req.query.type ?? '').trim();
    // Own keys only: a plain REPORT_TYPES[type] read lets 'constructor' or '__proto__' through.
    if (reportType && !Object.hasOwn(REPORT_TYPES, reportType)) throw badRequest('Unknown report type');
    const result = await listReports(getPool(), {
      q: cleanText(req.query.q, 120),
      marketplace: cleanMarketplace(req.query.marketplace),
      reportType,
      from: optionalDate(req.query.from, 'from'),
      to: optionalDate(req.query.to, 'to'),
      limit: pageSize,
      offset,
    });
    return res.json({ ...result, page, pageSize });
  } catch (err) {
    return sendError(res, err, 'list');
  }
});

router.get('/reports/:id', async (req, res) => {
  try {
    if (!(await requireDb(res))) return undefined;
    const report = await getReport(getPool(), reportId(req.params.id));
    if (!report) return res.status(404).json({ error: 'Report not found' });
    return res.json(report);
  } catch (err) {
    return sendError(res, err, 'get');
  }
});

router.get('/reports/:id/rows', async (req, res) => {
  try {
    if (!(await requireDb(res))) return undefined;
    const { page, pageSize, offset } = pagination(req.query, { defaultPageSize: 50, maxPageSize: 200 });
    const result = await getReportRows(getPool(), reportId(req.params.id), {
      q: cleanText(req.query.q, 120),
      limit: pageSize,
      offset,
    });
    return res.json({ ...result, page, pageSize });
  } catch (err) {
    return sendError(res, err, 'rows');
  }
});

router.post('/reports', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) throw badRequest('No file uploaded');
    if (!(await requireDb(res))) return undefined;
    const marketplace = cleanMarketplace(req.body?.marketplace, { required: true });
    const reportType = String(req.body?.reportType ?? '').trim();
    // Own keys only, checked before the file is parsed (see GET /reports).
    if (!Object.hasOwn(REPORT_TYPES, reportType)) throw badRequest('Choose a report type.');
    const sellerAccount = String(req.body?.sellerAccount ?? '').trim() || 'default';
    if (!ACCOUNT_PATTERN.test(sellerAccount)) throw badRequest('Account may only contain letters, digits, dot, dash and underscore.');
    const sourceFilename = sanitizeUploadFileName(req.file.originalname);
    const title = cleanText(req.body?.title, 160) || sourceFilename || `${marketplace} ${REPORT_TYPES[reportType]}`;
    const notes = cleanText(req.body?.notes, 1000);

    // Hash before parsing: the parse transfers (empties) req.file.buffer, and
    // a hash taken afterwards is sha256('') for every file, so each later
    // import of the same marketplace/account/type was refused as a duplicate.
    const fileSha256 = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
    const workbook = await parseSpreadsheet(req.file.buffer, SHEET_OPTIONS);
    const rows = workbook.Sheets[workbook.SheetNames[0]] ?? [];
    if (!rows.length) throw badRequest('The first sheet has no data rows.');
    if (rows.length > MAX_REPORT_ROWS) throw badRequest(`The file has ${rows.length.toLocaleString('en-IN')} rows; the limit is ${MAX_REPORT_ROWS.toLocaleString('en-IN')}. Split it by month and import each part.`);
    const headers = Object.keys(rows[0]).filter(h => !/^__EMPTY/.test(h));
    if (!headers.length) throw badRequest('No column headers found in the first row.');
    if (headers.length > MAX_REPORT_COLUMNS) throw badRequest(`The file has ${headers.length} columns; the limit is ${MAX_REPORT_COLUMNS}.`);

    // Typed detection: the stored mapping names the date column the analysis
    // dated the report by (e.g. Return Date, not Order Date, for returns).
    const mapping = detectMapping(headers, reportType);
    const { summary, insights, actionPlan } = analyzeReport({ rows, mapping, reportType, marketplace });
    const saved = await saveReport(getPool(), {
      marketplace, sellerAccount, reportType, title, sourceFilename, fileSha256, notes,
      // Cleaned names (no NUL / lone surrogates): the headers JSONB must match
      // the keys of every stored row, and one bad header would fail the insert.
      headers: storedHeaders(headers), mapping, summary, insights, actionPlan,
      rows: prepareStoredRows(rows, headers, mapping),
      uploadedBy: req.user?.email || null,
    });
    if (saved.duplicateOf) {
      return res.status(409).json({
        error: 'This file was already imported for this marketplace and report type.',
        reportId: saved.duplicateOf,
      });
    }
    return res.status(201).json({
      id: saved.id,
      rows: rows.length,
      mappedFields: Object.keys(mapping),
      insights: insights.length,
    });
  } catch (err) {
    return sendError(res, err, 'import');
  }
});

router.delete('/reports/:id', async (req, res) => {
  try {
    if (!(await requireDb(res))) return undefined;
    const deleted = await deleteReport(getPool(), reportId(req.params.id));
    if (!deleted) return res.status(404).json({ error: 'Report not found' });
    return res.json({ ok: true });
  } catch (err) {
    return sendError(res, err, 'delete');
  }
});

export default router;
