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

/** Apply the schema on one client (inside the caller's transaction). */
export async function applyMarketplaceAnalysisSchema(client) {
  for (const statement of MP_ANALYSIS_DDL) await client.query(statement);
  const { rowCount } = await client.query(`SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm'`);
  if (rowCount) await client.query(MP_ANALYSIS_TRGM_INDEX);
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
 */
export async function saveReport(pool, report) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query(
      `SELECT id FROM mp_analysis_reports
        WHERE marketplace = $1 AND seller_account = $2 AND report_type = $3 AND file_sha256 = $4`,
      [report.marketplace, report.sellerAccount, report.reportType, report.fileSha256],
    );
    if (existing.rowCount) {
      await client.query('ROLLBACK');
      return { id: Number(existing.rows[0].id), duplicateOf: Number(existing.rows[0].id) };
    }
    const { rows } = await client.query(
      `INSERT INTO mp_analysis_reports
         (marketplace, seller_account, report_type, title, source_filename, file_sha256,
          headers, mapping, summary, insights, action_plan, row_count, period_start, period_end,
          notes, uploaded_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10::jsonb,$11::jsonb,$12,$13::date,$14::date,$15,$16)
       RETURNING id`,
      [
        report.marketplace, report.sellerAccount, report.reportType, report.title, report.sourceFilename,
        report.fileSha256, JSON.stringify(report.headers), JSON.stringify(report.mapping),
        JSON.stringify(report.summary), JSON.stringify(report.insights), JSON.stringify(report.actionPlan),
        report.rows.length, report.summary?.periodStart || null, report.summary?.periodEnd || null,
        report.notes || null, report.uploadedBy || null,
      ],
    );
    const id = Number(rows[0].id);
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

/**
 * Search the library. `q` matches title, file name, notes, marketplace and
 * the text of any row (so an order id or SKU finds the reports holding it).
 */
export async function listReports(pool, { q = '', marketplace = '', reportType = '', from = '', to = '', limit = 25, offset = 0 } = {}) {
  const where = [];
  const values = [];
  if (marketplace) where.push(`r.marketplace = $${values.push(marketplace)}`);
  if (reportType) where.push(`r.report_type = $${values.push(reportType)}`);
  if (from) where.push(`COALESCE(r.period_end, r.uploaded_at::date) >= $${values.push(from)}::date`);
  if (to) where.push(`COALESCE(r.period_start, r.uploaded_at::date) <= $${values.push(to)}::date`);
  if (q) {
    const p = `$${values.push(`%${escapeLike(q.toLowerCase())}%`)}`;
    where.push(`(LOWER(r.title) LIKE ${p} OR LOWER(COALESCE(r.source_filename, '')) LIKE ${p}
      OR LOWER(COALESCE(r.notes, '')) LIKE ${p} OR r.marketplace LIKE ${p}
      OR EXISTS (SELECT 1 FROM mp_analysis_report_rows x WHERE x.report_id = r.id AND x.search_text LIKE ${p}))`);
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
  return { reports: list.rows.map(withNumericId), total: count.rows[0]?.total ?? 0 };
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

/** Everything the portfolio overview needs, without the stored rows. */
export async function reportsForOverview(pool, { marketplace = '' } = {}) {
  const values = [];
  const where = marketplace ? `WHERE marketplace = $${values.push(marketplace)}` : '';
  const { rows } = await pool.query(
    `SELECT id, marketplace, report_type, title, summary, insights, uploaded_at
       FROM mp_analysis_reports ${where}
      ORDER BY uploaded_at DESC LIMIT 500`,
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
