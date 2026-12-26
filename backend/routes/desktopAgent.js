/**
 * /api/agent: what the desktop agent writes (runs, captured documents) and what the web dashboard reads.
 * Writes are operator / admin through mutationAccessGuard (routes/index.js); reads are analyst and above.
 */
import express from 'express';
import { getPool } from '../db/index.js';
import { requireRole } from '../utils/authMiddleware.js';
import { normalizeSqlDate } from '../utils/dateNormalizer.js';
import { requireFeatureReady } from '../services/featureReadiness.js';
import { getStorageBucket } from '../utils/firebaseAdmin.js';
import {
  AGENT_MARKETPLACES, RATE_CARD_MARKETPLACES, agentAlerts, agentStatus, findGaps, verifyDocument,
} from '../services/desktopAgent.js';

const router = express.Router();
router.use(requireFeatureReady('desktop-agent'));

const readers = requireRole('analyst', 'operator', 'admin');
const REPORT_TYPES = ['rate_card', 'myntra_logistics'];
const RUN_STATUSES = ['success', 'failed', 'signin_required'];
const ACCOUNT = /^[\w.-]{1,64}$/;
const textOrNull = (value, max) => (value == null || value === '' ? null : String(value).slice(0, max));

const handle = (label, fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ error: error.message });
    console.error(`[Agent API] ${label}:`, error.message);
    if (error.code === 'STORAGE_NOT_CONFIGURED') return res.status(503).json({ error: 'File storage is not configured on the server.', code: error.code });
    res.status(500).json({ error: `${label} failed` });
  }
};

router.get('/status', readers, handle('Agent status', async (_req, res) => {
  res.json({ success: true, ...await agentStatus(getPool()) });
}));

router.get('/alerts', readers, handle('Agent alerts', async (_req, res) => {
  res.json({ success: true, ...await agentAlerts(getPool()) });
}));

router.get('/gaps', readers, handle('Missing dates', async (req, res) => {
  const account = String(req.query.seller_account || 'default');
  const marketplaces = String(req.query.marketplaces || RATE_CARD_MARKETPLACES.join(',')).split(',')
    .filter(marketplace => RATE_CARD_MARKETPLACES.includes(marketplace));
  if (!ACCOUNT.test(account) || !marketplaces.length) return res.status(400).json({ error: 'A seller account and flipkart or shopsy are required.' });
  res.json({ success: true, missing: await findGaps(getPool(), account, marketplaces) });
}));

router.post('/runs', handle('Record run', async (req, res) => {
  const run = req.body || {};
  const details = run.details && typeof run.details === 'object' && JSON.stringify(run.details).length <= 20000 ? run.details : {};
  const jobId = run.job_id == null ? null : Number(run.job_id);
  if (!/^[0-9a-f]{64}$/.test(run.run_key || '') || !AGENT_MARKETPLACES.includes(run.marketplace)
      || !ACCOUNT.test(run.seller_account || '') || !REPORT_TYPES.includes(run.report_type)
      || !RUN_STATUSES.includes(run.status) || !run.run_date || normalizeSqlDate(run.run_date) !== run.run_date
      || (jobId !== null && !(Number.isInteger(jobId) && jobId > 0))) {
    return res.status(400).json({ error: 'Invalid agent run.' });
  }
  const pool = getPool();
  const inserted = await pool.query(`
    INSERT INTO agent_runs (run_key, worker_id, marketplace, seller_account, report_type, run_date, status, error_code, message, details)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
    ON CONFLICT (run_key) DO NOTHING RETURNING id`,
    [run.run_key, textOrNull(run.worker_id, 120), run.marketplace, run.seller_account, run.report_type, run.run_date,
      run.status, textOrNull(run.error_code, 60), textOrNull(run.message, 1000), JSON.stringify(details)]);
  // A web-requested capture has no rate-card results to submit: its successful run record completes the job.
  if (jobId !== null && run.status === 'success' && run.report_type === 'myntra_logistics' && run.marketplace.startsWith('myntra_')) {
    await pool.query(`
      UPDATE worker_jobs
         SET status = 'completed', progress_pct = 100, progress_message = 'Documents received from the desktop agent.',
             completed_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND job_type = 'RATE_CARD_SCRAPE' AND status IN ('queued', 'claimed', 'running')
         AND (marketplace = $2 OR (marketplace = 'myntra' AND seller_account = $2))
         AND (lease_worker_id IS NULL OR lease_worker_id = $3)`, [jobId, run.marketplace, textOrNull(run.worker_id, 120)]);
  }
  res.json({ success: true, duplicate: inserted.rows.length === 0 });
}));

router.post('/documents', handle('Store document', async (req, res) => {
  const bytes = verifyDocument(req.body);
  const { marketplace, seller_account: account, doc_type: docType, external_id: externalId, checksum, file_name: fileName } = req.body;
  const pool = getPool();
  const existing = await pool.query('SELECT id FROM agent_documents WHERE marketplace = $1 AND seller_account = $2 AND checksum = $3',
    [marketplace, account, checksum]);
  if (existing.rows.length) return res.json({ success: true, duplicate: true, id: existing.rows[0].id });
  // The file first, then the row that points to it: a row never refers to a file that was not saved.
  const storagePath = `agent-documents/${account}/${checksum}.pdf`;
  await getStorageBucket().file(storagePath).save(bytes, { contentType: 'application/pdf', resumable: false });
  const { rows } = await pool.query(`
    INSERT INTO agent_documents (marketplace, seller_account, doc_type, external_id, checksum, file_name, size_bytes, storage_path)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    ON CONFLICT (marketplace, seller_account, checksum) DO NOTHING RETURNING id`,
    [marketplace, account, docType, externalId, checksum, fileName, bytes.length, storagePath]);
  res.json({ success: true, duplicate: rows.length === 0, id: rows[0]?.id ?? null });
}));

router.get('/documents/:id/download', requireRole('admin'), handle('Download document', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid document id.' });
  const { rows } = await getPool().query('SELECT file_name, storage_path FROM agent_documents WHERE id = $1', [id]);
  if (!rows.length) return res.status(404).json({ error: 'Document not found' });
  const [bytes] = await getStorageBucket().file(rows[0].storage_path).download();
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${rows[0].file_name}"`);
  res.send(bytes);
}));

export default router;
