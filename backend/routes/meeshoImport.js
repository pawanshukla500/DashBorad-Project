// Meesho native imports: POST /orders | /returns | /payment answer 202 with a job; the import runs in the background and
// is followed through GET /jobs/:jobId. Mounted at /api/upload/meesho. Contract: docs/MEESHO_RECONCILIATION.md section 5.
import express from 'express';
import multer from 'multer';
import path from 'node:path';
import { once } from 'node:events';
import { getPool, isDbConfigured } from '../db/index.js';
import { requireRole } from '../utils/authMiddleware.js';
import { publicApiError } from '../utils/apiError.js';
import { sanitizeUploadFileName, spreadsheetFileFilter } from '../utils/uploadSecurity.js';
import {
  DATASETS, MeeshoJobError, createJob, getJobProgress, listJobs, rejectsCsv, retryJob, startMeeshoJob,
} from '../services/meesho/jobs.js';

export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const READ = requireRole('analyst', 'operator', 'admin');
const WRITE = requireRole('operator', 'admin');

export const uploadFile = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 10, parts: 20 },
  fileFilter: spreadsheetFileFilter,
});

const truthy = value => ['1', 'true', 'yes', 'on'].includes(String(value ?? '').trim().toLowerCase());
const isZip = buffer => buffer.length > 3 && buffer[0] === 0x50 && buffer[1] === 0x4b;

/** The file's real content must match its extension and dataset; returns the message for the uploader, or null when it is fine. */
export function contentProblem(dataset, file) {
  const ext = path.extname(file?.originalname ?? '').toLowerCase();
  const buffer = file?.buffer ?? Buffer.alloc(0);
  if (!buffer.length) return 'The uploaded file is empty.';
  if (ext === '.xls') return 'Old .xls files are not supported. Open the file in Excel, save it as .xlsx and upload that.';
  if (ext === '.xlsx') return isZip(buffer) ? null : 'This file is not a real .xlsx workbook. Upload the file exactly as downloaded from the Meesho portal.';
  if (dataset === 'payment') return 'The Meesho Payment file must be the .xlsx workbook exactly as downloaded from the portal.';
  if (isZip(buffer)) return 'This file is a zipped workbook but is not named .xlsx. Rename it to .xlsx and upload it again.';
  if (buffer.subarray(0, 8192).includes(0)) return 'This file is not a text file. Upload a .csv, .tsv or .xlsx file.';
  return null;
}

function sendError(res, error) {
  if (error instanceof MeeshoJobError) return res.status(error.status).json({ error: error.message });
  console.error('[meesho-import] request failed:', error?.message ?? error);
  const { status, body } = publicApiError(error);
  return res.status(status).json(body);
}

/** Express handler chain for one dataset: role check, multipart parse, content check, job creation, 202. */
export function meeshoUploadHandlers(dataset) {
  return [WRITE, uploadFile.single('file'), async (req, res) => {
    try {
      if (!(await isDbConfigured())) return res.status(503).json({ error: 'Database not configured' });
      if (!req.file) return res.status(400).json({ error: 'No file provided. Choose the Meesho file to upload.' });
      const problem = contentProblem(dataset, req.file);
      if (problem) return res.status(400).json({ error: problem });
      const pool = getPool();
      const job = await createJob(pool, {
        account: req.body?.seller_account ?? req.query.seller_account,
        dataset,
        fileName: sanitizeUploadFileName(req.file.originalname),
        buffer: req.file.buffer,
        uploadedBy: req.user?.email ?? req.user?.uid ?? null,
        options: { acceptPartial: truthy(req.body?.accept_partial) },
      });
      if (!job.reused) startMeeshoJob(pool, job.jobId);
      return res.status(202).json({
        ok: true, marketplace: 'meesho', dataset, jobId: job.jobId, status: 'processing', jobStatus: job.status, reused: job.reused,
      });
    } catch (error) {
      return sendError(res, error);
    }
  }];
}

const router = express.Router();
for (const dataset of DATASETS) router.post(`/${dataset}`, ...meeshoUploadHandlers(dataset));

router.get('/jobs', READ, async (req, res) => {
  try {
    if (!(await isDbConfigured())) return res.status(503).json({ error: 'Database not configured' });
    const dataset = req.query.dataset ? String(req.query.dataset) : null;
    if (dataset && !DATASETS.includes(dataset)) return res.status(400).json({ error: `dataset must be one of ${DATASETS.join(', ')}.` });
    const jobs = await listJobs(getPool(), {
      account: req.query.account ? String(req.query.account) : null, dataset, activeOnly: truthy(req.query.active), limit: req.query.limit,
    });
    return res.json({ jobs });
  } catch (error) {
    return sendError(res, error);
  }
});

router.get('/jobs/:jobId', READ, async (req, res) => {
  try {
    if (!(await isDbConfigured())) return res.status(503).json({ error: 'Database not configured' });
    const job = await getJobProgress(getPool(), req.params.jobId, { account: req.query.account ? String(req.query.account) : null });
    return job ? res.json(job) : res.status(404).json({ error: 'Import job not found.' });
  } catch (error) {
    return sendError(res, error);
  }
});

router.post('/jobs/:jobId/retry', WRITE, async (req, res) => {
  try {
    if (!(await isDbConfigured())) return res.status(503).json({ error: 'Database not configured' });
    const pool = getPool();
    const account = req.query.account ? String(req.query.account) : null;
    if (!(await getJobProgress(pool, req.params.jobId, { account }))) return res.status(404).json({ error: 'Import job not found.' });
    const job = await retryJob(pool, req.params.jobId, { acceptPartial: truthy(req.body?.accept_partial) });
    return res.status(202).json({ ok: true, jobId: job.jobId, status: 'processing', jobStatus: 'queued' });
  } catch (error) {
    return sendError(res, error);
  }
});

router.get('/jobs/:jobId/rejects', READ, async (req, res) => {
  try {
    if (!(await isDbConfigured())) return res.status(503).json({ error: 'Database not configured' });
    const csv = await rejectsCsv(getPool(), req.params.jobId, { account: req.query.account ? String(req.query.account) : null });
    if (!csv) return res.status(404).json({ error: 'Import job not found.' });
    res.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${csv.fileName}"`,
      'Cache-Control': 'no-store',
    });
    for await (const chunk of csv.chunks()) {
      if (!res.write(chunk)) {
        await Promise.race([once(res, 'drain'), once(res, 'close')]);
        if (res.destroyed) return undefined; // the client went away
      }
    }
    return res.end();
  } catch (error) {
    // Headers are already out once the first chunk is written: end the stream, the download is then visibly short.
    if (res.headersSent) return res.end();
    return sendError(res, error);
  }
});

export default router;
