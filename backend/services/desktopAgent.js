// Read model and checks for the desktop agent: which dates have no committed rate-card run, what the
// dashboard shows, and what a captured document must prove before it is stored.
import { createHash } from 'node:crypto';
import { MYNTRA_SELLER_IDS } from './myntraLogisticsRates.js';

export const AGENT_MARKETPLACES = ['flipkart', 'shopsy', 'myntra_vb', 'myntra_ej'];
export const RATE_CARD_MARKETPLACES = ['flipkart', 'shopsy'];
export const GAP_FLOOR = '2026-10-27';
export const GAP_WINDOW_DAYS = 62;
export const DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;
// A run counts as committed unless the extraction itself failed or was partial.
const COMMITTED = "status NOT IN ('failed','incomplete')";

export const istDate = (at = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(at);
const addDays = (isoDate, days) => new Date(Date.parse(`${isoDate}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);

export function missingDates(covered, from, to) {
  const dates = [];
  for (let date = from; date <= to; date = addDays(date, 1)) if (!covered.has(date)) dates.push(date);
  return dates;
}

export function dateRanges(dates) {
  const ranges = [];
  for (const date of dates) {
    const last = ranges.at(-1);
    if (last && addDays(last.to, 1) === date) Object.assign(last, { to: date, days: last.days + 1 });
    else ranges.push({ from: date, to: date, days: 1 });
  }
  return ranges;
}

/**
 * Dates with no committed run, per marketplace of one seller account: from the day after its first
 * committed run (never before the floor, at most the last 62 days) to yesterday. A marketplace never
 * synced has no checkpoint, so nothing is called missing for it.
 */
export async function findGaps(pool, sellerAccount, marketplaces = RATE_CARD_MARKETPLACES, now = new Date()) {
  const today = istDate(now);
  const floor = [GAP_FLOOR, addDays(today, -GAP_WINDOW_DAYS)].sort().at(-1);
  const { rows } = await pool.query(`
    SELECT marketplace, TO_CHAR(extraction_date, 'YYYY-MM-DD') AS date,
           TO_CHAR(MIN(extraction_date) OVER (PARTITION BY marketplace), 'YYYY-MM-DD') AS first_date
      FROM rate_card_extractions
     WHERE seller_account = $1 AND marketplace = ANY($2::text[]) AND ${COMMITTED}
     GROUP BY marketplace, extraction_date`, [sellerAccount, marketplaces]);
  return Object.fromEntries(marketplaces.map(marketplace => {
    const own = rows.filter(row => row.marketplace === marketplace);
    if (!own.length) return [marketplace, []];
    const from = [floor, addDays(own[0].first_date, 1)].sort().at(-1);
    return [marketplace, missingDates(new Set(own.map(row => row.date)), from, addDays(today, -1))];
  }));
}

/** Returns the decoded bytes, or throws with a 400 message: the document must be the account's own PDF. */
export function verifyDocument(document) {
  const reject = message => { throw Object.assign(new Error(message), { status: 400 }); };
  const account = String(document?.marketplace || '');
  if (!MYNTRA_SELLER_IDS[account] || document.seller_account !== account) reject('Unknown or mismatched Myntra account.');
  if (String(document.seller_id || '') !== MYNTRA_SELLER_IDS[account]) reject('The document belongs to another seller id.');
  if (document.doc_type !== 'logistics_rate_card') reject('Unsupported document type.');
  if (!/^[\w.-]{1,80}$/.test(String(document.external_id || ''))) reject('A document id is required.');
  if (!/^[\w.-]{1,120}\.pdf$/.test(String(document.file_name || ''))) reject('A PDF file name is required.');
  const bytes = Buffer.from(String(document.content_base64 || ''), 'base64');
  if (!bytes.length || bytes.length > DOCUMENT_MAX_BYTES) reject('The document is empty or larger than 10 MB.');
  if (bytes.subarray(0, 4).toString('latin1') !== '%PDF') reject('The document is not a PDF.');
  if (createHash('sha256').update(bytes).digest('hex') !== document.checksum) reject('The document checksum does not match its content.');
  return bytes;
}

/** Sign-ins to renew and whether the agent is running, from the heartbeats. */
export async function agentAlerts(pool) {
  const { rows } = await pool.query(`
    SELECT id, name, last_heartbeat >= NOW() - INTERVAL '10 minutes' AS online, last_heartbeat, metadata->'agent' AS report
      FROM workers WHERE last_heartbeat >= NOW() - INTERVAL '7 days' AND metadata ? 'agent'
     ORDER BY last_heartbeat DESC LIMIT 20`);
  const seen = new Set();
  const signInRequired = [];
  for (const worker of rows) {
    for (const account of worker.report?.accounts || []) {
      // The most recently heard PC decides an account's state.
      if (seen.has(account.account)) continue;
      seen.add(account.account);
      if (account.state === 'needs_login') signInRequired.push({ account: account.account, since: account.since, worker: worker.name });
    }
  }
  return { signInRequired, agentOffline: rows.length > 0 && !rows.some(row => row.online), lastSeen: rows[0]?.last_heartbeat || null };
}

/** Everything the Desktop Agent page shows. */
export async function agentStatus(pool, now = new Date()) {
  const query = (sql, params) => pool.query(sql, params).then(result => result.rows);
  const [agents, rateCards, runStreams, pending, failedJobs, runs, failedRuns, versions, documents] = await Promise.all([
    query(`SELECT id, name, version, platform, last_heartbeat, last_heartbeat >= NOW() - INTERVAL '60 seconds' AS online,
                  metadata->'agent' AS report, metadata->'sellerHub'->'backfill' AS backfill
             FROM workers WHERE last_heartbeat >= NOW() - INTERVAL '30 days' ORDER BY last_heartbeat DESC LIMIT 20`),
    query(`SELECT marketplace, seller_account,
                  TO_CHAR(MAX(extraction_date) FILTER (WHERE ${COMMITTED}), 'YYYY-MM-DD') AS last_success_date,
                  MAX(extracted_at) FILTER (WHERE ${COMMITTED}) AS last_success_at,
                  MAX(extracted_at) AS last_attempt_at,
                  (ARRAY_AGG(status ORDER BY extracted_at DESC))[1] AS last_status,
                  (ARRAY_AGG(error_message ORDER BY extracted_at DESC))[1] AS last_error
             FROM rate_card_extractions WHERE marketplace = ANY($1::text[])
            GROUP BY marketplace, seller_account ORDER BY marketplace, seller_account`, [RATE_CARD_MARKETPLACES]),
    query(`SELECT marketplace, seller_account,
                  TO_CHAR(MAX(run_date) FILTER (WHERE status = 'success'), 'YYYY-MM-DD') AS last_success_date,
                  MAX(created_at) FILTER (WHERE status = 'success') AS last_success_at,
                  MAX(created_at) AS last_attempt_at,
                  (ARRAY_AGG(status ORDER BY created_at DESC))[1] AS last_status,
                  (ARRAY_AGG(message ORDER BY created_at DESC))[1] AS last_error
             FROM agent_runs WHERE report_type = 'myntra_logistics'
            GROUP BY marketplace, seller_account ORDER BY marketplace, seller_account`),
    query(`SELECT id, marketplace, seller_account, job_type, status, progress_message, created_at
             FROM worker_jobs WHERE status IN ('queued','claimed','running') ORDER BY created_at DESC LIMIT 20`),
    query(`SELECT id, marketplace, seller_account, job_type, error_code, error_message, completed_at, created_at
             FROM worker_jobs WHERE status = 'failed' ORDER BY created_at DESC LIMIT 20`),
    query(`SELECT id, marketplace, seller_account, report_type, TO_CHAR(run_date, 'YYYY-MM-DD') AS run_date, status,
                  error_code, message, created_at FROM agent_runs ORDER BY created_at DESC LIMIT 50`),
    query(`SELECT id, marketplace, seller_account, TO_CHAR(extraction_date, 'YYYY-MM-DD') AS run_date, status,
                  error_message, extracted_at FROM rate_card_extractions
            WHERE status IN ('failed','incomplete') ORDER BY extracted_at DESC LIMIT 20`),
    query(`SELECT id, marketplace, seller_account, version_name, status, TO_CHAR(effective_from, 'YYYY-MM-DD') AS effective_from,
                  TO_CHAR(effective_to, 'YYYY-MM-DD') AS effective_to, published_at, created_at
             FROM rate_card_versions ORDER BY created_at DESC LIMIT 20`),
    query(`SELECT id, marketplace, seller_account, doc_type, external_id, file_name, size_bytes, captured_at
             FROM agent_documents ORDER BY captured_at DESC LIMIT 30`)
  ]);

  const accounts = [...new Set(rateCards.map(row => row.seller_account))];
  const gaps = Object.fromEntries(await Promise.all(accounts.map(async account => [account, await findGaps(pool, account, RATE_CARD_MARKETPLACES, now)])));
  return {
    agents,
    streams: [
      // Without one committed run there is no checkpoint: nothing is known to be missing or complete.
      ...rateCards.map(row => ({ ...row, report_type: 'rate_card', missing: row.last_success_at ? dateRanges(gaps[row.seller_account][row.marketplace]) : null })),
      ...runStreams.map(row => ({ ...row, report_type: 'myntra_logistics', missing: null })) // missed dates are not tracked for Myntra
    ],
    jobs: { pending, failed: failedJobs },
    runs, failedRuns, versions, documents
  };
}
