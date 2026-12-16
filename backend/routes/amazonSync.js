import express from 'express';
import { getPool, isDbConfigured } from '../db/index.js';
import { runInBackground } from '../utils/backgroundJobs.js';
import { getAmazonSyncEngine } from '../services/amazonSpApi/index.js';
import { ALL_STREAMS, DEFAULT_STREAM_ORDER } from '../services/amazonSpApi/sync.js';
import { publicApiError } from '../utils/apiError.js';
import { requireFeatureReady } from '../services/featureReadiness.js';

const router = express.Router();
router.use(requireFeatureReady('amazon-sync')); // 503 while the migration is pending, never a query against missing tables

// Any signed-in role may read; POST is operator/admin through protectMutations('/api/amazon-sync').
router.get('/status', async (req, res) => {
  if (!(await isDbConfigured())) return res.status(503).json({ error: 'Database not configured' });
  try {
    const pool = getPool();
    const [runs, cursors, failing] = await Promise.all([
      pool.query('SELECT id, trigger, status, started_at, finished_at, summary, error_msg FROM amazon_sync_runs ORDER BY started_at DESC LIMIT 10'),
      pool.query('SELECT stream, synced_through, last_success_at FROM amazon_sync_cursors ORDER BY stream'),
      pool.query(`SELECT stream, window_start, window_end, attempts, last_error, updated_at FROM amazon_sync_chunks WHERE status = 'error' ORDER BY updated_at DESC LIMIT 20`),
    ]);
    res.json({ enabled: /^(1|true|yes)$/i.test(String(process.env.AMAZON_SYNC_ENABLED || '')), runs: runs.rows, cursors: cursors.rows, failingChunks: failing.rows });
  } catch (error) {
    console.error('[GET /amazon-sync/status]', error.message);
    const { status, body } = publicApiError(error);
    res.status(status).json(body);
  }
});

router.post('/run', async (req, res) => {
  if (!(await isDbConfigured())) return res.status(503).json({ error: 'Database not configured' });
  const streams = req.body?.streams ?? DEFAULT_STREAM_ORDER;
  if (!Array.isArray(streams) || !streams.length || streams.some(s => !ALL_STREAMS.includes(s))) {
    return res.status(400).json({ error: `streams must be a non-empty subset of ${ALL_STREAMS.join(', ')}` });
  }
  const pool = getPool();
  // The engine skips silently when a run holds the advisory lock; say so instead of answering "Started" for a request that is dropped.
  const { rowCount } = await pool.query(`SELECT 1 FROM amazon_sync_runs WHERE status = 'running' AND started_at > NOW() - interval '12 hours' LIMIT 1`);
  if (rowCount) return res.status(409).json({ error: 'A sync run is already in progress; poll GET /api/amazon-sync/status.' });
  const engine = getAmazonSyncEngine(pool);
  runInBackground('amazon-sync', async () => {
    const result = await engine.run({ trigger: 'manual', streams });
    if (result?.skipped) console.warn(`[amazon-sync] manual run skipped: ${result.skipped}`);
  });
  res.status(202).json({ ok: true, streams, note: 'Started; poll GET /api/amazon-sync/status.' });
});

export default router;
