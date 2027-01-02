import express from 'express';
import XLSX from 'xlsx';
import { getPool, isDbConfigured } from '../db/index.js';
import { finishRun, omsguruConfigured, omsguruEnabled, startRun } from '../services/omsguruSync.js';
import { requireFeatureReady } from '../services/featureReadiness.js';
import { runInBackground } from '../utils/backgroundJobs.js';
import { publicApiError } from '../utils/apiError.js';

const router = express.Router();
router.use(requireFeatureReady('omsguru-sync'));

const handle = fn => async (req, res) => {
  if (!(await isDbConfigured())) return res.status(503).json({ error: 'Database not configured' });
  try {
    await fn(req, res, getPool());
  } catch (error) {
    console.error(`[omsguru-sync ${req.path}]`, error.message);
    const { status, body } = publicApiError(error);
    res.status(status).json(body);
  }
};

// Any signed-in role may read; POST is operator/admin through protectMutations('/api/omsguru-sync').
router.get('/status', handle(async (_req, res, pool) => {
  const { rows } = await pool.query(
    `SELECT id, trigger, status, started_at, finished_at, summary, error_msg FROM omsguru_sync_runs ORDER BY id DESC LIMIT 5`);
  res.json({ enabled: omsguruEnabled(), credentialsConfigured: omsguruConfigured(), runs: rows });
}));

// The first sheet is the SKU master upload template: fill the category and upload it on the COGS & weight slabs tab.
router.get('/needs-category.xlsx', handle(async (_req, res, pool) => {
  const { rows } = await pool.query(
    `SELECT needs_category, conflicts FROM omsguru_sync_runs WHERE status = 'ok' ORDER BY id DESC LIMIT 1`);
  if (!rows.length) return res.status(404).json({ error: 'No finished OMSGuru sync yet.' });
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
    ['Marketplace SKU', "VB EXPORT SKU's", 'VB Export Product Category', 'Weight Slab (kg)', 'COGS (₹)', 'Marketplace'],
    ...(rows[0].needs_category || []).map(sku => [sku, sku, '', '', '', 'all']),
  ]), 'Needs category');
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
    ['Marketplace SKU', 'Points at these master SKUs'],
    ...(rows[0].conflicts || []).map(({ listing, masters }) => [listing, masters.join(', ')]),
  ]), 'Conflicting listings');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="omsguru-needs-category.xlsx"');
  res.send(XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }));
}));

router.post('/run', handle(async (_req, res, pool) => {
  if (!omsguruConfigured()) return res.status(503).json({ error: 'OMSGuru credentials are not set on this server.' });
  const id = await startRun(pool, 'manual');
  if (!id) return res.status(409).json({ error: 'A sync run is already in progress.' });
  runInBackground('omsguru-sync', () => finishRun(pool, id));
  res.status(202).json({ ok: true, runId: id, note: 'Started; poll GET /api/omsguru-sync/status.' });
}));

export default router;
