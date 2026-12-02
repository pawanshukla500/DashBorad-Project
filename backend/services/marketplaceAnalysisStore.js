// Storage for Marketplace Analysis reports.
//
// mp_analysis_reports      — one row per imported file: metadata, detected
//                            column mapping, computed summary / insights.
// mp_analysis_report_rows  — the file's rows as JSONB (text cells) plus a
//                            lower-case search string, so stored reports can
//                            be searched and browsed without re-uploading.
//
// Re-importing the same file (same SHA-256) for the same marketplace, account
// and report type is refused with the existing report's id, so the library
// never holds the same report twice.
import { forEachDbBatch } from '../utils/dbBatch.js';
import { REPORT_TYPES } from './marketplaceAnalysis.js';

export const MP_ANALYSIS_SCHEMA_VERSION = '2026.12.mp-analysis-1';
/** Feature key for services/featureReadiness.js (503 while the schema is pending). */
export const MP_ANALYSIS_FEATURE = 'marketplace-analysis';

const TYPE_LIST = Object.keys(REPORT_TYPES).map(t => `'${t}'`).join(', ');

export const MP_ANALYSIS_DDL = [
  `CREATE TABLE IF NOT EXISTS mp_analysis_reports (
     id               BIGSERIAL PRIMARY KEY,
     marketplace      TEXT        NOT NULL,
     seller_account   TEXT        NOT NULL DEFAULT 'default',
     report_type      TEXT        NOT NULL CHECK (report_type IN (${TYPE_LIST})),
     title            TEXT        NOT NULL,
     source_filename  TEXT,
     file_sha256      TEXT        NOT NULL,
     headers          JSONB       NOT NULL DEFAULT '[]'::jsonb,
     mapping          JSONB       NOT NULL DEFAULT '{}'::jsonb,
     summary          JSONB       NOT NULL DEFAULT '{}'::jsonb,
     insights         JSONB       NOT NULL DEFAULT '[]'::jsonb,
     action_plan      JSONB       NOT NULL DEFAULT '{}'::jsonb,
     row_count        INTEGER     NOT NULL DEFAULT 0,
     period_start     DATE,
     period_end       DATE,
     notes            TEXT,
     uploaded_by      TEXT,
     uploaded_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
     CONSTRAINT uq_mp_analysis_file UNIQUE (marketplace, seller_account, report_type, file_sha256)
   )`,
  `CREATE TABLE IF NOT EXISTS mp_analysis_report_rows (
     report_id    BIGINT  NOT NULL REFERENCES mp_analysis_reports(id) ON DELETE CASCADE,
     row_no       INTEGER NOT NULL,
     data         JSONB   NOT NULL,
     search_text  TEXT    NOT NULL DEFAULT '',
     PRIMARY KEY (report_id, row_no)
   )`,
  `CREATE INDEX IF NOT EXISTS ix_mp_analysis_reports_market_uploaded
     ON mp_analysis_reports (marketplace, uploaded_at DESC)`,
  `CREATE INDEX IF NOT EXISTS ix_mp_analysis_reports_uploaded
     ON mp_analysis_reports (uploaded_at DESC)`,
];

// Substring search over row text stays index-backed when pg_trgm exists
// (production has it). The table is new, so a plain CREATE INDEX is instant.
export const MP_ANALYSIS_TRGM_INDEX = `CREATE INDEX IF NOT EXISTS ix_mp_analysis_rows_search_trgm
  ON mp_analysis_report_rows USING gin (search_text gin_trgm_ops)`;
export const MP_ANALYSIS_TRGM_INDEX_NAME = 'ix_mp_analysis_rows_search_trgm';
/** Own version key for the background trigram build (not the table migration). */
export const MP_ANALYSIS_TRGM_VERSION = '2026.12.mp-analysis-trgm-1';

/** Apply the schema on one client (inside the caller's transaction). */
export async function applyMarketplaceAnalysisSchema(client) {
  for (const statement of MP_ANALYSIS_DDL) await client.query(statement);
  // Version 2026.12.mp-analysis-1 is recorded with or without this index, so
  // a database that gains pg_trgm later gets it from
  // buildMarketplaceAnalysisSearchIndex (background index builds) instead.
  const { rowCount } = await client.query(`SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm'`);
  if (rowCount) await client.query(MP_ANALYSIS_TRGM_INDEX);
}

async function searchIndexState(pool) {
  const { rows } = await pool.query(`
    SELECT i.indisvalid AS valid
      FROM pg_class c
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE c.relname = $1 AND c.relnamespace = current_schema()::regnamespace`,
  [MP_ANALYSIS_TRGM_INDEX_NAME]);
  return rows.length ? (rows[0].valid ? 'valid' : 'invalid') : 'missing';
}

/**
 * Make sure the row-search trigram index exists and is valid. Returns true
 * when it does afterwards, false while pg_trgm or the tables are missing (the
 * caller then leaves its version unrecorded and retries on the next start).
 * Built CONCURRENTLY on a dedicated client (no statement timeout) because the
 * rows table may already hold millions of rows; an INVALID leftover from an
 * interrupted build is dropped and rebuilt. It does not create pg_trgm: the
 * background index build creates it first (ensureSearchTrigramIndexes).
 */
export async function buildMarketplaceAnalysisSearchIndex(pool) {
  const { rowCount: hasTrgm } = await pool.query(`SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm'`);
  if (!hasTrgm) return false;
  const { rows: table } = await pool.query(`SELECT to_regclass('mp_analysis_report_rows') IS NOT NULL AS present`);
  if (!table[0]?.present) return false;
  const state = await searchIndexState(pool);
  if (state === 'valid') return true;
  const builder = await pool.connect();
  try {
    if (state === 'invalid') await builder.query(`DROP INDEX CONCURRENTLY IF EXISTS ${MP_ANALYSIS_TRGM_INDEX_NAME}`);
    await builder.query(MP_ANALYSIS_TRGM_INDEX.replace('CREATE INDEX IF NOT EXISTS', 'CREATE INDEX CONCURRENTLY IF NOT EXISTS'));
  } finally {
    builder.release();
  }
  return (await searchIndexState(pool)) === 'valid';
}

const LIST_COLUMNS = `
  r.id, r.marketplace, r.seller_account, r.report_type, r.title, r.source_filename,
  r.row_count, r.period_start::text AS period_start, r.period_end::text AS period_end,
  r.uploaded_by, r.uploaded_at, r.notes,
  r.summary->'totals' AS totals, r.summary->'ratios' AS ratios,
  (SELECT COUNT(*)::int FROM jsonb_array_elements(r.insights) i WHERE i->>'severity' = 'critical') AS critical_count,
  (SELECT COUNT(*)::int FROM jsonb_array_elements(r.insights) i WHERE i->>'severity' = 'warning') AS warning_count`;

// node-postgres returns BIGINT (BIGSERIAL ids) as strings; ids stay far below
// 2^53, so every API response carries them as numbers, like saveReport does.
function withNumericId(row) {
  return row ? { ...row, id: Number(row.id) } : row;
}

function escapeLike(text) {
  return text.replace(/[\\%_]/g, ch => `\\${ch}`);
}

/**
 * Insert a report and all its rows in one transaction. Returns
 * { id, duplicateOf } — duplicateOf is set (and nothing written) when the same
 * file was already imported for this marketplace/account/type.
 *
 * The duplicate check is the INSERT itself (ON CONFLICT DO NOTHING on
 * uq_mp_analysis_file), not a SELECT first: two concurrent imports of one
 * file (a double submit, a retry after the client timeout) both passed a
 * SELECT, and the second then failed with a raw unique violation (500) once
 * the first committed. Now the second waits for the first, inserts nothing,
 * and answers with the committed report's id.
 */
export async function saveReport(pool, report) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const header = [
      report.marketplace, report.sellerAccount, report.reportType, report.title, report.sourceFilename,
      report.fileSha256, JSON.stringify(report.headers), JSON.stringify(report.mapping),
      JSON.stringify(report.summary), JSON.stringify(report.insights), JSON.stringify(report.actionPlan),
      report.rows.length, report.summary?.periodStart || null, report.summary?.periodEnd || null,
      report.notes || null, report.uploadedBy || null,
    ];
    let id = null;
    // Two tries: the conflicting report can be deleted between the INSERT
    // and the lookup, and then this file is no longer a duplicate.
    for (let attempt = 0; attempt < 2; attempt++) {
      const inserted = await client.query(
        `INSERT INTO mp_analysis_reports
           (marketplace, seller_account, report_type, title, source_filename, file_sha256,
            headers, mapping, summary, insights, action_plan, row_count, period_start, period_end,
            notes, uploaded_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10::jsonb,$11::jsonb,$12,$13::date,$14::date,$15,$16)
         ON CONFLICT (marketplace, seller_account, report_type, file_sha256) DO NOTHING
         RETURNING id`,
        header,
      );
      if (inserted.rowCount) {
        id = Number(inserted.rows[0].id);
        break;
      }
      const existing = await client.query(
        `SELECT id FROM mp_analysis_reports
          WHERE marketplace = $1 AND seller_account = $2 AND report_type = $3 AND file_sha256 = $4`,
        [report.marketplace, report.sellerAccount, report.reportType, report.fileSha256],
      );
      if (existing.rowCount) {
        await client.query('ROLLBACK');
        const duplicateOf = Number(existing.rows[0].id);
        return { id: duplicateOf, duplicateOf };
      }
    }
    if (id == null) throw new Error('The report could not be stored: its duplicate check kept changing. Please retry.');
    // JSONB rows go through forEachDbBatch (65,535 bind-parameter limit).
    await forEachDbBatch(report.rows, 4, async batch => {
      const values = [];
      const tuples = batch.map((row, i) => {
        values.push(id, row.rowNo, JSON.stringify(row.data), row.searchText);
        const b = i * 4;
        return `($${b + 1}, $${b + 2}, $${b + 3}::jsonb, $${b + 4})`;
      });
      await client.query(
        `INSERT INTO mp_analysis_report_rows (report_id, row_no, data, search_text) VALUES ${tuples.join(', ')}`,
        values,
      );
    });
    await client.query('COMMIT');
    return { id, duplicateOf: null };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// A LIKE '%term%' can use the row-text trigram index only when pg_trgm can
// take a real trigram from the term, i.e. it holds 3 letters/digits in a row.
// 'xl' or '42' give none (the index then reads every entry) and 'a-1' only a
// space-padded one that matches most rows. Such terms search report metadata
// only, so a short search never scans every stored row of the library.
export const MIN_ROW_SEARCH_RUN = 3;
const ROW_SEARCHABLE = new RegExp(`[\\p{L}\\p{N}]{${MIN_ROW_SEARCH_RUN}}`, 'u');

/** True when `q` is specific enough to search inside stored rows. */
export function canSearchRows(q) {
  return ROW_SEARCHABLE.test(String(q ?? ''));
}

/**
 * Search the library. `q` matches title, file name, notes, marketplace and,
 * when canSearchRows(q), the text of any row (so an order id or SKU finds the
 * reports holding it). `rowSearch` in the result says which one ran.
 */
export async function listReports(pool, { q = '', marketplace = '', reportType = '', from = '', to = '', limit = 25, offset = 0 } = {}) {
  const where = [];
  const values = [];
  if (marketplace) where.push(`r.marketplace = $${values.push(marketplace)}`);
  if (reportType) where.push(`r.report_type = $${values.push(reportType)}`);
  if (from) where.push(`COALESCE(r.period_end, r.uploaded_at::date) >= $${values.push(from)}::date`);
  if (to) where.push(`COALESCE(r.period_start, r.uploaded_at::date) <= $${values.push(to)}::date`);
  const rowSearch = Boolean(q) && canSearchRows(q);
  if (q) {
    const p = `$${values.push(`%${escapeLike(q.toLowerCase())}%`)}`;
    const rowMatch = rowSearch
      ? `\n      OR EXISTS (SELECT 1 FROM mp_analysis_report_rows x WHERE x.report_id = r.id AND x.search_text LIKE ${p})`
      : '';
    where.push(`(LOWER(r.title) LIKE ${p} OR LOWER(COALESCE(r.source_filename, '')) LIKE ${p}
      OR LOWER(COALESCE(r.notes, '')) LIKE ${p} OR r.marketplace LIKE ${p}${rowMatch})`);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const countValues = [...values];
  const limitParam = `$${values.push(limit)}`;
  const offsetParam = `$${values.push(offset)}`;
  const [list, count] = await Promise.all([
    pool.query(`SELECT ${LIST_COLUMNS} FROM mp_analysis_reports r ${whereSql}
                ORDER BY r.uploaded_at DESC, r.id DESC LIMIT ${limitParam} OFFSET ${offsetParam}`, values),
    pool.query(`SELECT COUNT(*)::int AS total FROM mp_analysis_reports r ${whereSql}`, countValues),
  ]);
  return { reports: list.rows.map(withNumericId), total: count.rows[0]?.total ?? 0, rowSearch };
}

export async function getReport(pool, id) {
  const { rows } = await pool.query(
    `SELECT id, marketplace, seller_account, report_type, title, source_filename, row_count,
            period_start::text AS period_start, period_end::text AS period_end, uploaded_by, uploaded_at,
            notes, headers, mapping, summary, insights, action_plan
       FROM mp_analysis_reports WHERE id = $1`,
    [id],
  );
  return withNumericId(rows[0]) || null;
}

export async function getReportRows(pool, id, { q = '', limit = 50, offset = 0 } = {}) {
  const values = [id];
  let filter = '';
  if (q) filter = `AND search_text LIKE $${values.push(`%${escapeLike(q.toLowerCase())}%`)}`;
  const countValues = [...values];
  const limitParam = `$${values.push(limit)}`;
  const offsetParam = `$${values.push(offset)}`;
  const [list, count] = await Promise.all([
    pool.query(`SELECT row_no, data FROM mp_analysis_report_rows
                 WHERE report_id = $1 ${filter} ORDER BY row_no LIMIT ${limitParam} OFFSET ${offsetParam}`, values),
    pool.query(`SELECT COUNT(*)::int AS total FROM mp_analysis_report_rows WHERE report_id = $1 ${filter}`, countValues),
  ]);
  return { rows: list.rows, total: count.rows[0]?.total ?? 0 };
}

export async function deleteReport(pool, id) {
  const { rowCount } = await pool.query(`DELETE FROM mp_analysis_reports WHERE id = $1`, [id]);
  return rowCount > 0;
}

/**
 * The latest report of each marketplace × seller account × report type —
 * what the portfolio overview compares — without the stored rows. DISTINCT ON
 * returns one row per group however large the library grows, so a channel
 * whose latest import is old is never cut off by a row cap. The total for
 * "Reports on file" is a separate COUNT(*) (distinctMarketplaces).
 */
export async function reportsForOverview(pool, { marketplace = '' } = {}) {
  const values = [];
  const where = marketplace ? `WHERE marketplace = $${values.push(marketplace)}` : '';
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (marketplace, seller_account, report_type)
            id, marketplace, seller_account, report_type, title, summary, insights, uploaded_at
       FROM mp_analysis_reports ${where}
      ORDER BY marketplace, seller_account, report_type, uploaded_at DESC, id DESC`,
    values,
  );
  return rows.map(withNumericId);
}

export async function distinctMarketplaces(pool) {
  const { rows } = await pool.query(
    `SELECT marketplace, COUNT(*)::int AS reports FROM mp_analysis_reports GROUP BY marketplace ORDER BY marketplace`,
  );
  return rows;
}
