import express from 'express';
import { getPool, isDbConfigured } from '../db/index.js';
import { runInBackground } from '../utils/backgroundJobs.js';
import { getAmazonSyncEngine } from '../services/amazonSpApi/index.js';
import { ALL_STREAMS, DEFAULT_STREAM_ORDER, FIRST_FETCH_STREAMS, UNRESOLVED_CHUNK_SQL, firstFetchProgress, reapInterruptedRuns } from '../services/amazonSpApi/sync.js';
import { AMAZON_ORDER_ID, buildOrderTrail } from '../services/amazonSpApi/orderTrail.js';
import { publicApiError } from '../utils/apiError.js';
import { requireFeatureReady } from '../services/featureReadiness.js';

const router = express.Router();
router.use(requireFeatureReady('amazon-sync')); // 503 while the migration is pending, never a query against missing tables

// Any signed-in role may read; POST is operator/admin through protectMutations('/api/amazon-sync').
router.get('/status', async (req, res) => {
  if (!(await isDbConfigured())) return res.status(503).json({ error: 'Database not configured' });
  try {
    const pool = getPool();
    const [runs, cursors, failing, firstFetch, qwhf] = await Promise.all([
      pool.query('SELECT id, trigger, status, started_at, finished_at, summary, error_msg FROM amazon_sync_runs ORDER BY started_at DESC LIMIT 10'),
      pool.query('SELECT stream, synced_through, last_success_at FROM amazon_sync_cursors ORDER BY stream'),
      // Same rule as the first-fetch card: a failed window the cursor has since passed is history, not a problem to fix.
      // One row per failing window start (a failed final window gets a new end on every retry), newest first.
      pool.query(`SELECT * FROM (
                    SELECT DISTINCT ON (c.stream, c.window_start) c.stream, c.window_start, c.window_end, c.attempts, c.last_error, c.updated_at
                      FROM amazon_sync_chunks c LEFT JOIN amazon_sync_cursors k ON k.stream = c.stream
                     WHERE c.status = 'error' AND ${UNRESOLVED_CHUNK_SQL} ORDER BY c.stream, c.window_start, c.updated_at DESC
                  ) w ORDER BY updated_at DESC LIMIT 20`, [new Date(Date.now() - 12 * 3_600_000)]),
      firstFetchProgress(pool),
      pool.query(`SELECT fc_type FROM amazon_fc_master WHERE fc_code = 'QWHF'`),
    ]);
    const notes = [];
    if (qwhf.rows[0] && qwhf.rows[0].fc_type !== 'Flex') {
      notes.push('Orders shipped from QWHF are typed FBA, while their manual Flex returns are typed Flex. Set QWHF to Flex in Administration → Amazon FCs if you want them to match.');
    }
    res.json({
      enabled: /^(1|true|yes)$/i.test(String(process.env.AMAZON_SYNC_ENABLED || '')),
      credentialsConfigured: ['LWA_CLIENT_ID', 'LWA_CLIENT_SECRET', 'SP_API_REFRESH_TOKEN'].every(name => String(process.env[name] || '').trim()),
      runs: runs.rows, cursors: cursors.rows, failingChunks: failing.rows,
      firstFetch, notes,
    });
  } catch (error) {
    console.error('[GET /amazon-sync/status]', error.message);
    const { status, body } = publicApiError(error);
    res.status(status).json(body);
  }
});

router.post('/run', async (req, res) => {
  if (!(await isDbConfigured())) return res.status(503).json({ error: 'Database not configured' });
  const streams = req.body?.mode === 'first-fetch' ? FIRST_FETCH_STREAMS : (req.body?.streams ?? DEFAULT_STREAM_ORDER);
  if (!Array.isArray(streams) || !streams.length || streams.some(s => !ALL_STREAMS.includes(s))) {
    return res.status(400).json({ error: `streams must be a non-empty subset of ${ALL_STREAMS.join(', ')}` });
  }
  const pool = getPool();
  await reapInterruptedRuns(pool).catch(() => {}); // a run row left by a dead process must not refuse a start with 409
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

// Everything stored for one Amazon order id: lines, returns (FBA and Flex), reimbursements, settlement money, timeline, missing links.
router.get('/order/:orderId', async (req, res) => {
  const orderId = String(req.params.orderId || '').trim();
  if (!AMAZON_ORDER_ID.test(orderId)) return res.status(400).json({ error: 'orderId must look like 123-1234567-1234567' });
  if (!(await isDbConfigured())) return res.status(503).json({ error: 'Database not configured' });
  try {
    const trail = await buildOrderTrail(getPool(), orderId);
    if (!trail.found) return res.status(404).json({ error: 'No Amazon data is stored for this order id' });
    res.json(trail);
  } catch (error) {
    console.error('[GET /amazon-sync/order]', error.message);
    const { status, body } = publicApiError(error);
    res.status(status).json(body);
  }
});

export default router;
