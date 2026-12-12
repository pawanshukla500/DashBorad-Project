/**
 * Rate Card routes — config CRUD, versioning, categories, and legacy endpoints.
 *
 * Tables used:
 *   rc_commission, rc_fixed_fee, rc_collection_fee, rc_pick_pack,
 *   rc_reverse_shipping, rc_franchise_fee, rate_card_versions
 */
import express from 'express';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { getPool, isDbConfigured } from '../db/index.js';
import { normalizeCategory, normalizeMarketplaceCategory, clearRateCardCache } from '../services/rateCard.js';
import { getFlipkartVerticals } from '../services/flipkartRateCardExtractor.js';
import { normalizeSqlDate } from '../utils/dateNormalizer.js';
import { optionalNumber } from '../utils/valueParsers.js';
import { forEachDbBatch } from '../utils/dbBatch.js';
import { checkRateRow } from '../utils/rateCardRowChecks.js';
import { getRealTimeBrandFsnSamples } from '../services/brandRateCardService.js';
import { generateBrandwiseRateCardExcel, DEFAULT_EXCEL_PATH } from '../services/brandwiseExcelExport.js';
import { compareScrapedRatesWithActive } from '../services/rateCardCanonicalEngine.js';
import { resolveRateCardEffectiveDate } from '../utils/rateCardDate.js';
import {
  getLastValidatedExtraction,
  saveRateCardExtraction,
  compileDailyValidationReport,
  validateExtractionCompleteness,
  compareWithPreviousExtraction,
  detectExtractionAnomalies,
  parseRateNumber
} from '../services/rateCardDailyValidation.js';
import { alertMissedExtractions, dispatchRateCardAlerts, sendAdminRateCardAlert, sweepExtractionAlerts } from '../services/rateCardAlerts.js';
import { alertPendingFeeSignals, acknowledgeFeeSignal, listFeeSignals } from '../services/feeSignals.js';
import { approveRateCardExtraction, listExtractionRuns, processRateCardExtraction, rejectRateCardExtraction } from '../services/rateCardExtractionPipeline.js';
import { rollbackPublishedVersion } from '../services/rateCardRollback.js';
import { reportCacheMiddleware } from '../services/reportCache.js';

const router = express.Router();

// The fee summary scans every settlement source (~1 M Amazon lines included)
// and timed out under load; cache it with the other reports. Rate-card writes
// invalidate the cache through the mutation hook in routes/index.js.
router.use(reportCacheMiddleware(req => req.path === '/fee-summary'));
const RATE_CARD_PUBLISH_LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtext('rate_card_publish_lock'))";

async function withRateCardPublishLock(pool, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(RATE_CARD_PUBLISH_LOCK_SQL);
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// ── Table mapping ────────────────────────────────────────────────────────────
const TABLE_MAP = {
  commission:      'rc_commission',
  fixed_fee:       'rc_fixed_fee',
  collection_fee:  'rc_collection_fee',
  pick_pack:       'rc_pick_pack',
  reverse_shipping:'rc_reverse_shipping',
  franchise_fee:   'rc_franchise_fee',
};
const DEFAULT_SELLER_ACCOUNT_SQL = "COALESCE(NULLIF(TRIM(seller_account), ''), 'default')";

// Columns that vary per table (beyond id, category, start_date, end_date, marketplace, seller_account, updated_at)
const TABLE_EXTRA_COLUMNS = {
  commission:      ['brand_name', 'price_min', 'price_max', 'rate'],
  fixed_fee:       ['fulfilment_type', 'price_min', 'price_max', 'rate'],
  collection_fee:  ['fulfilment_type', 'price_min', 'price_max', 'prepaid', 'postpaid', 'prepaid_type', 'postpaid_type'],
  pick_pack:       ['fulfilment_type', 'price_min', 'price_max', 'rate'],
  reverse_shipping:['price_min', 'price_max', 'weight_slab', 'local_fee', 'zonal_fee', 'national_fee'],
  franchise_fee:   ['brand_name', 'price_min', 'price_max', 'rate'],
};

// Column defaults of the rc_* tables for numeric cells left blank in a save.
// `rate` is not here: a blank rate is rejected instead.
// null counts as blank: the screenshot parser returns price_max null for "no
// upper limit", and a stored NULL price_max reads as 0 in the fee engine, so
// the slab never matched an order.
const NUMERIC_BLANK_DEFAULTS = {
  price_min: 0,
  price_max: 999999,
  prepaid: 0,
  postpaid: 0,
  local_fee: 0,
  zonal_fee: 0,
  national_fee: 0,
};

function columnValue(col, value) {
  if (col in NUMERIC_BLANK_DEFAULTS && (value == null || (typeof value === 'string' && value.trim() === ''))) {
    return NUMERIC_BLANK_DEFAULTS[col];
  }
  return value ?? null;
}

// rate is NOT NULL, so a blank rate is an error rather than a silent 0 (or a
// 500 from PostgreSQL). A partial update may leave rate out altogether.
function blankRateError(type, row, { partial = false } = {}) {
  if (!TABLE_EXTRA_COLUMNS[type]?.includes('rate')) return null;
  const rate = row?.rate;
  if (partial && rate === undefined) return null;
  return rate === undefined || rate === null || String(rate).trim() === '' ? 'rate is required' : null;
}

function resolveTable(type) {
  const table = Object.hasOwn(TABLE_MAP, type) ? TABLE_MAP[type] : undefined;
  if (!table) throw Object.assign(new Error(`Unknown rate card type: ${type}`), { status: 400 });
  return table;
}

// ── Input validation helpers ─────────────────────────────────────────────────
// Per-row range checks (errors and warnings) live in utils/rateCardRowChecks.js.

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

// A rate-period date from the request: null when blank, otherwise a real
// calendar date in YYYY-MM-DD (anything else used to reach PostgreSQL and
// fail the save with a 500).
function periodDate(value, label) {
  if (value === undefined || value === null || value === '') return null;
  const text = String(value).trim();
  const parsed = ISO_DATE.test(text) ? new Date(`${text}T00:00:00Z`) : null;
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) {
    throw Object.assign(new Error(`${label} must be a date in YYYY-MM-DD format`), { status: 400 });
  }
  return text;
}

// The day before an ISO date — where an auto-closed period ends.
export function dayBefore(isoDate) {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

function firstDefined(object, ...keys) {
  for (const key of keys) {
    if (object[key] !== undefined && object[key] !== null && object[key] !== '') return object[key];
  }
  return undefined;
}

function requiredNonNegativeNumber(value, label) {
  const parsed = optionalNumber(value);
  if (parsed == null || parsed < 0) throw new Error(`${label} must be a number`);
  return parsed;
}

function optionalNonNegativeNumber(value, label) {
  if (value === undefined || value === null || value === '') return null;
  return requiredNonNegativeNumber(value, label);
}

function normalizeFulfilmentType(value) {
  const normalized = String(value || 'NON_FBF').trim().toUpperCase().replace(/[\s-]+/g, '_');
  return normalized || 'NON_FBF';
}

// Pure parser used by spreadsheet/config workflows before they issue an SQL
// write. It rejects malformed monetary values rather than silently turning
// them into zero-rate rules.
export function parseRateCardRow(type, row) {
  resolveTable(type);
  const category = normalizeCategory(firstDefined(row, 'category', 'Category') || 'ALL');
  const marketplace = String(firstDefined(row, 'marketplace', 'Marketplace') || 'flipkart').trim().toLowerCase();
  const sellerAccount = String(firstDefined(row, 'seller_account', 'sellerAccount') || 'default').trim();
  const startRaw = firstDefined(row, 'start_date', 'startDate');
  const endRaw = firstDefined(row, 'end_date', 'endDate');
  const startDate = startRaw == null ? null : normalizeSqlDate(startRaw);
  const endDate = endRaw == null ? null : normalizeSqlDate(endRaw);
  if (startRaw != null && !startDate) throw new Error('Start date must be a valid date');
  if (endRaw != null && !endDate) throw new Error('End date must be a valid date');

  const priceMin = optionalNonNegativeNumber(firstDefined(row, 'price_min', 'priceMin'), 'Order-value "From"');
  const priceMax = optionalNonNegativeNumber(firstDefined(row, 'price_max', 'priceMax'), 'Order-value "To"');
  if (priceMin != null && priceMax != null && priceMax <= priceMin) {
    throw new Error('Order-value "To" must be greater than "From"');
  }

  const base = [category, marketplace, sellerAccount, startDate, endDate];
  if (type === 'collection_fee') {
    return [
      ...base,
      normalizeFulfilmentType(firstDefined(row, 'fulfilment_type', 'fulfilmentType')),
      priceMin, priceMax,
      optionalNonNegativeNumber(row.prepaid, 'Prepaid fee'),
      optionalNonNegativeNumber(row.postpaid, 'Postpaid fee'),
      String(row.prepaid_type || 'flat').toLowerCase(),
      String(row.postpaid_type || 'flat').toLowerCase(),
    ];
  }
  if (type === 'reverse_shipping') {
    const weight = optionalNumber(firstDefined(row, 'weight_slab', 'weightSlab'));
    if (weight == null || weight <= 0) throw new Error('Weight slab must be a positive number');
    return [
      ...base, priceMin, priceMax, weight,
      optionalNonNegativeNumber(firstDefined(row, 'local_fee', 'localFee'), 'Local fee'),
      optionalNonNegativeNumber(firstDefined(row, 'zonal_fee', 'zonalFee'), 'Zonal fee'),
      optionalNonNegativeNumber(firstDefined(row, 'national_fee', 'nationalFee'), 'National fee'),
    ];
  }
  const rateLabel = type === 'commission' ? 'Commission rate' : 'Rate';
  const rate = requiredNonNegativeNumber(row.rate, rateLabel);
  if (type === 'commission' || type === 'franchise_fee') {
    return [...base, String(firstDefined(row, 'brand_name', 'brandName') || ''), priceMin, priceMax, rate];
  }
  return [...base, normalizeFulfilmentType(firstDefined(row, 'fulfilment_type', 'fulfilmentType')), priceMin, priceMax, rate];
}

export function resolveMarketplaceAndAccount(rawMarketplace, rawSellerAccount) {
  let marketplace = String(rawMarketplace || 'flipkart').trim().toLowerCase();
  let sellerAccount = String(rawSellerAccount || 'default').trim() || 'default';
  if (marketplace === 'myntra_vb') {
    marketplace = 'myntra';
    sellerAccount = 'myntra_vb';
  } else if (marketplace === 'myntra_ej') {
    marketplace = 'myntra';
    sellerAccount = 'myntra_ej';
  } else if (marketplace === 'myntra' && (!sellerAccount || sellerAccount === 'default')) {
    sellerAccount = 'myntra_vb';
  }
  return { marketplace, sellerAccount };
}

export function parseRcEntryOrdersQuery(query = {}) {
  const rcIdText = String(query.rc_id || '').trim();
  if (!/^[1-9]\d*$/.test(rcIdText)) throw new Error('rc_id must be a positive whole number');
  const resolved = resolveMarketplaceAndAccount(query.marketplace, query.seller_account);
  const marketplace = resolved.marketplace;
  const sellerAccount = resolved.sellerAccount;
  if (!/^[a-z0-9_-]+$/.test(marketplace)) throw new Error('Marketplace may contain only letters, numbers, underscores, and hyphens');
  const feeType = String(query.fee_type || 'commission').trim().toLowerCase();
  resolveTable(feeType);
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const pageSize = Math.min(200, Math.max(1, Number.parseInt(query.pageSize, 10) || 50));
  return { feeType, rcId: Number(rcIdText), marketplace, sellerAccount, page, pageSize };
}

// ── FIXED-ROUTE HANDLERS (must come BEFORE parameterized routes) ────────────

// Starter-sheet columns per fee type. `type` defaults to commission so older
// callers keep working; unknown types are a 400 via resolveTable.
export const TEMPLATE_COLUMNS = {
  commission: row => ({
    Marketplace: row.marketplace, Category: row.category, Brand: row.brand || 'ANY',
    'Sample SKU (FSN)': row.sample_sku || '', 'Min Price': 0, 'Max Price': 99999, 'Commission Rate (%)': '',
  }),
  fixed_fee: row => ({
    Marketplace: row.marketplace, Category: row.category, 'Seller Tier': 'All',
    'Sample SKU (FSN)': row.sample_sku || '', 'Min Price': 0, 'Max Price': 99999, 'Fee (₹)': '',
  }),
  collection_fee: row => ({
    Marketplace: row.marketplace, Category: row.category, Fulfilment: 'ALL',
    'Sample SKU (FSN)': row.sample_sku || '', 'Min Price': 0, 'Max Price': 99999,
    Prepaid: '', 'Prepaid Type': '%', Postpaid: '', 'Postpaid Type': '%',
  }),
  pick_pack: row => ({
    Marketplace: row.marketplace, Category: row.category, 'Fulfilment Type': 'ALL',
    'Sample SKU (FSN)': row.sample_sku || '', 'Min Price': 0, 'Max Price': 99999, 'Fee (₹)': '',
  }),
  reverse_shipping: row => ({
    Marketplace: row.marketplace, Category: row.category,
    'Sample SKU (FSN)': row.sample_sku || '', 'Min Price': 0, 'Max Price': 99999, 'Weight Slab': '0-0.5kg',
    'Local (₹)': '', 'Zonal (₹)': '', 'National (₹)': '',
  }),
  franchise_fee: row => ({
    Marketplace: row.marketplace, Category: row.category, Brand: row.brand || 'ANY',
    'Sample SKU (FSN)': row.sample_sku || '', 'Min Price': 0, 'Max Price': 99999, 'Fee (₹)': '',
  }),
};

// GET /api/rate-card/config/template?type=<fee_type> — download Excel template
router.get('/config/template', async (req, res) => {
  try {
    if (!(await isDbConfigured())) return res.status(503).json({ error: 'DB not configured' });
    const pool = getPool();
    const feeType = String(req.query.type || 'commission');
    resolveTable(feeType);
    const { marketplace, sellerAccount } = resolveMarketplaceAndAccount(req.query.marketplace, req.query.seller_account);

    const { rows } = await pool.query(`
      SELECT 
        COALESCE(marketplace, 'flipkart') as marketplace, 
        category, 
        brand,
        MAX(CASE WHEN COALESCE(marketplace, 'flipkart') = 'flipkart' THEN COALESCE(fsn, sku) ELSE sku END) as sample_sku 
      FROM orders 
      WHERE category IS NOT NULL AND category != '' 
        AND COALESCE(marketplace, 'flipkart') = $1
      GROUP BY COALESCE(marketplace, 'flipkart'), category, brand
      ORDER BY category, brand
    `, [marketplace]);

    const toTemplateRow = TEMPLATE_COLUMNS[feeType];
    const data = rows.map(toTemplateRow);

    if (data.length === 0) {
      data.push(toTemplateRow({
        marketplace, category: 'Example Category', brand: null, sample_sku: 'SKU123',
      }));
    }
    
    const XLSXLIB = await import('xlsx');
    const ws = XLSXLIB.utils.json_to_sheet(data);
    const wb = XLSXLIB.utils.book_new();
    XLSXLIB.utils.book_append_sheet(wb, ws, 'Template');
    const buffer = XLSXLIB.write(wb, { type: 'buffer', bookType: 'xlsx' });
    
    res.setHeader('Content-Disposition', `attachment; filename="RateCard_${feeType}_Template.xlsx"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);
  } catch (err) {
    console.error('[rate-card/template]', err);
    res.status(err.status || 500).json({ error: err.message });
  }
});

/**
 * Per-category commission brand gaps for the Rate Cards coverage panel.
 * `soldRows`: distinct (category, brand_name) sold in orders for the account.
 * `coveredRows`: distinct (category, brand_name) with an active brand-specific
 * commission row. A sold brand is a gap for a category when it has no active
 * brand row there (the category is already known to lack a generic row —
 * that is why the panel lists it).
 */
export function computeCommissionBrandGaps({ soldRows = [], coveredRows = [], categories = [], marketplace } = {}) {
  const brandsByCat = rows => {
    const byCat = new Map();
    for (const r of rows) {
      if (!r.brand_name) continue;
      const cat = normalizeMarketplaceCategory(r.category, marketplace);
      if (!byCat.has(cat)) byCat.set(cat, new Set());
      byCat.get(cat).add(r.brand_name);
    }
    return byCat;
  };
  const coveredByCat = brandsByCat(coveredRows);
  const soldByCat = brandsByCat(soldRows);
  const gaps = {};
  for (const cat of categories) {
    const covered = coveredByCat.get(cat);
    const missing = [...(soldByCat.get(cat) || [])].filter(b => !covered?.has(b)).sort();
    if (missing.length) gaps[cat] = missing;
  }
  return gaps;
}

// GET /api/rate-card/config/categories — distinct categories for a marketplace
// Supports ?includeBrands=true to also return brand-level categories
router.get('/config/categories', async (req, res) => {
  if (!(await isDbConfigured())) return res.json({ categories: [] });
  try {
    const { marketplace, sellerAccount } = resolveMarketplaceAndAccount(req.query.marketplace, req.query.seller_account);
    const includeBrands = req.query.includeBrands === 'true';
    const pool = getPool();

    // Collect categories from all rate card tables
    const results = await Promise.all(
      Object.values(TABLE_MAP).map(table =>
        pool.query(
          `SELECT DISTINCT category FROM ${table} WHERE marketplace = $1 AND ${DEFAULT_SELLER_ACCOUNT_SQL} = $2`,
          [marketplace, sellerAccount],
        ).catch(() => ({ rows: [] })),
      ),
    );
    const cats = new Set();
    for (const { rows } of results) {
      for (const r of rows) cats.add(normalizeMarketplaceCategory(r.category, marketplace));
    }

    // Also pull categories from orders for this marketplace & account
    try {
      const orderCond = `marketplace = $1 AND ${DEFAULT_SELLER_ACCOUNT_SQL} = $2`;
      const orderParams = [marketplace, sellerAccount];
      const { rows: orderCats } = await pool.query(
        `SELECT DISTINCT COALESCE(vb_export_category, category) AS category FROM orders WHERE ${orderCond} AND COALESCE(vb_export_category, category) IS NOT NULL AND COALESCE(vb_export_category, category) != ''`,
        orderParams,
      );
      for (const r of orderCats) cats.add(normalizeMarketplaceCategory(r.category, marketplace));
    } catch { /* ignore */ }

    const categories = [...cats].sort();

    // If includeBrands, also return brand categories from commission table
    if (includeBrands) {
      try {
        const { rows: brandRows } = await pool.query(
          `SELECT DISTINCT brand_name FROM rc_commission 
           WHERE marketplace = $1 AND ${DEFAULT_SELLER_ACCOUNT_SQL} = $2 AND brand_name IS NOT NULL AND brand_name != ''`,
          [marketplace, sellerAccount],
        );
        const brands = brandRows.map(r => r.brand_name).filter(Boolean).sort();

        // Brand gaps per category: brands sold in orders for the category
        // with no active brand-specific commission row. The coverage panel
        // reads brandGaps[category]; a flat brand list cannot answer it.
        const [{ rows: soldRows }, { rows: coveredRows }] = await Promise.all([
          pool.query(
            `SELECT DISTINCT COALESCE(vb_export_category, category) AS category, brand_name
             FROM orders
             WHERE ${orderCond} AND brand_name IS NOT NULL AND brand_name != ''`,
            orderParams,
          ),
          pool.query(
            `SELECT DISTINCT category, brand_name FROM rc_commission
             WHERE marketplace = $1 AND ${DEFAULT_SELLER_ACCOUNT_SQL} = $2
               AND brand_name IS NOT NULL AND brand_name != ''
               AND (start_date IS NULL OR start_date <= CURRENT_DATE)
               AND (end_date IS NULL OR end_date >= CURRENT_DATE)`,
            [marketplace, sellerAccount],
          ),
        ]);
        const brandGaps = computeCommissionBrandGaps({ soldRows, coveredRows, categories, marketplace });
        return res.json({ categories, brands, brandGaps });
      } catch { /* ignore */ }
    }

    res.json({ categories });
  } catch (e) {
    console.error('[rate-card/categories]', e);
    res.status(500).json({ error: e.message });
  }
});

// GET /api/rate-card/config-status — summary for Payment Reconciliation page
router.get('/config-status', async (req, res) => {
  if (!(await isDbConfigured())) return res.json({ configured: false });
  try {
    const { marketplace, sellerAccount } = resolveMarketplaceAndAccount(req.query.marketplace, req.query.seller_account);
    const pool = getPool();
    const results = await Promise.all(
      Object.entries(TABLE_MAP).map(async ([type, table]) => {
        const { rows } = await pool.query(
          `SELECT COUNT(*) AS cnt FROM ${table} WHERE marketplace = $1 AND ${DEFAULT_SELLER_ACCOUNT_SQL} = $2`,
          [marketplace, sellerAccount],
        );
        return { type, count: Number(rows[0]?.cnt || 0) };
      }),
    );
    const total = results.reduce((s, r) => s + r.count, 0);
    res.json({
      configured: total > 0,
      marketplace,
      seller_account: sellerAccount,
      types: Object.fromEntries(results.map(r => [r.type, r.count])),
      totalRows: total,
    });
  } catch (e) {
    console.error('[rate-card/config-status]', e);
    res.status(500).json({ error: e.message });
  }
});

// POST /api/rate-card/config/seed — seed from legacy Excel workbook
router.post('/config/seed', async (req, res) => {
  if (!(await isDbConfigured())) return res.status(503).json({ error: 'Database not configured' });
  try {
    // The service exports seedRateCardToDb; the old name was undefined, so
    // every seed request failed with "seedRateCard is not a function".
    const { seedRateCardToDb } = await import('../services/rateCard.js');
    const result = await seedRateCardToDb();
    res.json({ ok: true, ...result });
  } catch (e) {
    console.error('[rate-card/seed]', e);
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ── PARAMETERIZED CONFIG ROUTES ─────────────────────────────────────────────

router.get('/config/:type', async (req, res) => {
  if (!(await isDbConfigured())) return res.json({ rows: [] });
  try {
    const table = resolveTable(req.params.type);
    const { marketplace, sellerAccount } = resolveMarketplaceAndAccount(req.query.marketplace, req.query.seller_account);
    const pool = getPool();
    const activeOnly = req.query.active_only === 'true';
    const activeDate = activeOnly ? resolveRateCardEffectiveDate(req.query.active_date) : null;
    const activePeriodFilter = activeOnly
      ? `AND (start_date IS NULL OR start_date <= $3::date)
         AND (end_date IS NULL OR end_date >= $3::date)`
      : '';
    // Desktop extraction follows the same default-rate fallback used by fee
    // calculations. Keep ordinary configuration reads account-exact unless
    // the worker explicitly requests inherited defaults.
    const includeDefaults = req.query.include_defaults === 'true' && sellerAccount !== 'default';
    const sellerAccountFilter = includeDefaults
      ? `(${DEFAULT_SELLER_ACCOUNT_SQL} = $2 OR ${DEFAULT_SELLER_ACCOUNT_SQL} = 'default')`
      : `${DEFAULT_SELLER_ACCOUNT_SQL} = $2`;
    const { rows } = await pool.query(
      `SELECT id, category, TO_CHAR(start_date,'YYYY-MM-DD') AS start_date, TO_CHAR(end_date,'YYYY-MM-DD') AS end_date,
              marketplace, seller_account, ${TABLE_EXTRA_COLUMNS[req.params.type].join(', ')}
       FROM ${table}
       WHERE marketplace = $1 AND ${sellerAccountFilter} ${activePeriodFilter}
       ORDER BY category, ${TABLE_EXTRA_COLUMNS[req.params.type].includes('brand_name') ? "NULLIF(brand_name,'') NULLS LAST, " : ""} price_min ${TABLE_EXTRA_COLUMNS[req.params.type].includes('weight_slab') ? ", weight_slab" : ""}`,
      activeOnly ? [marketplace, sellerAccount, activeDate] : [marketplace, sellerAccount],
    );
    // Legacy rows can contain display aliases (for example "salwar suit").
    // The desktop worker matches configured categories to the FSN catalog, so
    // return the same canonical category key used by rate-card calculations.
    res.json({ rows: rows.map(row => ({ ...row, category: normalizeMarketplaceCategory(row.category, marketplace) })) });
  } catch (e) {
    console.error('[rate-card/config]', e);
    res.status(e.status || 500).json({ error: e.message });
  }
});

// POST /api/rate-card/config/:type — add a single row
router.post('/config/:type', async (req, res) => {
  if (!(await isDbConfigured())) return res.status(503).json({ error: 'Database not configured' });
  try {
    const type = req.params.type;
    const table = resolveTable(type);
    const pool = getPool();

    const { errors, warnings, row: body } = checkRateRow(type, req.body);
    const rateError = blankRateError(type, body);
    if (rateError) errors.push(rateError);
    if (errors.length) return res.status(400).json({ error: errors.join('; ') });

    const { marketplace, sellerAccount } = resolveMarketplaceAndAccount(body.marketplace, body.seller_account);

    // Build INSERT dynamically based on table
    const extraCols = TABLE_EXTRA_COLUMNS[type];
    const allCols = ['category', 'start_date', 'end_date', 'marketplace', 'seller_account', ...extraCols];
    const values = [
      body.category || 'ALL',
      body.start_date || null,
      body.end_date || null,
      marketplace,
      sellerAccount,
      ...extraCols.map(col => columnValue(col, body[col])),
    ];
    const placeholders = allCols.map((_, i) => `$${i + 1}`);

    const { rows } = await withRateCardPublishLock(pool, client => client.query(
      `INSERT INTO ${table} (${allCols.join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING *`,
      values,
    ));
    clearRateCardCache();
    res.json({ ok: true, row: rows[0], warnings });
  } catch (e) {
    console.error('[rate-card/config POST]', e);
    res.status(e.status || 500).json({ error: e.message });
  }
});

// PUT /api/rate-card/config/:type/:id — update a row
router.put('/config/:type/:id', async (req, res) => {
  if (!(await isDbConfigured())) return res.status(503).json({ error: 'Database not configured' });
  try {
    const type = req.params.type;
    const table = resolveTable(type);
    const pool = getPool();

    const { errors, warnings, row: body } = checkRateRow(type, req.body);
    const rateError = blankRateError(type, body, { partial: true });
    if (rateError) errors.push(rateError);
    if (errors.length) return res.status(400).json({ error: errors.join('; ') });

    const extraCols = TABLE_EXTRA_COLUMNS[type];

    // Build SET clause for only provided fields
    const updates = [];
    const values = [];
    let idx = 1;
    const fields = ['category', 'start_date', 'end_date', ...extraCols];
    for (const col of fields) {
      if (body[col] !== undefined) {
        updates.push(`${col} = $${idx++}`);
        values.push(columnValue(col, body[col]));
      }
    }
    updates.push(`updated_at = NOW()`);
    values.push(req.params.id);

    const { rows } = await withRateCardPublishLock(pool, client => client.query(
      `UPDATE ${table} SET ${updates.join(', ')} WHERE id = $${idx} RETURNING *`,
      values,
    ));
    clearRateCardCache();
    res.json({ ok: true, row: rows[0] || null, warnings });
  } catch (e) {
    console.error('[rate-card/config PUT]', e);
    res.status(e.status || 500).json({ error: e.message });
  }
});

// DELETE /api/rate-card/config/:type/:id — delete a row
router.delete('/config/:type/:id', async (req, res) => {
  if (!(await isDbConfigured())) return res.status(503).json({ error: 'Database not configured' });
  try {
    const table = resolveTable(req.params.type);
    const pool = getPool();
    await withRateCardPublishLock(pool, client => client.query(`DELETE FROM ${table} WHERE id = $1`, [req.params.id]));
    clearRateCardCache();
    res.json({ ok: true });
  } catch (e) {
    console.error('[rate-card/config DELETE]', e);
    res.status(e.status || 500).json({ error: e.message });
  }
});

// POST /api/rate-card/config/:type/save-period — batch upsert an entire rate period
router.post('/config/:type/save-period', async (req, res) => {
  if (!(await isDbConfigured())) return res.status(503).json({ error: 'Database not configured' });
  try {
    const type = req.params.type;
    const table = resolveTable(type);
    const pool = getPool();
    const resolved = resolveMarketplaceAndAccount(req.body.marketplace, req.body.seller_account);
    const marketplace = resolved.marketplace;
    const seller_account = resolved.sellerAccount;
    const { rows: slabRows, category, replaceIds } = req.body;
    const start_date = periodDate(req.body.start_date, 'start_date');
    const end_date = periodDate(req.body.end_date, 'end_date');
    // "Auto-close current active rate": a new open-ended period ends every
    // earlier period of the same category that is still running on its start
    // date, on the day before. Otherwise both stayed active and the Rate Card
    // page kept showing (and fee lookups could keep using) the old rates.
    const autoClose = req.body.auto_close === true && Boolean(start_date) && !end_date;

    if (!Array.isArray(slabRows) || !slabRows.length) {
      return res.status(400).json({ error: 'No rate rows provided' });
    }

    // Validate dates server-side too — defence-in-depth so a UI bypass can't
    // poison the table with inverted ranges.
    if (start_date && end_date && end_date < start_date) {
      return res.status(400).json({ error: 'end_date must be on or after start_date' });
    }

    // Validate all rows. Warnings (implausible but storable values) are
    // returned with the result rather than blocking the save.
    const checkedRows = [];
    const rowWarnings = [];
    for (let i = 0; i < slabRows.length; i++) {
      const { errors, warnings, row } = checkRateRow(type, slabRows[i]);
      // A blank rate reached PostgreSQL as '' and failed the whole save with
      // "invalid input syntax for type numeric" (HTTP 500).
      const rateError = blankRateError(type, slabRows[i]);
      if (rateError) errors.push(rateError);
      if (errors.length) {
        return res.status(400).json({ error: `Row ${i + 1}: ${errors.join('; ')}` });
      }
      if (warnings.length) rowWarnings.push({ row: i + 1, warnings });
      checkedRows.push(row);
    }

    // Rate-card ids are BIGINT and, for rows migrated from CockroachDB, larger
    // than JavaScript numbers hold exactly (~1.2e18). Number() rounded them, so
    // an edit targeted non-existent ids, and the ::int[] cast then overflowed:
    // every edit of such a period failed. Keep ids as exact decimal strings.
    let idList = null;
    if (Array.isArray(replaceIds)) {
      idList = replaceIds.map(id => String(id ?? '').trim());
      if (idList.some(id => !/^[1-9]\d{0,18}$/.test(id))) {
        return res.status(400).json({ error: 'replaceIds must contain rate-card row ids' });
      }
    }

    // Start transaction: delete existing period, then insert new rows
    const normalizedCategory = normalizeCategory(category) || String(category || 'ALL').trim();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Serialize every mutation with reviewed desktop publications so a
      // manual save cannot change rows between fingerprint review and publish.
      await client.query(RATE_CARD_PUBLISH_LOCK_SQL);
      // One save per (fee type, marketplace, account, category) at a time:
      // two concurrent saves would otherwise each miss the other's new
      // period and both stay open.
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext($1))`,
        [`rate-period:${table}:${marketplace}:${seller_account}:${normalizedCategory}`],
      );

      // Two delete paths:
      //  (a) replaceIds — surgical IN-list delete. Use this for edit mode so
      //      we only touch the exact rows the user was editing.
      //  (b) fallback — match by category + date triple. Use for new periods
      //      and for edits where the page didn't track IDs.
      let deleted = null;
      if (idList && idList.length > 0) {
        const removed = await client.query(
          `DELETE FROM ${table} WHERE id = ANY($1::bigint[])`,
          [idList],
        );
        deleted = removed.rowCount;
      } else {
        await client.query(
          `DELETE FROM ${table}
            WHERE (category = $1 OR LOWER(TRIM(category)) = LOWER(TRIM($1)) OR category = $6 OR LOWER(TRIM(category)) = LOWER(TRIM($6)))
              AND marketplace = $2
              AND (seller_account = $3 OR ($3 = 'default' AND (seller_account IS NULL OR seller_account = '')))
              AND start_date IS NOT DISTINCT FROM $4
              AND end_date IS NOT DISTINCT FROM $5`,
          [category || 'ALL', marketplace, seller_account, start_date || null, end_date || null, normalizedCategory],
        );
      }

      let closed = null;
      if (autoClose) {
        const closeOn = dayBefore(start_date);

        // Find all earlier open or overlapping periods for this category
        const { rows: openPeriods } = await client.query(
          `SELECT DISTINCT TO_CHAR(start_date, 'YYYY-MM-DD') AS start_date
             FROM ${table}
            WHERE (category = $1 OR LOWER(TRIM(category)) = LOWER(TRIM($1)) OR category = $5 OR LOWER(TRIM(category)) = LOWER(TRIM($5)))
              AND marketplace = $2
              AND (seller_account = $3 OR ($3 = 'default' AND (seller_account IS NULL OR seller_account = '')))
              AND (start_date IS NULL OR start_date < $4::date)
              AND (end_date IS NULL OR end_date >= $4::date)
            ORDER BY start_date ASC NULLS FIRST`,
          [category || 'ALL', marketplace, seller_account, start_date, normalizedCategory],
        );

        let totalClosedRows = 0;
        const closedStarts = [];

        for (let idx = 0; idx < openPeriods.length; idx++) {
          const currentStart = openPeriods[idx].start_date;
          // If there is a subsequent open period before new start_date, end the day before that subsequent period starts.
          // Otherwise, end on closeOn (the day before new rate starts).
          const nextStart = idx + 1 < openPeriods.length ? openPeriods[idx + 1].start_date : null;
          let targetEnd = closeOn;
          if (nextStart) {
            const nextClose = dayBefore(nextStart);
            if (!currentStart || nextClose >= currentStart) {
              targetEnd = nextClose;
            }
          }

          const startCond = currentStart ? `start_date = $4::date` : `start_date IS NULL`;
          const updateParams = [category || 'ALL', marketplace, seller_account, ...(currentStart ? [currentStart] : []), targetEnd, normalizedCategory];
          const targetParamIdx = currentStart ? 5 : 4;
          const normParamIdx = currentStart ? 6 : 5;

          const res = await client.query(
            `UPDATE ${table}
                SET end_date = $${targetParamIdx}::date, updated_at = NOW()
              WHERE (category = $1 OR LOWER(TRIM(category)) = LOWER(TRIM($1)) OR category = $${normParamIdx} OR LOWER(TRIM(category)) = LOWER(TRIM($${normParamIdx})))
                AND marketplace = $2
                AND (seller_account = $3 OR ($3 = 'default' AND (seller_account IS NULL OR seller_account = '')))
                AND ${startCond}
                AND (end_date IS NULL OR end_date >= $${targetParamIdx}::date)`,
            updateParams,
          );

          if (res.rowCount > 0) {
            totalClosedRows += res.rowCount;
            if (currentStart) closedStarts.push(currentStart);
          }
        }

        closed = {
          rows: totalClosedRows,
          end_date: closeOn,
          period_starts: [...new Set(closedStarts)],
        };
      }

      const extraCols = TABLE_EXTRA_COLUMNS[type];
      const allCols = ['category', 'start_date', 'end_date', 'marketplace', 'seller_account', ...extraCols];

      // Batch insert using forEachDbBatch to stay under PostgreSQL's 65,535
      // parameter limit when a rate period has many slabs.
      // A blank numeric cell reached PostgreSQL as '' ("invalid input syntax
      // for type numeric", HTTP 500). It now takes the column's default, as if
      // the cell had been omitted. Text cells are unchanged.
      const slabData = checkedRows.map(slab => [
        slab.category || normalizedCategory || category || 'ALL',
        start_date || null,
        end_date || null,
        marketplace,
        seller_account,
        ...extraCols.map(col => columnValue(col, slab[col])),
      ]);

      await forEachDbBatch(slabData, allCols.length, async batch => {
        const valueSets = [];
        const allValues = [];
        let paramIdx = 1;
        for (const vals of batch) {
          const placeholders = allCols.map(() => `$${paramIdx++}`);
          valueSets.push(`(${placeholders.join(', ')})`);
          allValues.push(...vals);
        }
        await client.query(
          `INSERT INTO ${table} (${allCols.join(', ')}) VALUES ${valueSets.join(', ')}`,
          allValues,
        );
      });

      await client.query('COMMIT');
      clearRateCardCache();
      // Report the rows actually removed, not the number of ids requested.
      res.json({ ok: true, inserted: slabRows.length, deleted, closed, rowWarnings });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  } catch (e) {
    console.error('[rate-card/save-period]', e);
    res.status(e.status || 500).json({ error: e.message });
  }
});

// POST /api/rate-card/config/:type/auto-close-superseded — resolve all overlapping periods for this marketplace & account
router.post('/config/:type/auto-close-superseded', async (req, res) => {
  if (!(await isDbConfigured())) return res.status(503).json({ error: 'Database not configured' });
  try {
    const table = resolveTable(req.params.type);
    const { marketplace, sellerAccount } = resolveMarketplaceAndAccount(req.body.marketplace, req.body.seller_account);
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Read the period set only after acquiring the same lock as publication;
      // otherwise a concurrent insert could be absent from this closure pass.
      await client.query(RATE_CARD_PUBLISH_LOCK_SQL);

      const { rows: periods } = await client.query(
        `SELECT category, TO_CHAR(start_date, 'YYYY-MM-DD') AS start_date, TO_CHAR(end_date, 'YYYY-MM-DD') AS end_date, COUNT(*) as cnt
           FROM ${table}
          WHERE marketplace = $1
            AND (seller_account = $2 OR ($2 = 'default' AND (seller_account IS NULL OR seller_account = '')))
          GROUP BY category, start_date, end_date
          ORDER BY category, start_date ASC NULLS FIRST`,
        [marketplace, sellerAccount],
      );

      const byCategory = {};
      for (const p of periods) {
        const cat = p.category;
        if (!byCategory[cat]) byCategory[cat] = [];
        byCategory[cat].push(p);
      }

      let closedCount = 0;
      const resolved = [];
      for (const [cat, catPeriods] of Object.entries(byCategory)) {
        for (let i = 0; i < catPeriods.length - 1; i++) {
          const cur = catPeriods[i];
          const next = catPeriods[i + 1];
          if (next.start_date) {
            const idealEnd = dayBefore(next.start_date);
            if (!cur.end_date || cur.end_date > idealEnd) {
              if (!cur.start_date || idealEnd >= cur.start_date) {
                const startCond = cur.start_date ? `start_date = $3::date` : `start_date IS NULL`;
                const endCond = cur.end_date ? `end_date = $4::date` : `end_date IS NULL`;
                const params = [cat, marketplace, ...(cur.start_date ? [cur.start_date] : []), ...(cur.end_date ? [cur.end_date] : []), idealEnd, sellerAccount];
                const idealIdx = (cur.start_date ? 1 : 0) + (cur.end_date ? 1 : 0) + 3;
                const accountIdx = idealIdx + 1;

                const { rowCount } = await client.query(
                  `UPDATE ${table}
                      SET end_date = $${idealIdx}::date, updated_at = NOW()
                    WHERE (category = $1 OR LOWER(TRIM(category)) = LOWER(TRIM($1)))
                      AND marketplace = $2
                      AND (seller_account = $${accountIdx} OR ($${accountIdx} = 'default' AND (seller_account IS NULL OR seller_account = '')))
                      AND ${startCond}
                      AND ${endCond}`,
                  params,
                );
                if (rowCount > 0) {
                  closedCount += rowCount;
                  resolved.push({ category: cat, from: cur.start_date, closed_on: idealEnd });
                }
              }
            }
          }
        }
      }
      await client.query('COMMIT');
      clearRateCardCache();
      res.json({ ok: true, closedRows: closedCount, resolved });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  } catch (e) {
    console.error('[rate-card/auto-close-superseded]', e);
    res.status(500).json({ error: e.message });
  }
});

// POST /api/rate-card/config/:type/close-period — end one existing period.
// Used to resolve overlapping periods created before auto-close worked: the
// earlier period is ended on the day before the later one starts.
router.post('/config/:type/close-period', async (req, res) => {
  if (!(await isDbConfigured())) return res.status(503).json({ error: 'Database not configured' });
  try {
    const table = resolveTable(req.params.type);
    const { marketplace, sellerAccount } = resolveMarketplaceAndAccount(req.body.marketplace, req.body.seller_account);
    const category = String(req.body.category || '').trim();
    if (!category) return res.status(400).json({ error: 'category is required' });
    const normalizedCategory = normalizeCategory(category) || category;
    const startDate = periodDate(req.body.start_date, 'start_date');
    const endDate = periodDate(req.body.end_date, 'end_date');
    const closeOn = periodDate(req.body.close_on, 'close_on');
    if (!closeOn) return res.status(400).json({ error: 'close_on is required' });
    if (startDate && closeOn < startDate) {
      return res.status(400).json({ error: 'close_on cannot be before the period start date' });
    }
    if (endDate && closeOn >= endDate) {
      return res.status(400).json({ error: 'close_on must be earlier than the current end date' });
    }
    const { rowCount } = await withRateCardPublishLock(getPool(), client => client.query(
      `UPDATE ${table}
         SET end_date = $6::date, updated_at = NOW()
       WHERE (category = $1 OR LOWER(TRIM(category)) = LOWER(TRIM($1)) OR category = $7 OR LOWER(TRIM(category)) = LOWER(TRIM($7)))
         AND marketplace = $2
         AND (seller_account = $3 OR ($3 = 'default' AND (seller_account IS NULL OR seller_account = '')))
         AND start_date IS NOT DISTINCT FROM $4::date
         AND end_date IS NOT DISTINCT FROM $5::date`,
      [category, marketplace, sellerAccount, startDate, endDate, closeOn, normalizedCategory],
    ));
    if (!rowCount) return res.status(404).json({ error: 'Rate period not found' });
    clearRateCardCache();
    res.json({ ok: true, updated: rowCount, end_date: closeOn });
  } catch (e) {
    console.error('[rate-card/close-period]', e);
    res.status(e.status || 500).json({ error: e.status ? e.message : 'Could not close the rate period' });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
//  VERSION MANAGEMENT
// ══════════════════════════════════════════════════════════════════════════════

// ── GET /versions — list snapshots ───────────────────────────────────────────
router.get('/versions', async (req, res) => {
  if (!(await isDbConfigured())) return res.json({ versions: [] });
  try {
    const { marketplace, sellerAccount } = resolveMarketplaceAndAccount(req.query.marketplace, req.query.seller_account);
    const pool = getPool();
    const { rows } = await pool.query(
      `SELECT id, version_name, status, effective_from, effective_to,
              created_at, published_at, created_by, published_by
       FROM rate_card_versions
       WHERE marketplace = $1 AND ${DEFAULT_SELLER_ACCOUNT_SQL} = $2
       ORDER BY created_at DESC
       LIMIT 50`,
      [marketplace, sellerAccount],
    );
    res.json({ versions: rows });
  } catch (e) {
    console.error('[rate-card/versions]', e);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /versions — create a snapshot ───────────────────────────────────────
router.post('/versions', async (req, res) => {
  if (!(await isDbConfigured())) return res.status(503).json({ error: 'Database not configured' });
  try {
    const pool = getPool();
    const { marketplace, sellerAccount } = resolveMarketplaceAndAccount(req.body.marketplace, req.body.seller_account);
    const versionName = req.body.version_name || `snapshot-${new Date().toISOString().slice(0, 10)}`;
    const effectiveFrom = req.body.effective_from || new Date().toISOString().slice(0, 10);

    // Capture current rate card state as JSONB snapshot
    const snapshot = {};
    for (const [type, table] of Object.entries(TABLE_MAP)) {
      const { rows } = await pool.query(
        `SELECT * FROM ${table} WHERE marketplace = $1 AND ${DEFAULT_SELLER_ACCOUNT_SQL} = $2 ORDER BY category, price_min`,
        [marketplace, sellerAccount],
      );
      snapshot[type] = rows;
    }

    const { rows } = await pool.query(
      `INSERT INTO rate_card_versions (marketplace, seller_account, version_name, status, effective_from, snapshot)
       VALUES ($1, $2, $3, 'draft', $4, $5) RETURNING id, version_name, status, created_at`,
      [marketplace, sellerAccount, versionName, effectiveFrom, JSON.stringify(snapshot)],
    );
    res.json({ ok: true, version: rows[0] });
  } catch (e) {
    console.error('[rate-card/versions POST]', e);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /versions/:id/publish ──────────────────────────────────────────────
router.post('/versions/:id/publish', async (req, res) => {
  if (!(await isDbConfigured())) return res.status(503).json({ error: 'Database not configured' });
  try {
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(RATE_CARD_PUBLISH_LOCK_SQL);
      const { rows } = await client.query(
        `UPDATE rate_card_versions SET status = 'published', published_at = NOW(), effective_from = COALESCE(effective_from, CURRENT_DATE)
         WHERE id = $1 RETURNING id, marketplace, seller_account, version_name, status, published_at, effective_from`,
        [req.params.id],
      );
      if (!rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Version not found' });
      }
      // One live version per marketplace account: close the previous one the day before this starts.
      await client.query(
        `UPDATE rate_card_versions SET status = 'archived', effective_to = ($4::date - 1)
          WHERE marketplace = $1 AND seller_account = $2 AND status = 'published' AND id <> $3
            AND effective_from < $4::date AND (effective_to IS NULL OR effective_to >= $4::date)`,
        [rows[0].marketplace, rows[0].seller_account, rows[0].id, rows[0].effective_from],
      );
      await client.query('COMMIT');
      res.json({ ok: true, version: rows[0] });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  } catch (e) {
    console.error('[rate-card/publish]', e);
    res.status(500).json({ error: e.message });
  }
});

// POST /api/rate-card/versions/:id/rollback — restore snapshot with batch inserts
router.post('/versions/:id/rollback', async (req, res) => {
  if (!(await isDbConfigured())) return res.status(503).json({ error: 'Database not configured' });
  try {
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(RATE_CARD_PUBLISH_LOCK_SQL);
      const { rows: versions } = await client.query(
        `SELECT * FROM rate_card_versions WHERE id = $1`,
        [req.params.id],
      );
      if (!versions.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Version not found' });
      }
      const version = versions[0];
      const snapshot = version.snapshot;
      if (!snapshot || typeof snapshot !== 'object') {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Version has no snapshot data' });
      }
      if (snapshot.changeLog) {
        // Published by the monitoring pipeline: undo exactly that change log, history intact.
        await client.query('ROLLBACK');
        const result = await rollbackPublishedVersion(version.id, { actor: req.user?.email || 'admin', pool });
        return res.json({ ok: true, message: `Rolled back "${result.versionName}" and re-opened the previous version`, ...result });
      }
      const mp = version.marketplace;
      const sa = version.seller_account;

      let restoredTables = 0;
      for (const [type, table] of Object.entries(TABLE_MAP)) {
        const rows = snapshot[type];
        if (!Array.isArray(rows) || !rows.length) continue;
        restoredTables++;
        // Delete current rows for this marketplace/seller_account
        await client.query(`DELETE FROM ${table} WHERE marketplace = $1 AND seller_account = $2`, [mp, sa]);

        // Batch insert using forEachDbBatch to stay under PostgreSQL's
        // 65,535 parameter limit when a snapshot has many rows.
        const firstRow = rows[0];
        const cols = Object.keys(firstRow).filter(k => k !== 'id' && k !== 'updated_at');
        const rowData = rows.map(row => cols.map(c => row[c]));

        await forEachDbBatch(rowData, cols.length, async batch => {
          const valueSets = [];
          const allValues = [];
          let paramIdx = 1;
          for (const vals of batch) {
            const placeholders = cols.map(() => `$${paramIdx++}`);
            valueSets.push(`(${placeholders.join(', ')})`);
            allValues.push(...vals);
          }
          await client.query(
            `INSERT INTO ${table} (${cols.join(', ')}) VALUES ${valueSets.join(', ')}`,
            allValues,
          );
        });
      }

      if (!restoredTables) {
        // Never report a rollback that restored nothing.
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'This version has no restorable rate data.', code: 'ROLLBACK_UNSUPPORTED' });
      }
      await client.query('COMMIT');
      clearRateCardCache();
      res.json({ ok: true, message: `Rolled back to version "${version.version_name}"` });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  } catch (e) {
    if (e.status && e.code) return res.status(e.status).json({ error: e.message, code: e.code });
    console.error('[rate-card/rollback]', e);
    res.status(500).json({ error: e.message });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
//  NOTIFICATIONS (stub — implement with Resend API if needed)
// ══════════════════════════════════════════════════════════════════════════════

router.get('/notifications', async (req, res) => {
  if (!(await isDbConfigured())) return res.json({ notifications: [] });
  try {
    const pool = getPool();
    const { rows } = await pool.query(
      `SELECT id, event_type, recipient, subject, status, created_at, sent_at
       FROM rate_card_notification_log ORDER BY created_at DESC LIMIT 20`,
    );
    res.json({ notifications: rows });
  } catch (e) {
    res.json({ notifications: [] });
  }
});

router.post('/notifications/test', async (req, res) => {
  res.json({ ok: false, message: 'Email notifications are not configured. Set RESEND_API_KEY to enable.' });
});

// ══════════════════════════════════════════════════════════════════════════════
//  LEGACY ENDPOINTS (kept for backward compatibility)
// ══════════════════════════════════════════════════════════════════════════════

router.post('/sync', async (req, res) => {
  try {
    const pool = getPool();
    const result = await pool.query(`
      INSERT INTO worker_jobs (
        idempotency_key, marketplace, seller_account, job_type,
        status, priority, parameters, created_by, created_at, updated_at
      ) VALUES ($1, 'flipkart', 'default', 'RATE_CARD_SCRAPE', 'queued', 10, '{}'::jsonb, $2, NOW(), NOW())
      RETURNING *
    `, [`legacy-sync-${Date.now()}`, req.user?.email || 'system']);

    res.json({
      message: 'Rate card scrape job dispatched to desktop worker queue.',
      jobId: result.rows[0].id,
      status: 'queued'
    });
  } catch (error) {
    console.error('[rate-card/sync]', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

router.get('/commissions', async (req, res) => {
  if (!(await isDbConfigured())) return res.json([]);
  try {
    const pool = getPool();
    const marketplace = req.query.marketplace || 'flipkart';
    const sellerAccount = req.query.seller_account || 'default';
    const { rows } = await pool.query(
      'SELECT * FROM rc_commission WHERE marketplace = $1 AND seller_account = $2 ORDER BY category, price_min',
      [marketplace, sellerAccount],
    );
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/fixed', async (req, res) => {
  if (!(await isDbConfigured())) return res.json([]);
  try {
    const pool = getPool();
    const marketplace = req.query.marketplace || 'flipkart';
    const sellerAccount = req.query.seller_account || 'default';
    const { rows } = await pool.query(
      'SELECT * FROM rc_fixed_fee WHERE marketplace = $1 AND seller_account = $2 ORDER BY category, price_min',
      [marketplace, sellerAccount],
    );
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/collection', async (req, res) => {
  if (!(await isDbConfigured())) return res.json([]);
  try {
    const pool = getPool();
    const marketplace = req.query.marketplace || 'flipkart';
    const sellerAccount = req.query.seller_account || 'default';
    const { rows } = await pool.query(
      'SELECT * FROM rc_collection_fee WHERE marketplace = $1 AND seller_account = $2 ORDER BY category, price_min',
      [marketplace, sellerAccount],
    );
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/shipping', async (req, res) => {
  if (!(await isDbConfigured())) return res.json([]);
  try {
    const pool = getPool();
    const marketplace = req.query.marketplace || 'flipkart';
    const sellerAccount = req.query.seller_account || 'default';
    const { rows } = await pool.query(
      'SELECT * FROM rc_pick_pack WHERE marketplace = $1 AND seller_account = $2 ORDER BY category, price_min',
      [marketplace, sellerAccount],
    );
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});




// --- RECOVERED ENDPOINTS ---

// GET /api/rate-card/accounts: the Rate Cards account picker (read-only).
// Accounts are created, deactivated and restored only through
// /api/marketplace-accounts (Administration → Marketplace Accounts).
router.get('/accounts', async (req, res) => {
  if (!(await isDbConfigured())) return res.json({ accounts: [{ account_id: 'default', display_name: 'Default' }] });
  try {
    const rawMp = String(req.query.marketplace || 'flipkart').trim().toLowerCase();
    if (rawMp === 'myntra_vb') {
      return res.json({ accounts: [{ account_id: 'myntra_vb', display_name: 'Myntra (VB)' }] });
    }
    if (rawMp === 'myntra_ej') {
      return res.json({ accounts: [{ account_id: 'myntra_ej', display_name: 'Myntra (EJ)' }] });
    }
    const isMyntra = rawMp === 'myntra';
    const marketplace = isMyntra ? 'myntra' : rawMp;
    const pool = getPool();
    const { rows } = await pool.query('SELECT account_id, display_name FROM marketplace_accounts WHERE marketplace = $1 AND is_active = true ORDER BY id', [marketplace]);
    if (!isMyntra && !rows.some(r => r.account_id === 'default')) {
      rows.unshift({ account_id: 'default', display_name: 'Default Account' });
    }
    res.json({ accounts: rows });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/rate-card/reconcile
router.get('/reconcile', async (req, res) => {
  try {
    if (!(await isDbConfigured())) return res.status(503).json({ error: 'Database not configured' });

    const pool = getPool();
    // The filter bar sends Myntra as its account id (myntra_vb / myntra_ej).
    const requestedMp = String(req.query.marketplace || 'flipkart').trim().toLowerCase();
    const mp = requestedMp.startsWith('myntra_') ? 'myntra' : requestedMp;
    const sa = req.query.seller_account || (requestedMp.startsWith('myntra_') ? requestedMp : 'default');
    const isDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
    const startDate = isDate(req.query.startDate) ? req.query.startDate : null;
    const endDate = isDate(req.query.endDate) ? req.query.endDate : null;

    const { getRateCard, reconcileOrder } = await import('../services/rateCard.js');
    const rc = await getRateCard(mp, sa);

    const { rows } = await pool.query(`
      SELECT o.order_item_id as "orderItemId", o.order_date as "orderDate", o.category, o.final_invoice_amount as price,
             -- orders has no payment_type column (selecting it failed every
             -- request); order_type carries prepaid/COD as in /order/:id.
             o.fulfilment_type as "fulfilmentType", o.brand as "brandName", o.order_type as "paymentType",
             o.shipping_zone as zone,
             COALESCE(s.commission, ost.commission, 0) as commission,
             COALESCE(s.fixed_fee, ost.fixed_fee, 0) as "fixedFee",
             COALESCE(s.collection_fee, ost.collection_fee, 0) as "collectionFee",
             COALESCE(s.bank_settlement, ost.net_bank, 0) as "bankSettlement"
      FROM orders o
      LEFT JOIN fk_settlement_orders s ON o.order_item_id = s.order_item_id
      LEFT JOIN order_settlement_totals ost ON o.order_item_id = ost.order_item_id
      WHERE o.marketplace = $1 AND COALESCE(o.seller_account, 'default') = $2
        AND o.final_invoice_amount > 0
        AND ($3::date IS NULL OR o.order_date >= $3::date)
        AND ($4::date IS NULL OR o.order_date <= $4::date)
    `, [mp, sa, startDate, endDate]);

    const orderMap = new Map();
    for (const row of rows) {
      if (!orderMap.has(row.orderItemId)) {
        // reconcileOrder() reads finalInvoiceAmount/shippingZone; passing
        // price/zone made it return null for every order (an always-empty report).
        orderMap.set(row.orderItemId, {
          orderItemId: row.orderItemId,
          orderDate: row.orderDate,
          category: row.category,
          finalInvoiceAmount: row.price == null ? null : Number(row.price),
          fulfilmentType: row.fulfilmentType,
          brandName: row.brandName,
          paymentType: row.paymentType,
          shippingZone: row.zone,
          settlementRows: []
        });
      }
      if (row.bankSettlement !== null) {
        orderMap.get(row.orderItemId).settlementRows.push({
          bankSettlement: row.bankSettlement,
          commission: row.commission,
          fixedFee: row.fixedFee,
          collectionFee: row.collectionFee
        });
      }
    }

    const allOrders = [...orderMap.values()];
    const results = allOrders.map(o => reconcileOrder(rc, o)).filter(Boolean);

    const withIssues = results.filter(r => r.issues.length > 0);
    const overcharged = withIssues.filter(r => r.status === 'overcharged');
    const undercharged = withIssues.filter(r => r.status === 'undercharged');
    const totalOver = +overcharged.reduce((s, r) => s + r.totalOvercharge, 0).toFixed(2);
    const totalUnder = +undercharged.reduce((s, r) => s + r.totalUndercharge, 0).toFixed(2);

    res.json({
      summary: {
        totalOrders: results.length,
        checkedOrders: results.filter(r => r.status !== 'no_settlement').length,
        issueCount: withIssues.length,
        overchargedCount: overcharged.length,
        underchargedCount: undercharged.length,
        totalOvercharged: totalOver,
        totalUndercharged: totalUnder,
        issuePct: results.length > 0 ? +((withIssues.length / results.length) * 100).toFixed(1) : 0,
      },
      issues: withIssues.sort((a, b) => (b.totalOvercharge + b.totalUndercharge) - (a.totalOvercharge + a.totalUndercharge))
    });
  } catch (err) {
    console.error('[rate-card/reconcile]', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/rate-card/calculate

// GET /api/rate-card/categories
router.get('/categories', async (req, res) => {
  try {
    const { getRateCard } = await import('../services/rateCard.js');
    const rc = await getRateCard('flipkart', 'default');
    res.json({ categories: rc.allCategories || [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/calculate', async (req, res) => {
  try {
    const { getRateCard, calculateFees } = await import('../services/rateCard.js');
    const rc = await getRateCard(req.body.marketplace || 'flipkart', req.body.seller_account || 'default');
    res.json(calculateFees(rc, req.body));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/rate-card/compare
router.post('/compare', async (req, res) => {
  try {
    const { getRateCard, calculateFees, normalizeCategory } = await import('../services/rateCard.js');
    const [rc, shopsyRc] = await Promise.all([getRateCard(), getRateCard('shopsy')]);
    const body = req.body;
    const cat = normalizeCategory(body.category || '');
    const shopsyCat = cat.startsWith('shopsy_') ? cat : `shopsy_${cat}`;
    const flipkart = calculateFees(rc, { ...body, category: cat });
    const shopsy = calculateFees(shopsyRc, { ...body, category: shopsyCat });
    res.json({ flipkart, shopsy });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/rate-card/fee-summary
router.get('/fee-summary', async (req, res) => {
  try {
    if (!(await isDbConfigured())) {
      return res.json({
        grossSales: 0,
        netSettlement: 0,
        saleOrders: 0,
        returnOrders: 0,
        totalDeducted: 0,
        deductionPct: 0,
        fees: [],
        mpFees: [],
        taxFees: [],
        nonOrderFees: [],
        spfFees: [],
        spfClaimRows: [],
      });
    }

    const pool = getPool();
    const mp = req.query.marketplace || 'flipkart';
    const sa = req.query.seller_account || req.query.sellerAccount;
    const { startDate, endDate, category, month } = req.query;

    const conds = [`o.marketplace = $1`];
    const vals = [mp];

    if (sa && sa !== 'all') {
      conds.push(`COALESCE(o.seller_account, 'default') = $${vals.push(sa)}`);
    }
    if (category) {
      conds.push(`o.category = $${vals.push(category)}`);
    }
    if (month) {
      conds.push(`TO_CHAR(o.order_date, 'YYYY-MM') = $${vals.push(month)}`);
    }
    if (startDate) {
      conds.push(`o.order_date >= $${vals.push(startDate)}`);
    }
    if (endDate) {
      conds.push(`o.order_date <= $${vals.push(endDate)}`);
    }

    const whereClause = conds.join(' AND ');

    const sql = `
      SELECT
        COUNT(DISTINCT o.order_item_id) AS total_orders,
        COALESCE(SUM(o.final_invoice_amount), 0) AS gross_sales,
        COALESCE(SUM(s.net_bank), 0) AS net_settlement,
        COALESCE(SUM(s.refund_amount), 0) AS refunds,
        COALESCE(SUM(s.commission), 0) AS commission,
        COALESCE(SUM(s.fixed_fee), 0) AS fixed_fee,
        COALESCE(SUM(s.collection_fee), 0) AS collection_fee,
        COALESCE(SUM(s.pick_pack_fee), 0) AS pick_pack_fee,
        COALESCE(SUM(s.shipping_fee), 0) AS shipping_fee,
        COALESCE(SUM(s.reverse_shipping), 0) AS reverse_shipping,
        COALESCE(SUM(s.franchise_fee), 0) AS franchise_fee,
        COALESCE(SUM(s.tcs), 0) AS tcs,
        COALESCE(SUM(s.tds), 0) AS tds,
        COALESCE(SUM(s.gst_on_mp_fees), 0) AS gst_on_mp_fees
      FROM orders o
      JOIN order_settlement_totals s ON o.order_item_id = s.order_item_id
      WHERE ${whereClause}
    `;

    const { rows } = await pool.query(sql, vals);
    const r = rows[0] || {};
    const grossSales = +r.gross_sales || 0;
    const netSettlement = +r.net_settlement || 0;
    const saleOrders = +r.total_orders || 0;
    const returnOrders = +r.refunds > 0 ? 1 : 0;

    const mpFeeDefs = [
      { key: 'commission', label: 'Commission Fee', amount: +r.commission || 0 },
      { key: 'fixedFee', label: 'Fixed Fee', amount: +r.fixed_fee || 0 },
      { key: 'collectionFee', label: 'Collection Fee', amount: +r.collection_fee || 0 },
      { key: 'pickPackFee', label: 'Pick & Pack Fee', amount: +r.pick_pack_fee || 0 },
      { key: 'shippingFee', label: 'Shipping Fee', amount: +r.shipping_fee || 0 },
      { key: 'reverseShipping', label: 'Reverse Shipping Fee', amount: +r.reverse_shipping || 0 },
      { key: 'franchiseFee', label: 'Franchise Fee', amount: +r.franchise_fee || 0 },
    ];

    const totalMp = mpFeeDefs.reduce((s, f) => s + f.amount, 0);

    const taxFeeDefs = [
      {
        key: 'gstOnMpFees',
        label: 'GST on Marketplace Fees (18%)',
        amount: +r.gst_on_mp_fees || 0,
        group: 'tax',
        statutory: '18% GST',
        expected: +(totalMp * 0.18).toFixed(2),
        variance: +(+r.gst_on_mp_fees - (totalMp * 0.18)).toFixed(2),
        overcharged: (+r.gst_on_mp_fees || 0) > (totalMp * 0.18) + 2,
      },
      {
        key: 'tcs',
        label: 'TCS (Tax Collected at Source - 1%)',
        amount: +r.tcs || 0,
        group: 'tax',
        statutory: '1% IGST/CGST',
        expected: +(grossSales * 0.01).toFixed(2),
        variance: +(+r.tcs - (grossSales * 0.01)).toFixed(2),
        overcharged: (+r.tcs || 0) > (grossSales * 0.01) + 2,
      },
      {
        key: 'tds',
        label: 'TDS (u/s 194-O - 0.1%)',
        amount: +r.tds || 0,
        group: 'tax',
        statutory: '0.1% IT-TDS',
        expected: +(grossSales * 0.001).toFixed(2),
        variance: +(+r.tds - (grossSales * 0.001)).toFixed(2),
        overcharged: (+r.tds || 0) > (grossSales * 0.001) + 2,
      },
    ];

    const totalTax = taxFeeDefs.reduce((s, f) => s + f.amount, 0);
    const totalDeducted = +(totalMp + totalTax).toFixed(2);

    const mpFees = mpFeeDefs.map(f => ({
      ...f,
      group: 'mp',
      pctOfSales: grossSales > 0 ? +((f.amount / grossSales) * 100).toFixed(2) : 0,
      pctOfTotal: totalDeducted > 0 ? +((f.amount / totalDeducted) * 100).toFixed(1) : 0,
    }));

    const taxFees = taxFeeDefs.map(f => ({
      ...f,
      pctOfSales: grossSales > 0 ? +((f.amount / grossSales) * 100).toFixed(2) : 0,
      pctOfTotal: totalDeducted > 0 ? +((f.amount / totalDeducted) * 100).toFixed(1) : 0,
    }));

    const fees = [...mpFees, ...taxFees];

    res.json({
      grossSales,
      netSettlement,
      saleOrders,
      returnOrders,
      totalDeducted,
      deductionPct: grossSales > 0 ? +((totalDeducted / grossSales) * 100).toFixed(1) : 0,
      fees,
      mpFees,
      taxFees,
      nonOrderFees: [],
      spfFees: [],
      spfClaimRows: [],
    });
  } catch (err) {
    console.error('[rate-card/fee-summary]', err);
    res.status(500).json({ error: err.message });
  }
});

router.post('/refresh', (req, res) => res.json({ ok: true }));
router.get('/intelligence', (req, res) => res.json({ orderFees: [], nonOrderFees: [], alerts: [] }));

// ── AI Screenshot Parser (Gemini Vision) ─────────────────────────────────────
// Accepts a base64-encoded screenshot of a marketplace rate card page and
// extracts structured slab data using Google Gemini's vision model.
const GEMINI_VISION_MODELS = ['gemini-2.0-flash', 'gemini-1.5-flash', 'gemini-1.5-pro'];

// Screenshots only. Each type is checked against the decoded file signature,
// so a renamed PDF or HTML file cannot be sent to the model as an image.
const PARSE_IMAGE_SIGNATURES = {
  'image/png': bytes => bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/jpeg': bytes => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
  'image/webp': bytes => bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP',
};
// A rate-card screenshot is a few hundred KB; the JSON body parser alone
// would accept 50 MB. Base64 carries 3 bytes in every 4 characters.
const MAX_PARSE_IMAGE_MB = 6;
export const MAX_PARSE_IMAGE_BASE64_CHARS = (MAX_PARSE_IMAGE_MB * 1024 * 1024 / 3) * 4;

export function parseImageInput(body) {
  const { imageBase64, mimeType } = body || {};
  const fail = (status, message) => Object.assign(new Error(message), { status });
  if (typeof imageBase64 !== 'string' || !imageBase64) throw fail(400, 'No image provided');
  if (typeof mimeType !== 'string' || !mimeType.trim()) throw fail(400, 'Image MIME type is required');
  const type = mimeType.trim().toLowerCase();
  const matchesSignature = PARSE_IMAGE_SIGNATURES[type];
  if (!matchesSignature) throw fail(400, 'Screenshot must be a PNG, JPEG, or WebP image');
  if (imageBase64.length > MAX_PARSE_IMAGE_BASE64_CHARS) {
    throw fail(413, `Screenshot is too large (limit ${MAX_PARSE_IMAGE_MB} MB). Crop it to the rate table.`);
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(imageBase64)) throw fail(400, 'Image data must be base64 encoded');
  if (!matchesSignature(Buffer.from(imageBase64.slice(0, 24), 'base64'))) {
    throw fail(400, `Image data is not a ${type.slice('image/'.length).toUpperCase()} file`);
  }
  return { imageBase64, mimeType: type };
}

const FEE_TYPE_PROMPTS = {
  commission: `Extract commission rate slabs. Each slab has: brand_name (string, null if "All brands" or generic), price_min (number, from price range start), price_max (number, null if no upper limit), rate (decimal: 0.14 = 14%, 0.05 = 5%).`,
  fixed_fee: `Extract fixed fee slabs. Each slab has: fulfilment_type (string: Bronze/Silver/Gold/Diamond/All), price_min (number), price_max (number, null if infinite), rate (flat rupee amount, e.g. 6).`,
  collection_fee: `Extract collection fee slabs. Each slab has: fulfilment_type (string: All/FBF/Non-FBF/Self-Ship), price_min (number), price_max (number, null if infinite), prepaid (number), prepaid_type ("pct" or "flat"), postpaid (number), postpaid_type ("pct" or "flat"). For percentage values, use decimal (0.003 = 0.3%).`,
  pick_pack: `Extract pick & pack fee slabs. Each slab has: fulfilment_type (string: FBF/Non-FBF/Flex/ALL), price_min (number), price_max (number, null if infinite), rate (flat rupee amount).`,
  reverse_shipping: `Extract reverse shipping fee slabs. Each slab has: price_min (number), price_max (number, null if infinite), weight_slab (number in kg), local_fee (rupee amount), zonal_fee (rupee amount), national_fee (rupee amount).`,
  franchise_fee: `Extract franchise fee slabs. Each slab has: brand_name (string, null if generic), price_min (number), price_max (number, null if infinite), rate (flat rupee amount per order, e.g. 25.5).`,
};

router.post('/parse-image', async (req, res) => {
  try {
    const { type } = req.body || {};
    const { imageBase64, mimeType } = parseImageInput(req.body);

    const feeType = Object.keys(FEE_TYPE_PROMPTS).includes(type) ? type : 'commission';
    const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY;
    if (!apiKey) return res.status(503).json({ error: 'AI parser is not configured. Set GEMINI_API_KEY to enable screenshot extraction.' });

    const genAI = new GoogleGenerativeAI(apiKey);
    const extractionGuide = FEE_TYPE_PROMPTS[feeType];

    const prompt = `You are a rate card data extraction assistant. Analyze this screenshot of a marketplace seller rate card page and extract ALL rate slab rows visible in the image.

${extractionGuide}

Return ONLY valid JSON (no markdown, no explanation), with one object per table row holding exactly the fields listed above:
{ "slabs": [ ... ] }

Rules:
1. Extract every visible row from the rate card table in the screenshot.
2. Use null for empty/unlimited values (e.g. price_max with no upper bound).
3. For percentage rates, use decimals: 14% = 0.14, 5% = 0.05, 0.3% = 0.003.
4. For flat rupee amounts, use the number directly: ₹6 = 6.
5. If the table is not visible or unreadable, return { "slabs": [] }.
6. Do not include any text outside the JSON.`;

    let lastErr;
    let modelUsed = null;
    for (const modelName of GEMINI_VISION_MODELS) {
      try {
        const model = genAI.getGenerativeModel({ model: modelName }, { timeout: 60_000 });
        const result = await model.generateContent([
          { text: prompt },
          { inlineData: { data: imageBase64, mimeType } },
        ]);
        const raw = result.response.text().trim();
        const jsonStr = raw.replace(/^```json?\s*/i, '').replace(/```\s*$/i, '').trim();
        const parsed = JSON.parse(jsonStr.startsWith('{') ? jsonStr : (jsonStr.match(/\{[\s\S]*\}/)?.[0] ?? '{"slabs":[]}'));
        const rawSlabs = Array.isArray(parsed.slabs) ? parsed.slabs.filter(slab => slab && typeof slab === 'object') : [];
        // The admin reviews these before saving; each check lines up with its
        // slab so the editor can show what looks wrong on that row.
        const checked = rawSlabs.map(slab => checkRateRow(feeType, slab));
        const slabs = checked.map(check => check.row);
        modelUsed = modelName;
        console.log(`[rate-card/parse-image] extracted ${slabs.length} slabs with model: ${modelName}`);
        return res.json({
          slabs,
          checks: checked.map(({ errors, warnings }) => ({ errors, warnings })),
          count: slabs.length,
          modelUsed,
        });
      } catch (err) {
        const is404 = err.message?.includes('404') || err.message?.includes('not found') || err.message?.includes('no longer available');
        if (is404) {
          console.warn(`[rate-card/parse-image] model ${modelName} unavailable, trying next...`);
          lastErr = err;
          continue;
        }
        throw err;
      }
    }
    throw new Error(`All Gemini models unavailable. Last error: ${lastErr?.message}`);
  } catch (err) {
    console.error('[rate-card/parse-image]', err.message);
    res.status(err.status || 500).json({ error: err.message, slabs: [], count: 0 });
  }
});

router.get('/rc-entry-reco', (req, res) => res.json({ commission: [], fixed_fee: [], pick_pack: [], franchise_fee: [] }));
router.get('/rc-entry-orders', (req, res) => res.json({ orders: [], total: 0 }));

// ── Flipkart Rate Card Automation Endpoints ─────────────────────────────────────

/**
 * GET /api/rate-card/verticals
 * Lists distinct Flipkart verticals in orders table along with available samples
 */
router.get('/verticals', async (req, res) => {
  try {
    const verticals = await getFlipkartVerticals();
    const pool = getPool();
    const sampleFsns = await pool.query(`
      SELECT DISTINCT ON (category) category, fsn, sku 
      FROM orders 
      WHERE marketplace ILIKE '%flipkart%' AND fsn IS NOT NULL AND fsn != ''
      LIMIT 30
    `);
    res.json({
      verticals,
      samples: sampleFsns.rows
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/rate-card/sync-status
 * Latest published rate-card version. Seller Hub sessions are local to the desktop worker.
 */
router.get('/sync-status', async (req, res) => {
  try {
    const pool = getPool();
    const latestVersion = await pool.query(`
      SELECT id, version_name, status, effective_from, created_at, published_at 
      FROM rate_card_versions 
      WHERE marketplace = 'flipkart'
      ORDER BY id DESC 
      LIMIT 1
    `);

    res.json({
      marketplace: 'flipkart',
      hasCookies: null,
      sessionManagedBy: 'desktop_chromium_profile',
      sessionStatusMessage: 'Seller Hub sign-in is stored in the desktop worker profile and is not visible to the backend.',
      latestVersion: latestVersion.rows[0] || null,
      sellerAccount: 'default'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/rate-card/sync-flipkart
 * Trigger end-to-end extraction, change detection, and DB update for Flipkart
 */
router.post('/sync-flipkart', async (req, res) => {
  try {
    const { verticals, priority = 10 } = req.body || {};
    const pool = getPool();
    const result = await pool.query(`
      INSERT INTO worker_jobs (
        idempotency_key, marketplace, seller_account, job_type,
        status, priority, parameters, created_by, created_at, updated_at
      ) VALUES ($1, 'flipkart', 'default', 'RATE_CARD_SCRAPE', 'queued', $2, $3, $4, NOW(), NOW())
      RETURNING *
    `, [`sync-fk-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, priority, JSON.stringify({ verticals: verticals || [] }), req.user?.email || 'system']);

    res.json({
      success: true,
      message: 'Flipkart rate card extraction job created and queued for desktop worker.',
      jobId: result.rows[0].id,
      job: result.rows[0]
    });
  } catch (err) {
    console.error('[sync-flipkart] Error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/rate-card/detect-changes
 * Canonical preview comparison without committing to database
 */
router.post('/detect-changes', async (req, res) => {
  try {
    const { scrapedData, marketplace = 'flipkart', seller_account = 'default' } = req.body || {};
    if (!Array.isArray(scrapedData)) {
      return res.status(400).json({ error: 'scrapedData array is required' });
    }
    const diffResult = await compareScrapedRatesWithActive(scrapedData, { marketplace, sellerAccount: seller_account });
    res.json(diffResult);
  } catch (err) {
    const status = err.code === 'SELLER_ACCOUNT_MISMATCH' ? 409 : 500;
    res.status(status).json({ error: err.message, code: err.code });
  }
});

/**
 * GET /api/rate-card/unconfigured-categories
 * List categories found in Flipkart orders that do not have active rate cards in DB
 */
router.get('/unconfigured-categories', async (req, res) => {
  try {
    const pool = getPool();
    const result = await pool.query(`
      SELECT DISTINCT o.category, COUNT(o.id) as order_count
      FROM orders o
      WHERE o.marketplace ILIKE '%flipkart%'
        AND o.category IS NOT NULL AND o.category != ''
        AND o.category NOT IN (
          SELECT DISTINCT c.category 
          FROM rc_commission c 
          WHERE c.marketplace = 'flipkart' AND c.end_date IS NULL
        )
      GROUP BY o.category
      ORDER BY order_count DESC, o.category ASC
      LIMIT 25
    `);
    res.json({
      marketplace: 'flipkart',
      unconfiguredCount: result.rows.length,
      categories: result.rows
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/rate-card/check-category
 * Inspect or dynamically import a single category from Flipkart Seller Hub
 */
router.post('/check-category', async (req, res) => {
  try {
    const { category, sync = false } = req.body || {};
    if (!category || typeof category !== 'string' || !category.trim()) {
      return res.status(400).json({ error: 'Valid category name is required' });
    }

    const cleanCategory = category.trim().toLowerCase();
    const pool = getPool();

    // Check existing DB status
    const existing = await pool.query(`
      SELECT COUNT(*) as count 
      FROM rc_commission 
      WHERE marketplace = 'flipkart' AND category = $1 AND end_date IS NULL
    `, [cleanCategory]);
    const isConfiguredInDb = parseInt(existing.rows[0].count, 10) > 0;

    // Queue worker job for this vertical
    const result = await pool.query(`
      INSERT INTO worker_jobs (
        idempotency_key, marketplace, seller_account, job_type,
        status, priority, parameters, created_by, created_at, updated_at
      ) VALUES ($1, 'flipkart', 'default', 'RATE_CARD_SCRAPE', 'queued', 10, $2, $3, NOW(), NOW())
      RETURNING *
    `, [`check-cat-${cleanCategory}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, JSON.stringify({ verticals: [cleanCategory], autoPublish: !!sync }), req.user?.email || 'system']);

    res.json({
      success: true,
      category: cleanCategory,
      isConfiguredInDb,
      queued: true,
      synced: false,
      message: sync
        ? `Worker job #${result.rows[0].id} queued to extract and synchronize rate card for vertical "${cleanCategory}".`
        : `Worker job #${result.rows[0].id} queued to inspect vertical "${cleanCategory}".`,
      jobId: result.rows[0].id,
      job: result.rows[0]
    });
  } catch (err) {
    console.error('[check-category] Error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/rate-card/brand-fsn-catalog
 * Real-time discovery of sample FSNs and SKUs grouped by (marketplace, category, brand)
 */
router.get('/brand-fsn-catalog', async (req, res) => {
  try {
    const pool = getPool();
    const rawMarketplace = String(req.query.marketplace || '').trim().toLowerCase();
    if (rawMarketplace && !['flipkart', 'shopsy', 'both', 'flipkart_shopsy'].includes(rawMarketplace)) {
      return res.status(400).json({ success: false, error: 'Marketplace must be Flipkart, Shopsy, or both.' });
    }
    const marketplace = ['flipkart', 'shopsy'].includes(rawMarketplace) ? rawMarketplace : null;
    const sellerAccount = req.query.seller_account == null
      ? null
      : (String(req.query.seller_account).trim() || 'default');
    if (sellerAccount && (!/^[a-z0-9][a-z0-9_-]{0,49}$/i.test(sellerAccount) || sellerAccount === 'all')) {
      return res.status(400).json({ success: false, error: 'Choose one valid seller account for the FSN catalog.' });
    }
    const catalog = await getRealTimeBrandFsnSamples(pool, { marketplace, sellerAccount });
    const canonicalCatalog = catalog.map(row => ({ ...row, category: normalizeMarketplaceCategory(row.category, row.marketplace) }));
    res.json({
      success: true,
      count: canonicalCatalog.length,
      catalog: canonicalCatalog
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Retired: the legacy endpoint generated estimates from static fee tables and
 * could write without a Seller Hub extraction review. Rates now publish only
 * through the reviewed observation workflow.
 */
router.post('/sync-brand-rates', async (_req, res) => {
  res.status(410).json({
    success: false,
    code: 'RATE_CARD_ENDPOINT_RETIRED',
    error: 'Direct brand-rate sync is retired. Extract rates from Seller Hub and publish only after the database comparison review.',
  });
});

/**
 * GET /api/rate-card/export-brandwise-excel
 * Generate and download brand-wise Flipkart & Shopsy rate card Excel
 */
router.get('/export-brandwise-excel', async (req, res) => {
  try {
    const pool = getPool();
    const excelResult = await generateBrandwiseRateCardExcel(DEFAULT_EXCEL_PATH, pool);
    res.download(excelResult.filePath, 'Flipkart_Shopsy_Brandwise_RateCard.xlsx');
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/rate-card/daily-validation/last
 * Query the last successfully validated extraction snapshot
 */
router.get('/daily-validation/last', async (req, res) => {
  try {
    const pool = getPool();
    const marketplace = req.query.marketplace || 'flipkart';
    const sellerAccount = req.query.seller_account || req.query.sellerAccount || 'default';
    const beforeDate = req.query.before_date || req.query.beforeDate || null;
    const extraction = await getLastValidatedExtraction(pool, { marketplace, sellerAccount, beforeDate });
    res.json({ success: true, extraction });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/rate-card/daily-validation/evaluate
 * Run dual comparison (vs last extraction & vs active DB) and detect anomalies
 */
router.post('/daily-validation/evaluate', async (req, res) => {
  try {
    const pool = getPool();
    const {
      currentCards = [],
      previousExtractionRecord = null,
      activeDbChanges = null,
      marketplace = 'flipkart',
      sellerAccount = 'default',
      extractionDate = new Date().toISOString().slice(0, 10),
      effectiveDate: requestedEffectiveDate,
      notifyOnAnomalies = false,
    } = req.body;
    // The run date is only a placeholder: an effective date counts as documented only when the caller supplies one.
    const effectiveDate = requestedEffectiveDate || extractionDate;
    const effectiveDateSource = req.body.effectiveDateSource || (requestedEffectiveDate ? 'documented' : 'unknown');

    let prevRecord = previousExtractionRecord;
    if (!prevRecord) {
      prevRecord = await getLastValidatedExtraction(pool, { marketplace, sellerAccount, beforeDate: extractionDate });
    }

    let dbDiffs = activeDbChanges;
    if (!dbDiffs) {
      const dbReview = await compareScrapedRatesWithActive(currentCards, {
        marketplace,
        sellerAccount,
        effectiveDate,
      });
      dbDiffs = (dbReview.diffs || []).map(d => ({
        ...d,
        type: d.type || (
          d.table === 'rc_commission' ? 'commission' :
          d.table === 'rc_fixed_fee' ? 'fixed_fee' :
          d.table === 'rc_collection_fee' ? 'collection_fee' :
          d.table === 'rc_reverse_shipping' ? 'reverse_shipping' :
          d.table
        ),
        oldRate: parseRateNumber(d.oldRate),
        newRate: parseRateNumber(d.newRate),
      }));
    }

    const report = compileDailyValidationReport({
      currentCards,
      previousExtractionRecord: prevRecord,
      activeDbChanges: dbDiffs,
      options: {
        marketplace,
        sellerAccount,
        currentDate: extractionDate,
        effectiveDate,
        effectiveDateSource,
      }
    });

    if (notifyOnAnomalies && (report.anomalies.length > 0 || !report.completeness.valid)) {
      try {
        await sendAdminRateCardAlert(pool, {
          marketplace,
          sellerAccount,
          extractionDate,
          effectiveDate,
          validationStatus: report.validationStatus,
          anomalies: report.anomalies,
          changes: dbDiffs,
          autoApplied: false,
          requiresApproval: true,
          validationWarnings: report.completeness.warnings,
        });
      } catch (notifyErr) {
        console.warn('[daily-validation] Alert notification failed:', notifyErr.message);
      }
    }

    res.json({ success: true, report });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/rate-card/daily-validation/save
 * Persist extraction snapshot into rate_card_extractions
 */
router.post('/daily-validation/save', async (req, res) => {
  try {
    const pool = getPool();
    const record = {
      marketplace: req.body.marketplace || 'flipkart',
      sellerAccount: req.body.sellerAccount || req.body.seller_account || 'default',
      extractionDate: req.body.extractionDate || req.body.extraction_date || new Date().toISOString().slice(0, 10),
      status: req.body.status || 'staged',
      source: req.body.source || 'desktop_worker',
      rateCards: req.body.rateCards || req.body.rate_cards || [],
      parametersSummary: req.body.parametersSummary || req.body.parameters_summary || {},
      dualComparison: req.body.dualComparison || req.body.dual_comparison || {},
      anomalies: req.body.anomalies || [],
      versionId: req.body.versionId || req.body.version_id || null,
      errorMessage: req.body.errorMessage || req.body.error_message || null,
    };
    const saved = await saveRateCardExtraction(pool, record);
    res.json({ success: true, saved });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

const pipelineFailure = (res, error, label) => {
  if (error.status) return res.status(error.status).json({ success: false, error: error.message, code: error.code });
  console.error(`[rate-card/${label}]`, error);
  return res.status(500).json({ success: false, error: 'Rate card monitoring request failed.' });
};

/**
 * POST /api/rate-card/daily-validation/process (admin)
 * One call for a whole extraction run: validate, compare with the last validated run and the
 * active rate card, flag anomalies, apply a verified change or queue it for approval, alert.
 * A run that failed is reported with `runError`; `effectiveDate` is only trusted when the
 * marketplace documented it.
 */
router.post('/daily-validation/process', async (req, res) => {
  try {
    const result = await processRateCardExtraction(getPool(), {
      marketplace: req.body.marketplace,
      sellerAccount: req.body.sellerAccount || req.body.seller_account,
      extractionDate: req.body.extractionDate,
      effectiveDate: req.body.effectiveDate,
      effectiveDateSource: req.body.effectiveDateSource,
      cards: req.body.cards,
      runError: req.body.runError,
      scopedRun: req.body.scopedRun === true,
      source: req.body.source || 'api',
      actor: req.user?.email || 'rate-card-pipeline',
    });
    res.json({ success: true, result });
  } catch (error) {
    pipelineFailure(res, error, 'daily-validation/process');
  }
});

/** GET /api/rate-card/daily-validation/runs — recent runs with their decision trail (audit). */
router.get('/daily-validation/runs', async (req, res) => {
  try {
    res.json({ success: true, runs: await listExtractionRuns(getPool(), { status: req.query.status, limit: req.query.limit }) });
  } catch (error) {
    pipelineFailure(res, error, 'daily-validation/runs');
  }
});

/** POST /api/rate-card/daily-validation/:id/approve (admin) — body.effectiveDate is required when the marketplace did not document one. */
router.post('/daily-validation/:id/approve', async (req, res) => {
  try {
    const result = await approveRateCardExtraction(getPool(), req.params.id, { approvedBy: req.user?.email, effectiveDate: req.body?.effectiveDate });
    res.json({ success: true, result });
  } catch (error) {
    pipelineFailure(res, error, 'daily-validation/approve');
  }
});

router.post('/daily-validation/:id/reject', async (req, res) => {
  try {
    const result = await rejectRateCardExtraction(getPool(), req.params.id, { rejectedBy: req.user?.email, reason: req.body?.reason });
    res.json({ success: true, result });
  } catch (error) {
    pipelineFailure(res, error, 'daily-validation/reject');
  }
});

/** POST /api/rate-card/notifications/retry (admin) — raise alerts for unalerted runs, then deliver anything due. */
router.post('/notifications/retry', async (_req, res) => {
  try {
    const pool = getPool();
    const swept = await sweepExtractionAlerts(pool);
    // A failing missed-run or fee-signal check must not stop delivery of what is already queued.
    const missed = await alertMissedExtractions(pool).catch(error => { console.warn('[notifications/retry] missed-run check failed:', error.message); return null; });
    const feeSignals = await alertPendingFeeSignals(pool);
    const delivered = await dispatchRateCardAlerts(pool);
    res.json({ success: true, swept, missed, feeSignals, delivered });
  } catch (error) {
    pipelineFailure(res, error, 'notifications/retry');
  }
});

/** GET /api/rate-card/fee-signals?status=open|acknowledged — fees seen that the rate card does not model. */
router.get('/fee-signals', async (req, res) => {
  try {
    res.json({ success: true, signals: await listFeeSignals(getPool(), { status: req.query.status, limit: req.query.limit }) });
  } catch (error) {
    pipelineFailure(res, error, 'fee-signals');
  }
});

/** POST /api/rate-card/fee-signals/:id/acknowledge (admin, via rateCardAccessGuard). */
router.post('/fee-signals/:id/acknowledge', async (req, res) => {
  const id = /^[1-9]\d{0,17}$/.test(req.params.id) ? req.params.id : null;
  if (!id) return res.status(400).json({ success: false, error: 'Signal id must be a positive integer.', code: 'INVALID_ID' });
  try {
    const signal = await acknowledgeFeeSignal(getPool(), id, req.user?.email);
    if (!signal) return res.status(404).json({ success: false, error: 'Fee signal not found.', code: 'NOT_FOUND' });
    res.json({ success: true, signal });
  } catch (error) {
    pipelineFailure(res, error, 'fee-signals/acknowledge');
  }
});

export default router;
