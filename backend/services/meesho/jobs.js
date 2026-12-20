// Meesho import jobs: a persisted row per upload (meesho_import_jobs) with its file bytes (meesho_import_files),
// progress for the poller, retry, restart recovery and the rejected-rows download.
// Contract: docs/MEESHO_RECONCILIATION.md section 5. The merge itself lives in ./ingest.js.
import { createHash } from 'node:crypto';
import { runInBackground } from '../../utils/backgroundJobs.js';
import { ingestMeeshoFile, MeeshoImportError, reasonText } from './ingest.js';
import { PARSER_VERSION } from './index.js';

export const DATASETS = Object.freeze(['orders', 'returns', 'payment']);
export const FILE_RETENTION_DAYS = 14;
export const MAX_AUTO_ATTEMPTS = 3;
const HEARTBEAT_MS = 15_000;
const PROGRESS_MIN_MS = 500;
// A processing job whose heartbeat is older than this, in a process that is not running it, belongs to a dead process.
const STALE_MS = 120_000;
const MAX_CONCURRENT = 2;
const ACTIVE = ['queued', 'processing'];

/** A problem with the request itself (unknown account, nothing to retry); `status` is the HTTP code the route answers with. */
export class MeeshoJobError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'MeeshoJobError';
    this.status = status;
  }
}

// DB status -> the status the frontend poller understands (pollJob: 'done' resolves, 'error' throws, anything else keeps polling).
const API_STATUS = { queued: 'processing', processing: 'processing', done: 'done', partial: 'done', failed: 'error', interrupted: 'error' };
export const apiStatus = dbStatus => API_STATUS[dbStatus] ?? 'processing';

const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const number = value => (value === null || value === undefined ? null : Number(value));

// ---------------------------------------------------------------------------------------------------------------------
// Progress
// ---------------------------------------------------------------------------------------------------------------------

/** Percent of the bar for a progress event. Only the importing stage moves inside its range, from the real staged-row counts. */
export function percentFor({ stage, done = 0, total = 0 }) {
  switch (stage) {
    case 'parsing': return 0;
    case 'validating': return 10;
    case 'importing': return total > 0 ? 10 + Math.min(74, Math.floor((75 * done) / total)) : 10;
    case 'linking': return 85;
    case 'refreshing': return 92;
    case 'committing': return 98;
    default: return 0;
  }
}

const fmt = n => Number(n).toLocaleString('en-IN');
export function messageFor({ stage, sheet, done = 0, total = 0 }) {
  switch (stage) {
    case 'parsing': return 'Reading the workbook';
    case 'validating': return 'Checking every row';
    case 'importing': return sheet ? `Saving ${sheet}: ${fmt(done)} of ${fmt(total)} rows` : `Saving ${fmt(done)} of ${fmt(total)} rows`;
    case 'linking': return 'Linking orders, returns and payments';
    case 'refreshing': return 'Refreshing reports';
    case 'committing': return 'Committing';
    default: return null;
  }
}

/**
 * Throttled progress writer: at most one UPDATE per `minMs` plus one on every stage change, written through the pool
 * (a connection of its own, so the poller sees it while the import transaction is still open) and one at a time.
 * The WHERE guard means a late write can never overwrite a finished job.
 */
export function createProgressWriter(pool, jobId, { now = Date.now, minMs = PROGRESS_MIN_MS } = {}) {
  let lastAt = 0;
  let lastStage = null;
  let chain = Promise.resolve();
  return {
    push(event) {
      const t = now();
      if (event.stage === lastStage && t - lastAt < minMs) return;
      lastStage = event.stage;
      lastAt = t;
      const params = [
        jobId, event.stage, event.sheet ?? null, percentFor(event), event.done ?? null, event.total ?? null,
        event.sheets ? JSON.stringify(event.sheets) : null, messageFor(event),
      ];
      chain = chain.then(() => pool.query(
        `UPDATE meesho_import_jobs
         SET stage = $2, sheet = $3, percent = GREATEST(percent, $4), rows_done = COALESCE($5, rows_done),
             rows_total = COALESCE($6, rows_total), sheets = COALESCE($7::jsonb, sheets), message = COALESCE($8, message),
             heartbeat_at = now()
         WHERE job_id = $1 AND status = 'processing'`,
        params,
      )).catch(error => console.warn('[meesho-import] progress write failed:', error.message));
    },
    idle: () => chain,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Create / reuse
// ---------------------------------------------------------------------------------------------------------------------

const inFlight = new Set(); // job ids this process is running or has queued for a slot

/** The active (queued/processing) job for this file, if any. */
async function findActive(pool, { account, dataset, sha }) {
  const { rows } = await pool.query(
    `SELECT job_id, status, created_at, heartbeat_at FROM meesho_import_jobs
     WHERE seller_account = $1 AND dataset = $2 AND file_sha256 = $3 AND status = ANY($4::text[]) LIMIT 1`,
    [account, dataset, sha, ACTIVE],
  );
  return rows[0] ?? null;
}

const isStale = job => !inFlight.has(job.job_id)
  && Date.now() - new Date(job.heartbeat_at ?? job.created_at).getTime() > STALE_MS;

async function markInterrupted(pool, jobIds, message) {
  if (!jobIds.length) return 0;
  const { rowCount } = await pool.query(
    `UPDATE meesho_import_jobs SET status = 'interrupted', message = $2, finished_at = now()
     WHERE job_id = ANY($1::uuid[]) AND status = ANY($3::text[])`,
    [jobIds, message, ACTIVE],
  );
  return rowCount;
}

const RESTART_MESSAGE = 'The server restarted while this file was being imported. Nothing was half-saved; it can be retried.';

/** Validates the seller account against the account registry; returns its canonical id. */
export async function resolveMeeshoAccount(pool, requested) {
  const text = String(requested ?? '').trim() || 'default';
  if (text.length > 64) throw new MeeshoJobError('The Meesho account name is too long.');
  const { rows } = await pool.query(
    `SELECT account_id FROM marketplace_accounts WHERE marketplace = 'meesho' AND lower(account_id) = lower($1) AND is_active = TRUE`,
    [text],
  );
  if (!rows[0]) throw new MeeshoJobError(`The Meesho account "${text}" is not set up or is not active. Choose an active Meesho account.`);
  return rows[0].account_id;
}

/**
 * Stores the upload and its job. An identical file (same account, dataset and sha256) that is already queued or running
 * is returned instead of a second job; the partial unique index makes that race-safe.
 * @returns {Promise<{ jobId: string, reused: boolean, status: string }>} status is the DB status ('queued' | 'processing').
 */
export async function createJob(pool, { account, dataset, fileName = null, buffer, uploadedBy = null, options = {} }) {
  if (!DATASETS.includes(dataset)) throw new MeeshoJobError(`Unknown Meesho dataset "${dataset}".`);
  if (!buffer?.length) throw new MeeshoJobError('The uploaded file is empty.');
  const seller = await resolveMeeshoAccount(pool, account);
  const sha = sha256(buffer);

  let existing = await findActive(pool, { account: seller, dataset, sha });
  if (existing && isStale(existing)) {
    await markInterrupted(pool, [existing.job_id], RESTART_MESSAGE);
    existing = null;
  }
  if (existing) return { jobId: existing.job_id, reused: true, status: existing.status };

  const client = await pool.connect(); // a connection without the read statement timeout: the file can be 100 MB
  try {
    // One statement: the job row and its file are saved together or not at all.
    const { rows } = await client.query(
      `WITH j AS (
         INSERT INTO meesho_import_jobs (seller_account, dataset, file_name, file_size, file_sha256, parser_version, uploaded_by, options)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb) RETURNING job_id, status
       ), f AS (
         INSERT INTO meesho_import_files (job_id, content, expires_at)
         SELECT job_id, $9::bytea, now() + make_interval(days => $10) FROM j
       )
       SELECT job_id, status FROM j`,
      [seller, dataset, fileName, buffer.length, sha, PARSER_VERSION, uploadedBy, JSON.stringify({ acceptPartial: options?.acceptPartial === true }), buffer, FILE_RETENTION_DAYS],
    );
    return { jobId: rows[0].job_id, reused: false, status: rows[0].status };
  } catch (error) {
    if (error?.code === '23505') {
      const winner = await findActive(pool, { account: seller, dataset, sha });
      if (winner) return { jobId: winner.job_id, reused: true, status: winner.status };
    }
    throw error;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------------------------------------------------

// At most MAX_CONCURRENT imports run at once and never two for the same account + dataset; the merge transaction
// additionally takes the Meesho advisory lock, so two processes cannot interleave a merge either.
const gate = { active: 0, keys: new Set(), waiters: [] };
async function acquireSlot(key) {
  while (gate.active >= MAX_CONCURRENT || gate.keys.has(key)) await new Promise(resolve => gate.waiters.push(resolve));
  gate.active++;
  gate.keys.add(key);
}
function releaseSlot(key) {
  gate.active--;
  gate.keys.delete(key);
  for (const wake of gate.waiters.splice(0)) wake();
}

const summaryOf = result => {
  const t = result.rowTotals ?? {};
  const parts = [`${fmt(t.inserted ?? 0)} new`, `${fmt(t.updated ?? 0)} revised`, `${fmt(t.unchanged ?? 0)} unchanged`];
  if (t.duplicate) parts.push(`${fmt(t.duplicate)} repeated in the file`);
  const notImported = (t.rejected ?? 0) + (t.conflict ?? 0);
  if (notImported) parts.push(`${fmt(notImported)} not imported`);
  return `${result.repeatUpload ? 'This file was already imported. ' : ''}Rows: ${parts.join(', ')}.`;
};

async function finishJob(pool, jobId, result) {
  const status = result.finalStatus === 'partial' ? 'partial' : 'done';
  const rows = Object.values(result.sheets ?? {}).reduce((t, s) => t + (s.uniqueEntities ?? 0), 0);
  // The file bytes go in the same statement: a finished job never keeps its upload.
  await pool.query(
    `WITH u AS (
       UPDATE meesho_import_jobs
       SET status = $2, stage = 'done', percent = 100, message = $3, result = $4::jsonb, sheets = $5::jsonb, warnings = $6::jsonb,
           period_start = $7, period_end = $8, upload_log_id = $9, rows_done = $10, rows_total = $10, duplicate_of = $11,
           finished_at = now(), heartbeat_at = now()
       WHERE job_id = $1 AND status = 'processing' RETURNING job_id
     )
     DELETE FROM meesho_import_files f USING u WHERE f.job_id = u.job_id`,
    [
      jobId, status, summaryOf(result), JSON.stringify(result), JSON.stringify(result.sheets ?? {}), JSON.stringify(result.warnings ?? []),
      result.periodStart ?? null, result.periodEnd ?? null, result.uploadLogId ?? null, rows, result.replayOf ?? null,
    ],
  );
  return status;
}

const INTERNAL_MESSAGE = 'The import stopped unexpectedly and nothing was saved. Retry it; if it fails again, contact support.';

async function failJob(pool, jobId, error) {
  const known = error instanceof MeeshoImportError;
  if (!known) console.error(`[meesho-import] job ${jobId} failed:`, error);
  const message = known ? error.message : INTERNAL_MESSAGE;
  // Only the message of a MeeshoImportError reaches the API; anything else (SQL text included) stays in the server log.
  const result = {
    ...(known ? error.result : null), error: message, code: known ? error.code : 'internal', retryable: known ? error.retryable : true,
    ...(!known && typeof error?.code === 'string' ? { sqlState: error.code } : {}),
  };
  await markFailed(pool, jobId, message, result);
  return 'failed';
}

// A "failed" import keeps its file (until expires_at) so it can be retried or accepted as partial.
async function markFailed(pool, jobId, message, result) {
  await pool.query(
    `UPDATE meesho_import_jobs
     SET status = 'failed', message = $2, result = $3::jsonb, sheets = COALESCE($4::jsonb, sheets), warnings = COALESCE($5::jsonb, warnings),
         finished_at = now(), heartbeat_at = now()
     WHERE job_id = $1 AND status = 'processing'`,
    [jobId, message, JSON.stringify(result), result.sheets ? JSON.stringify(result.sheets) : null, result.warnings ? JSON.stringify(result.warnings) : null],
  );
}

async function readFile(pool, jobId) {
  const client = await pool.connect();
  try {
    const { rows } = await client.query('SELECT content FROM meesho_import_files WHERE job_id = $1', [jobId]);
    return rows[0]?.content ?? null;
  } finally {
    client.release();
  }
}

/**
 * Runs one queued job to its end: claim, load the file, import, record the outcome. Resolves with
 * `{ jobId, status, result }` (status = the DB status recorded) or null when the job is not queued (already claimed).
 * @param {object} deps test hooks: ingest (default ingestMeeshoFile) and ingestContext (extra fields for it, e.g. refreshTotals)
 */
export async function runMeeshoJob(pool, jobId, deps = {}) {
  const ingest = deps.ingest ?? ingestMeeshoFile;
  inFlight.add(jobId);
  try {
    const { rows: [job] } = await pool.query('SELECT seller_account, dataset FROM meesho_import_jobs WHERE job_id = $1', [jobId]);
    if (!job) return null;
    const key = `${job.seller_account}|${job.dataset}`;
    await acquireSlot(key);
    try {
      return await execute(pool, jobId, ingest, deps.ingestContext ?? {});
    } finally {
      releaseSlot(key);
    }
  } finally {
    inFlight.delete(jobId);
  }
}

async function execute(pool, jobId, ingest, extra) {
  // Never SELECT ... FOR UPDATE through pool.query: the claim is one conditional UPDATE.
  const { rows: [job] } = await pool.query(
    `UPDATE meesho_import_jobs
     SET status = 'processing', stage = 'parsing', percent = 0, message = $2, started_at = now(), finished_at = NULL,
         heartbeat_at = now(), attempts = attempts + 1
     WHERE job_id = $1 AND status = 'queued'
     RETURNING seller_account, dataset, file_name, file_size, options`,
    [jobId, messageFor({ stage: 'parsing' })],
  );
  if (!job) return null;

  const heartbeat = setInterval(() => {
    pool.query(`UPDATE meesho_import_jobs SET heartbeat_at = now() WHERE job_id = $1 AND status = 'processing'`, [jobId]).catch(() => {});
  }, HEARTBEAT_MS);
  heartbeat.unref?.();
  const writer = createProgressWriter(pool, jobId);
  let status;
  let result = null;
  try {
    const buffer = await readFile(pool, jobId);
    if (!buffer) throw new MeeshoImportError('The stored copy of this file is no longer available. Upload the file again.', { code: 'file_missing' });
    result = await ingest(pool, {
      ...extra, jobId, account: job.seller_account, dataset: job.dataset, buffer, options: job.options ?? {},
      fileName: job.file_name, fileSize: number(job.file_size), onProgress: writer.push,
    });
    await writer.idle();
    if (result.finalStatus === 'failed') {
      await markFailed(pool, jobId, result.error ?? INTERNAL_MESSAGE, { ...result, retryable: false });
      status = 'failed';
    } else {
      status = await finishJob(pool, jobId, result);
    }
  } catch (error) {
    await writer.idle();
    status = await failJob(pool, jobId, error);
  } finally {
    clearInterval(heartbeat);
  }
  return { jobId, status, result };
}

/** Runs the job after the HTTP response; tracked so a graceful shutdown waits for it. */
export function startMeeshoJob(pool, jobId, deps) {
  return runInBackground(`meesho-import:${jobId}`, () => runMeeshoJob(pool, jobId, deps));
}

// ---------------------------------------------------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------------------------------------------------

const JOB_COLUMNS = `j.job_id, j.seller_account, j.dataset, j.file_name, j.file_size, j.status, j.stage, j.sheet, j.rows_done, j.rows_total,
  j.percent, j.message, j.sheets, j.result, j.warnings, j.period_start::text AS period_start, j.period_end::text AS period_end,
  j.upload_log_id, j.attempts, j.options, j.duplicate_of, j.created_at, j.started_at, j.finished_at,
  EXISTS (SELECT 1 FROM meesho_import_files f WHERE f.job_id = j.job_id) AS has_file`;

/** DB row -> the progress object of the API (pollJob-compatible status, exact DB status in jobStatus). */
export function toProgress(row) {
  const status = apiStatus(row.status);
  const result = row.result ?? null;
  const sheetState = row.sheet && row.sheets ? row.sheets[row.sheet] : null;
  const progress = {
    jobId: row.job_id,
    marketplace: 'meesho',
    sellerAccount: row.seller_account,
    dataset: row.dataset,
    status,
    jobStatus: row.status,
    stage: row.stage,
    sheet: row.sheet ?? null,
    percent: row.percent,
    sheetDone: number(sheetState?.done ?? row.rows_done) ?? 0,
    sheetTotal: number(sheetState?.total ?? row.rows_total) ?? 0,
    totalDataRows: number(row.rows_total) ?? 0,
    msg: row.message ?? null,
    sheets: row.sheets ?? {},
    result,
    fileName: row.file_name,
    fileSize: number(row.file_size),
    attempts: row.attempts,
    uploadLogId: row.upload_log_id ?? null,
    periodStart: row.period_start ?? null,
    periodEnd: row.period_end ?? null,
    createdAt: row.created_at,
    startedAt: row.started_at ?? null,
    finishedAt: row.finished_at ?? null,
  };
  if (status === 'done') progress.outcome = row.status === 'partial' ? 'partial' : 'success';
  if (status === 'error') {
    progress.error = row.message ?? result?.error ?? 'The import failed.';
    progress.retryable = Boolean(row.has_file) && (row.status === 'interrupted' || result?.retryable !== false || result?.needsReview === true);
    progress.needsReview = result?.needsReview === true;
  }
  return progress;
}

/** Progress of one job, or null when it does not exist (or belongs to another account than `account`). */
export async function getJobProgress(pool, jobId, { account = null } = {}) {
  if (!/^[0-9a-f-]{36}$/i.test(String(jobId))) return null;
  const { rows } = await pool.query(`SELECT ${JOB_COLUMNS} FROM meesho_import_jobs j WHERE j.job_id = $1`, [jobId]);
  if (!rows[0]) return null;
  if (account && rows[0].seller_account.toLowerCase() !== String(account).toLowerCase()) return null;
  return toProgress(rows[0]);
}

export async function listJobs(pool, { account = null, dataset = null, activeOnly = false, limit = 20 } = {}) {
  const where = [];
  const params = [];
  const add = (sql, value) => { params.push(value); where.push(sql.replace('?', `$${params.length}`)); };
  if (account) add('lower(j.seller_account) = lower(?)', String(account));
  if (dataset) add('j.dataset = ?', dataset);
  if (activeOnly) add('j.status = ANY(?::text[])', ACTIVE);
  params.push(Math.min(Math.max(Number.parseInt(limit, 10) || 20, 1), 100));
  const { rows } = await pool.query(
    `SELECT ${JOB_COLUMNS} FROM meesho_import_jobs j ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY j.created_at DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map(toProgress);
}

// ---------------------------------------------------------------------------------------------------------------------
// Retry / recovery
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Puts a failed or interrupted job back in the queue (from its stored file) and runs it.
 * `acceptPartial` sets the option that lets an Order Payments sheet with rejected rows commit its valid rows.
 * @returns {Promise<{ jobId: string, status: 'queued' }>}
 */
export async function retryJob(pool, jobId, { acceptPartial = false, deps } = {}) {
  let rows;
  try {
    ({ rows } = await pool.query(
      `UPDATE meesho_import_jobs j
       SET status = 'queued', stage = 'queued', percent = 0, message = 'Waiting to retry', result = NULL, finished_at = NULL,
           rows_done = 0, rows_total = NULL, sheet = NULL, sheets = '{}'::jsonb,
           options = CASE WHEN $2::boolean THEN options || '{"acceptPartial": true}'::jsonb ELSE options END
       WHERE j.job_id = $1 AND j.status IN ('failed', 'interrupted')
         AND EXISTS (SELECT 1 FROM meesho_import_files f WHERE f.job_id = j.job_id)
       RETURNING j.job_id`,
      [jobId, acceptPartial === true],
    ));
  } catch (error) {
    if (error?.code === '23505') throw new MeeshoJobError('The same file is already being imported.', 409);
    throw error;
  }
  if (!rows[0]) {
    const { rows: [job] } = await pool.query(
      `SELECT j.status, EXISTS (SELECT 1 FROM meesho_import_files f WHERE f.job_id = j.job_id) AS has_file
       FROM meesho_import_jobs j WHERE j.job_id = $1`,
      [jobId],
    );
    if (!job) throw new MeeshoJobError('Import job not found.', 404);
    if (!['failed', 'interrupted'].includes(job.status)) throw new MeeshoJobError('Only a failed or interrupted import can be retried.', 409);
    throw new MeeshoJobError('The stored copy of this file has expired. Upload the file again.', 410);
  }
  startMeeshoJob(pool, jobId, deps);
  return { jobId, status: 'queued' };
}

/**
 * Startup sweep: a job still "processing" belongs to the process that just ended, so it becomes interrupted; interrupted and
 * queued jobs that still have their file (and fewer than MAX_AUTO_ATTEMPTS runs) are run again; expired files and
 * rejected-row lists are purged. Re-running is safe: the merge is keyed and never deletes.
 */
export async function recoverMeeshoJobs(pool, deps) {
  const { rowCount: interrupted } = await pool.query(
    `UPDATE meesho_import_jobs SET status = 'interrupted', message = $1, finished_at = now() WHERE status = 'processing'`,
    [RESTART_MESSAGE],
  );
  const purgedFiles = (await pool.query(
    `DELETE FROM meesho_import_files f USING meesho_import_jobs j
     WHERE j.job_id = f.job_id AND f.expires_at < now() AND j.status <> ALL($1::text[])`,
    [ACTIVE],
  )).rowCount;
  const purgedRejects = (await pool.query('DELETE FROM meesho_import_rejects WHERE expires_at < now()')).rowCount;

  const { rows: candidates } = await pool.query(
    `SELECT j.job_id, j.status FROM meesho_import_jobs j
     WHERE j.status IN ('queued', 'interrupted') AND j.attempts < $1
       AND EXISTS (SELECT 1 FROM meesho_import_files f WHERE f.job_id = j.job_id)
       AND NOT EXISTS (
         SELECT 1 FROM meesho_import_jobs n
         WHERE n.job_id <> j.job_id AND n.seller_account = j.seller_account AND n.dataset = j.dataset AND n.file_sha256 = j.file_sha256
           AND n.created_at > j.created_at AND n.status IN ('queued', 'processing', 'done', 'partial'))
     ORDER BY j.created_at`,
    [MAX_AUTO_ATTEMPTS],
  );
  let requeued = 0;
  for (const { job_id: jobId, status } of candidates) {
    try {
      if (status === 'interrupted') {
        const res = await pool.query(
          `UPDATE meesho_import_jobs SET status = 'queued', stage = 'queued', percent = 0, message = 'Resuming after a restart', finished_at = NULL
           WHERE job_id = $1 AND status = 'interrupted'`,
          [jobId],
        );
        if (!res.rowCount) continue;
      }
      startMeeshoJob(pool, jobId, deps);
      requeued++;
    } catch (error) {
      console.warn(`[meesho-import] could not resume job ${jobId}:`, error.message);
    }
  }
  return { interrupted, requeued, purgedFiles, purgedRejects };
}

// ---------------------------------------------------------------------------------------------------------------------
// Rejected rows
// ---------------------------------------------------------------------------------------------------------------------

// A cell that starts with = + - @ (or a control character) is run as a formula by spreadsheets: neutralised with a quote.
export function csvCell(value) {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export const REJECTS_CSV_HEADER = 'sheet,row,kind,reason,message,raw\n';

/**
 * The rejected / conflicting rows of a job as CSV chunks (header first). `raw` is the source row as a JSON array, so an id
 * stays text and never becomes a number in a spreadsheet. Returns null when the job does not exist (or is not `account`'s).
 */
export async function rejectsCsv(pool, jobId, { account = null } = {}) {
  const job = await getJobProgress(pool, jobId, { account });
  if (!job) return null;
  return {
    fileName: `meesho-${job.dataset}-rejected-rows-${String(jobId).slice(0, 8)}.csv`,
    async* chunks() {
      yield REJECTS_CSV_HEADER;
      let after = 0;
      for (;;) {
        const { rows } = await pool.query(
          `SELECT id, sheet, row_no, kind, reason, raw FROM meesho_import_rejects WHERE job_id = $1 AND id > $2 ORDER BY id LIMIT 2000`,
          [jobId, after],
        );
        if (!rows.length) return;
        after = rows[rows.length - 1].id;
        yield rows.map(r => [r.sheet, r.row_no, r.kind, r.reason, reasonText(r.reason), JSON.stringify(r.raw)].map(csvCell).join(',')).join('\n') + '\n';
      }
    },
  };
}
