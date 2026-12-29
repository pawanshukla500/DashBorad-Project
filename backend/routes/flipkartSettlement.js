import express  from 'express';
import multer   from 'multer';
import { getPool, isDbConfigured } from '../db/index.js';
import { buildDateFormatMap, normalizeSqlDate, summarizeDateFormats } from '../utils/dateNormalizer.js';
import { logUpload } from '../services/uploadLog.js';
import { forEachDbBatch, UPLOAD_BATCH_SIZE } from '../utils/dbBatch.js';
import { optionalNumber as num, optionalString as str } from '../utils/valueParsers.js';
import { clearSkuSettlementBenchmarkCache } from '../services/skuSettlementBenchmark.js';
import { notifySkuSettlementBenchmarkAfterImport } from '../services/skuSettlementNotifications.js';
import { refreshOrderSettlementTotals } from '../services/orderSettlementTotals.js';
import { invalidateReportCache } from '../services/reportCache.js';
import { runTrackedJob, sharedJob } from '../services/jobState.js';
import { parseSpreadsheet } from '../services/spreadsheetWorker.js';
import { recordFeeSignals } from '../services/feeSignals.js';
import { spreadsheetFileFilter } from '../utils/uploadSecurity.js';

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024, files: 1, fields: 10, parts: 20 },
  fileFilter: spreadsheetFileFilter,
});

// Workbook sheets this import reads, keyed by the upload's sheetKey. No other
// sheet of the (up to 50 MB) settlement workbook is parsed.
const SETTLEMENT_SHEETS = {
  orders: 'Orders',
  spf: 'Non_Order_SPF',
  storage: 'Storage_Recall',
  ads: 'Ads',
  google_ads: 'Google Ads Services',
};
// sheet_to_json options for every settlement sheet
const SHEET_ROWS = { header: 1, defval: '', blankrows: false, raw: false };

// ── Helpers ────────────────────────────────────────────────────────────────────
function normalize(s) { return (s + '').toLowerCase().replace(/[^a-z0-9]/g, ''); }
function int(v)  { const n = num(v); return n === null || !Number.isInteger(n) ? null : n; }
function dt(v, hint) { return normalizeSqlDate(v, hint); }
function isInvalidNumber(raw, parsed) { return str(raw) != null && parsed == null; }

// Build normalized-header → column-index map from a sheet's rows (SHEET_ROWS)
function buildColIdx(rows, headerRowNum = 1) {
  const headerRow = (rows[headerRowNum] || []).map(h => (h + '').replace(/\r\n/g, ' ').trim());
  const colIdx = {};
  headerRow.forEach((h, i) => { if (h) colIdx[normalize(h)] = i; });
  return { colIdx, headers: headerRow, data: rows.slice(headerRowNum + 1).filter(r => r.some(c => c !== '' && c !== null)) };
}

// Find column index: exact normalized match first, then startsWith
function ci(colIdx, normPrefix) {
  if (colIdx[normPrefix] !== undefined) return colIdx[normPrefix];
  const hit = Object.keys(colIdx).find(k => k.startsWith(normPrefix));
  return hit !== undefined ? colIdx[hit] : -1;
}

// Get field value from a data row
function gv(row, colIdx, normPrefix) {
  const idx = ci(colIdx, normPrefix);
  return idx >= 0 ? (row[idx] ?? '') : '';
}

function labelFromPrefix(prefix) {
  return prefix.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/date$/i, ' date');
}

async function getSheetDateFormats(data, getter, datePrefixes) {
  return buildDateFormatMap({
    rows: data,
    dateFields: datePrefixes.map(key => ({ key, label: labelFromPrefix(key) })),
    valueFor: (row, key) => getter(row, key),
  });
}

// A header's name without its unit / format tail: everything from the first unit
// marker on ("(Rs.)", "(%)", "(kgs)", "(In Kgs)", "= SUM(J:R)") is format text.
const HEADER_FORMAT_TAIL = /\s*(\((?:rs\.?|inr|%|kgs?|in kgs?)\)|=).*$/is;
export function headerStem(header) {
  return normalize(String(header ?? '').replace(HEADER_FORMAT_TAIL, ''));
}

// Report headers that are not known (new deductions). Reporting only: value mapping
// still uses the prefix lookups above. An exact stem match is required, so a new
// "Marketplace Fee Adjustment (Rs.)" is not hidden behind the known "Marketplace Fee".
export function findUnknownCols(headers, knownStems) {
  return headers.filter(h => String(h ?? '').trim() && !knownStems.has(headerStem(h)));
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
// Release the event loop so other HTTP requests can be served between chunks
const yieldToEventLoop = () => new Promise(resolve => setImmediate(resolve));

// Generic batched INSERT for pg — positional params, large batches (pg limit: 65535)
async function batchSimpleInsert(pool, table, colDefs, rows) {
  if (!rows.length) return 0;
  const colNames = colDefs.map(([n]) => n).join(', ');
  let inserted   = 0;

  // One attempt per statement. Re-running a single INSERT after a connection
  // error could duplicate rows that had already committed, and inside a
  // transaction it can never succeed; replaceNeftRows retries the whole
  // (idempotent) replacement instead.
  await forEachDbBatch(rows, colDefs.length, async batch => {
    const values = [];
    const valueGroups = batch.map((row) => {
      const startIdx = values.length;
      values.push(...row);
      return `(${row.map((_, ci) => `$${startIdx + ci + 1}`).join(', ')})`;
    });
    await pool.query(`INSERT INTO ${table} (${colNames}) VALUES ${valueGroups.join(', ')}`, values);
    inserted += batch.length;
  });
  return inserted;
}

// autoWiden is a no-op in PostgreSQL — all string columns are TEXT (no length limit)
async function autoWiden() { return false; }

const TRANSIENT_DB_ERROR = /econnreset|connection|timeout|terminat/i;

/**
 * Replace a sheet's rows for the uploaded NEFT ids in ONE transaction. The
 * SPF, Storage & Recall, Ads and Google Ads sheets used to DELETE and then
 * INSERT as separate auto-committed statements: an insert failure left the
 * NEFT's old rows deleted and nothing in their place. Deleting by NEFT id makes
 * the replacement idempotent, so a transient connection failure retries the
 * whole transaction (never a single statement, which could double rows).
 */
// Transaction-scoped lock per settlement sheet table. Taken before the
// settlement-totals lock (refreshOrderSettlementTotals), never after it.
async function lockNeftReplacement(client, table) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`fk_neft_replace:${table}`]);
}

async function replaceNeftRows(pool, table, colDefs, records, neftIds) {
  for (let attempt = 1; ; attempt++) {
    const client = await pool.connect();
    let releaseError;
    try {
      await client.query('BEGIN');
      // Serialize replacements of the same sheet: two overlapping uploads could
      // otherwise both DELETE before either INSERTs and commit the union.
      await lockNeftReplacement(client, table);
      await deleteByNeftIds(client, table, neftIds);
      const inserted = await batchSimpleInsert(client, table, colDefs, records);
      await client.query('COMMIT');
      return inserted;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      const transient = TRANSIENT_DB_ERROR.test(error?.message || '');
      if (transient) releaseError = error;
      if (!transient || attempt >= 3) throw error;
    } finally {
      client.release(releaseError);
    }
    await sleep(3000 * attempt);
  }
}

// Delete existing rows by NEFT IDs (before re-inserting) to support re-uploads
async function deleteByNeftIds(pool, tableName, neftIds) {
  if (!neftIds.length) return;
  await forEachDbBatch(neftIds, 1, async batch => {
    await pool.query(`DELETE FROM ${tableName} WHERE neft_id = ANY($1)`, [batch]);
  }, { preferredSize: UPLOAD_BATCH_SIZE });
}

// ── Column definitions for fk_settlement_orders bulk insert ───────────────────
const ORDER_COLS = [
  ['neft_id'],                 ['neft_type'],               ['payment_date'],
  ['bank_settlement'],         ['input_gst_tcs'],           ['income_tax_credits'],
  ['order_id'],                ['order_item_id'],           ['sale_amount'],
  ['total_offer_amount'],      ['my_share'],                ['customer_addons'],
  ['marketplace_fee'],         ['taxes'],                   ['offer_adjustments'],
  ['protection_fund'],         ['refund'],                  ['tier'],
  ['commission_rate'],         ['commission'],              ['fixed_fee'],
  ['collection_fee'],          ['pick_pack_fee'],           ['shipping_fee'],
  ['reverse_shipping'],        ['no_cost_emi_fee'],         ['installation_fee'],
  ['tech_visit_fee'],          ['uninstallation_fee'],      ['customer_addon_recovery'],
  ['franchise_fee'],           ['shopsy_marketing_fee'],    ['cancellation_fee'],
  ['tcs'],                     ['tds'],                     ['gst_on_mp_fees'],
  ['offer_amount_discount_mp'],['item_gst_rate'],           ['discount_mp_fees'],
  ['gst_on_discount'],         ['total_discount_mp_fee'],   ['offer_adjustment_detail'],
  ['dead_weight'],             ['dimensions'],              ['volumetric_weight'],
  ['chargeable_weight_source'],['chargeable_weight_type'],  ['chargeable_weight_slab'],
  ['shipping_zone'],           ['order_date'],              ['dispatch_date'],
  ['fulfilment_type'],         ['seller_sku'],              ['quantity'],
  ['product_sub_category'],    ['additional_info'],         ['return_type'],
  ['shopsy_order'],            ['item_return_status'],      ['invoice_id'],
  ['invoice_date'],            ['marketplace'],
];

// Header stems (headerStem) of every Orders sheet column the import knows, used only
// to report new columns. Keep in step with the value lookups in insertOrders.
export const ORDERS_KNOWN_HEADER_STEMS = new Set([
  'neftid','nefttype','paymentdate','banksettlementvalue','inputgsttcscredits','incometaxcredits',
  'orderid','orderitemid','saleamount','totalofferamount','myshare',
  'customeraddonsamount','marketplacefee','taxes','offeradjustments',
  'protectionfund','refund','tier','commissionrate','commission',
  'fixedfee','collectionfee','pickandpackfee','shippingfee','reverseshippingfee',
  'nocostemifeereimbursement','installationfee','techvisitfee','uninstallationpackagingfee',
  'customeraddonsamountrecovery','franchisefee','shopsymarketingfee','productcancellationfee',
  'tcs','tds','gstonmpfees','offeramountsettledasdiscountinmpfee','itemgstrate',
  'discountinmpfees','gstondiscount','totaldiscountinmpfee','offeradjustment',
  'deadweight','lengthbreadthheight','volumetricweight','chargeableweightsource',
  'chargeableweighttype','chargeablewtslab','shippingzone','orderdate','dispatchdate',
  'fulfilmenttype','sellersku','quantity','productsubcategory','additionalinformation',
  'returntype','shopsyorder','itemreturnstatus','invoiceid','invoicedate',
]);

// ── Insert Orders sheet (bulk insert for performance with 30K rows) ───────────
async function insertOrders(pool, sheetRows, marketplace, onProgress) {
  const { colIdx, headers, data } = buildColIdx(sheetRows, 1);

  // Detect unknown columns and report them, with how often they carry a value
  const newDeductions = findUnknownCols(headers, ORDERS_KNOWN_HEADER_STEMS).map(header => {
    const i = headers.indexOf(header);
    let nonZeroRows = 0, total = 0;
    for (const row of data) {
      const n = num(row[i]);
      if (n) { nonZeroRows++; total += n; }
    }
    return { header, nonZeroRows, total: Math.round(total * 100) / 100 };
  });

  if (!data.length) return { inserted: 0, skipped: 0, newColumns: newDeductions };

  // Parse before deleting prior rows. A malformed replacement file must never
  // erase a previously reconciled settlement batch.
  const g = (row, pfx) => gv(row, colIdx, pfx);
  const dateFormats = await getSheetDateFormats(data, g, ['paymentdate', 'orderdate', 'dispatchdate', 'invoicedate']);

  // Parse all rows into records — yield every 500 rows so other requests aren't blocked
  let skipped = 0;
  const records = [];
  const invalidNeftIds = new Set();
  for (let _i = 0; _i < data.length; _i++) {
    if (_i % 500 === 0) await yieldToEventLoop();
    const row = data[_i];
    const neftId = str(g(row, 'neftid'));
    const orderId = str(g(row, 'orderid'));
    const orderItemId = str(g(row, 'orderitemid'));
    const paymentRaw = g(row, 'paymentdate');
    const paymentDate = dt(paymentRaw, dateFormats.paymentdate);
    const bankRaw = g(row, 'banksettlementvalue');
    const bankSettlement = num(bankRaw);
    const saleRaw = g(row, 'saleamountrs');
    const saleAmount = num(saleRaw);
    if (!neftId || !orderId || !orderItemId || !paymentDate || isInvalidNumber(bankRaw, bankSettlement) || isInvalidNumber(saleRaw, saleAmount)) {
      if (neftId) invalidNeftIds.add(neftId);
      skipped++;
      continue;
    }
    try {
      records.push([
        neftId,
        str(g(row, 'nefttype')),
        paymentDate,
        bankSettlement,
        num(g(row, 'inputgsttcs')),
        num(g(row, 'incometaxcredits')),
        orderId,
        orderItemId,
        saleAmount,
        num(g(row, 'totalofferamountrs')),
        num(g(row, 'mysharers')),
        num(g(row, 'customeraddonsamountrs')),
        num(g(row, 'marketplacefee')),
        num(g(row, 'taxesrs')),
        num(g(row, 'offeradjustmentsrs')),
        num(g(row, 'protectionfundrs')),
        num(g(row, 'refundrs')),
        str(g(row, 'tier')),
        num(g(row, 'commissionrate')),
        num(g(row, 'commissionrs')),
        num(g(row, 'fixedfeers')),
        num(g(row, 'collectionfeers')),
        num(g(row, 'pickandpackfeers')),
        num(g(row, 'shippingfeers')),
        num(g(row, 'reverseshippingfeers')),
        num(g(row, 'nocostemi')),
        num(g(row, 'installationfeers')),
        num(g(row, 'techvisitfee')),
        num(g(row, 'uninstallation')),
        num(g(row, 'customeraddonsamountrecovery')),
        num(g(row, 'franchisefeers')),
        num(g(row, 'shopsymarketing')),
        num(g(row, 'productcancellation')),
        num(g(row, 'tcsrs')),
        num(g(row, 'tdsrs')),
        num(g(row, 'gstonmpfees')),
        num(g(row, 'offeramountsettled')),
        num(g(row, 'itemgstrate')),
        num(g(row, 'discountinmpfees')),
        num(g(row, 'gstondiscount')),
        num(g(row, 'totaldiscountinmpfee')),
        num(g(row, 'offeradjustmentrs')),
        num(g(row, 'deadweight')),
        str(g(row, 'lengthbreadth')),
        num(g(row, 'volumetricweight')),
        str(g(row, 'chargeableweightsource')),
        str(g(row, 'chargeableweighttype')),
        str(g(row, 'chargeablewtslab')),
        str(g(row, 'shippingzone')),
        dt(g(row, 'orderdate'), dateFormats.orderdate),
        dt(g(row, 'dispatchdate'), dateFormats.dispatchdate),
        str(g(row, 'fulfilmenttype')),
        str(g(row, 'sellersku')),
        int(g(row, 'quantity')),
        str(g(row, 'productsubcategory')),
        str(g(row, 'additionalinformation')),
        str(g(row, 'returntype')),
        str(g(row, 'shopsyorder')),
        str(g(row, 'itemreturnstatus')),
        str(g(row, 'invoiceid')),
        dt(g(row, 'invoicedate'), dateFormats.invoicedate),
        marketplace,
      ]);
    } catch { skipped++; }
  }

  // An upload is an atomic replacement at NEFT level: one malformed line means
  // we retain the old NEFT batch rather than replacing it with partial data.
  const safeRecords = records.filter(record => !invalidNeftIds.has(record[0]));
  skipped += records.length - safeRecords.length;
  const neftIds = [...new Set(safeRecords.map(record => record[0]).filter(Boolean))];
  if (!safeRecords.length) throw new Error('No valid Orders rows were found; existing settlement data was left unchanged.');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Re-uploading a NEFT is an all-or-nothing replacement. The compact
    // dashboard totals are refreshed in the same transaction, so no tab can
    // observe a mixture of old rows and a new read model.
    await lockNeftReplacement(client, 'fk_settlement_orders');
    await deleteByNeftIds(client, 'fk_settlement_orders', neftIds);
    const inserted = await batchSimpleInsert(client, 'fk_settlement_orders', ORDER_COLS, safeRecords);
    await refreshOrderSettlementTotals(client);
    await client.query('COMMIT');
    if (onProgress) onProgress(inserted, safeRecords.length);
    console.log(`[FK] Orders: ${inserted} rows inserted, ${skipped} skipped`);
    return { inserted, skipped, newColumns: newDeductions, dateFormats: summarizeDateFormats(dateFormats) };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// ── Insert Non_Order_SPF sheet ─────────────────────────────────────────────────
const SPF_COLS = [
  ['neft_id'], ['payment_date'], ['settlement_value'], ['claim_id'],
  ['order_item_id'], ['status'],
  ['protection_reason'], ['seller_sku'], ['fsn'], ['selling_price'],
  ['warehouse_id'], ['marketplace'],
];

// Flipkart reuses the same claim_id across multiple NEFT cycles (deduction + credit for same claim).
// Auto-migrate: replace single-column UNIQUE(claim_id) with composite UNIQUE(claim_id, neft_id).
let _spfConstraintFixed = false;
async function ensureSpfConstraint(pool) {
  if (_spfConstraintFixed) return;
  _spfConstraintFixed = true;
  try {
    await pool.query(`ALTER TABLE fk_spf_claims DROP CONSTRAINT IF EXISTS "UQ_fk_spf_claim"`);
    const { rows } = await pool.query(
      `SELECT 1 FROM pg_constraint WHERE conname = 'UQ_fk_spf_claim_neft' AND conrelid = 'fk_spf_claims'::regclass`
    );
    if (!rows.length) {
      await pool.query(`ALTER TABLE fk_spf_claims ADD CONSTRAINT "UQ_fk_spf_claim_neft" UNIQUE (claim_id, neft_id)`);
    }
    console.log('[DB] fk_spf_claims constraint: unique on (claim_id, neft_id)');
  } catch (e) {
    _spfConstraintFixed = false;
    throw e;
  }
}

async function insertSpfClaims(pool, sheetRows, marketplace) {
  await ensureSpfConstraint(pool);
  const { colIdx, data } = buildColIdx(sheetRows, 1);
  if (!data.length) return { inserted: 0, skipped: 0 };
  const g = (row, pfx) => gv(row, colIdx, pfx);
  const dateFormats = await getSheetDateFormats(data, g, ['paymentdate']);

  let skipped = 0;
  const records = [];
  for (let i = 0; i < data.length; i++) {
    if (i % 500 === 0) await yieldToEventLoop();
    const row = data[i];
    const claimId = str(g(row, 'claimid'));
    if (!claimId) { skipped++; continue; }
    // A claim without a NEFT id cannot be replaced on re-import (the delete is
    // by NEFT and UNIQUE (claim_id, neft_id) never conflicts on NULL), so it
    // would be inserted again on every upload and double-counted. Skip it,
    // like the other NEFT sheets do.
    if (!str(g(row, 'neftid'))) { skipped++; continue; }
    const orderItemId = str(g(row, 'orderitemid')) || str(g(row, 'orderitem'));
    const claimStatus = str(g(row, 'status')) || str(g(row, 'claimstatus'));
    records.push([str(g(row,'neftid')), dt(g(row,'paymentdate'),dateFormats.paymentdate),
      num(g(row,'settlementvalue')), claimId, orderItemId, claimStatus, str(g(row,'protectionreason')),
      str(g(row,'sellersku')), str(g(row,'fsn')), num(g(row,'sellingprice')),
      str(g(row,'warehouseid')), marketplace]);
  }
  const neftIds = [...new Set(records.map(record => record[0]).filter(Boolean))];
  if (!records.length) throw new Error('No valid SPF claim rows were found; existing claim data was left unchanged.');
  const inserted = await replaceNeftRows(pool, 'fk_spf_claims', SPF_COLS, records, neftIds);
  return { inserted, skipped, dateFormats: summarizeDateFormats(dateFormats) };
}

// ── Insert Storage_Recall sheet ────────────────────────────────────────────────
const SR_COLS = [
  ['neft_id'], ['payment_date'], ['settlement_value'], ['service_name'],
  ['listing_id'], ['recall_id'], ['warehouse_state'], ['fsn'],
  ['marketplace_fees'], ['gst_fees'], ['removal_fee_units'], ['removal_fee'],
  ['storage_fee_units'], ['storage_fee'], ['sellable_regular_units'], ['sellable_regular'],
  ['unsellable_regular_units'], ['unsellable_regular'], ['product_sub_category'],
  ['dead_weight'], ['volumetric_weight'], ['chargeable_weight_slab'], ['marketplace'],
];
async function insertStorageRecall(pool, sheetRows, marketplace) {
  const { colIdx, data } = buildColIdx(sheetRows, 1);
  if (!data.length) return { inserted: 0, skipped: 0 };
  const g = (row, pfx) => gv(row, colIdx, pfx);
  const dateFormats = await getSheetDateFormats(data, g, ['paymentdate']);

  let skipped = 0;
  const records = [];
  for (let i = 0; i < data.length; i++) {
    if (i % 500 === 0) await yieldToEventLoop();
    const row = data[i];
    const neftId = str(g(row, 'neftid'));
    if (!neftId) { skipped++; continue; }
    records.push([neftId, dt(g(row,'paymentdate'),dateFormats.paymentdate),
      num(g(row,'settlementvalue')), str(g(row,'servicename')), str(g(row,'listingid')),
      str(g(row,'recallid')), str(g(row,'warehousestate')), str(g(row,'fsn')),
      num(g(row,'marketplacefees')), num(g(row,'gstonstorage')),
      num(g(row,'removalfeeunits')), num(g(row,'removalfee')),
      num(g(row,'storagefeeunits')), num(g(row,'storagefee')),
      num(g(row,'sellableregularstorageu')), num(g(row,'sellableregularstorage')),
      num(g(row,'unsellableregularstorageu')), num(g(row,'unsellableregularstorage')),
      str(g(row,'productsubcategory')), num(g(row,'deadweight')),
      num(g(row,'volumetricweight')), str(g(row,'chargeablewt')), marketplace]);
  }
  const neftIds = [...new Set(records.map(record => record[0]).filter(Boolean))];
  if (!records.length) throw new Error('No valid Storage & Recall rows were found; existing data was left unchanged.');
  const inserted = await replaceNeftRows(pool, 'fk_storage_recall', SR_COLS, records, neftIds);
  return { inserted, skipped, dateFormats: summarizeDateFormats(dateFormats) };
}

// ── Insert Ads sheet ───────────────────────────────────────────────────────────
const ADS_COLS = [
  ['neft_id'], ['payment_date'], ['settlement_value'], ['transaction_type'],
  ['campaign_id'], ['wallet_redeem'], ['wallet_redeem_reversal'], ['wallet_topup'],
  ['wallet_refund'], ['gst_on_ads'], ['marketplace'],
];
async function insertAds(pool, sheetRows, marketplace) {
  const { colIdx, data } = buildColIdx(sheetRows, 1);
  if (!data.length) return { inserted: 0, skipped: 0 };
  const g = (row, pfx) => gv(row, colIdx, pfx);
  const dateFormats = await getSheetDateFormats(data, g, ['paymentdate']);

  let skipped = 0;
  const records = [];
  for (let i = 0; i < data.length; i++) {
    if (i % 500 === 0) await yieldToEventLoop();
    const row = data[i];
    const neftId = str(g(row, 'neftid'));
    if (!neftId) { skipped++; continue; }
    records.push([neftId, dt(g(row,'paymentdate'),dateFormats.paymentdate),
      num(g(row,'settlementvalue')), str(g(row,'type')), str(g(row,'campaign')),
      num(g(row,'walletredeem')), num(g(row,'walletredeemreversal')),
      num(g(row,'wallettopup')), num(g(row,'walletrefund')),
      num(g(row,'gstonads')), marketplace]);
  }
  const neftIds = [...new Set(records.map(record => record[0]).filter(Boolean))];
  if (!records.length) throw new Error('No valid Ads rows were found; existing data was left unchanged.');
  const inserted = await replaceNeftRows(pool, 'fk_ads', ADS_COLS, records, neftIds);
  return { inserted, skipped, dateFormats: summarizeDateFormats(dateFormats) };
}

// ── Insert Google Ads Services sheet ──────────────────────────────────────────
const GA_COLS = [
  ['neft_id'], ['payment_date'], ['settlement_value'], ['service_name'],
  ['service_details'], ['service_order_id'], ['purchase_date'], ['total_amount'],
  ['service_amount'], ['gst_on_service'], ['marketplace'],
];
async function insertGoogleAds(pool, sheetRows, marketplace) {
  const { colIdx, data } = buildColIdx(sheetRows, 1);
  if (!data.length) return { inserted: 0, skipped: 0 };
  const g = (row, pfx) => gv(row, colIdx, pfx);
  const dateFormats = await getSheetDateFormats(data, g, ['paymentdate', 'purchasedate']);

  let skipped = 0;
  const records = [];
  for (let i = 0; i < data.length; i++) {
    if (i % 500 === 0) await yieldToEventLoop();
    const row = data[i];
    const neftId = str(g(row, 'neftid'));
    if (!neftId) { skipped++; continue; }
    records.push([neftId, dt(g(row,'paymentdate'),dateFormats.paymentdate),
      num(g(row,'settlementvalue')), str(g(row,'servicename')), str(g(row,'servicedetails')),
      str(g(row,'serviceorderid')), dt(g(row,'purchasedate'),dateFormats.purchasedate),
      num(g(row,'totalamount')), num(g(row,'serviceamount')),
      num(g(row,'gstonservice')), marketplace]);
  }
  const neftIds = [...new Set(records.map(record => record[0]).filter(Boolean))];
  if (!records.length) throw new Error('No valid Google Ads rows were found; existing data was left unchanged.');
  const inserted = await replaceNeftRows(pool, 'fk_google_ads', GA_COLS, records, neftIds);
  return { inserted, skipped, dateFormats: summarizeDateFormats(dateFormats) };
}

// Workbook sheets the import knowingly does not read (statutory / help sheets).
const KNOWN_SKIPPED_SHEETS = ['MP Fee Rebate','Value Added Services','TCS_Recovery','TDS','GST_Details','Report Help','Summary of report'];

/** Sheets neither parsed nor knowingly skipped: a new sheet may carry a new deduction. */
export function findNewSheets(sheetNames = []) {
  const known = new Set([...Object.values(SETTLEMENT_SHEETS), ...KNOWN_SKIPPED_SHEETS].map(normalize));
  return sheetNames.filter(name => String(name ?? '').trim() && !known.has(normalize(name)));
}

/** New Orders columns and new sheets as fee signals (location = sheet, label = original name). */
export function feeSignalsFromUpload(newColumns = [], newSheets = []) {
  return [
    // Identity is the format-free name: column-letter formulas in headers ('= SUM(J:R)') shift when Flipkart
    // inserts a column, which must not make a known new fee look new again. The raw header stays in the sample.
    ...(newColumns || []).map(c => ({ location: SETTLEMENT_SHEETS.orders,
      label: String(c.header ?? '').replace(HEADER_FORMAT_TAIL, '').replace(/\s+/g, ' ').trim() || String(c.header ?? '').trim(),
      sample: { sheet: SETTLEMENT_SHEETS.orders, header: c.header, nonZeroRows: c.nonZeroRows, total: c.total } })),
    ...(newSheets || []).map(name => ({ location: 'workbook', label: name, sample: { sheet: name, header: null } })),
  ];
}

// ── Main endpoint ──────────────────────────────────────────────────────────────
// POST /api/upload/flipkart-settlement
// ── In-process job store (survives across requests, cleared after 5 min) ─────
const jobs = new Map();

// '' and 'all' import every sheet; anything else must name one of them.
function isSettlementSheetKey(sheetKey) {
  return sheetKey === '' || sheetKey === 'all'
    || (typeof sheetKey === 'string' && Object.hasOwn(SETTLEMENT_SHEETS, sheetKey));
}

// Sheets to parse for a valid sheetKey
function settlementSheets(sheetKey) {
  const only = sheetKey || 'all';
  return only === 'all' ? Object.values(SETTLEMENT_SHEETS) : [SETTLEMENT_SHEETS[only]];
}

// wb: parseSpreadsheet result ({ SheetNames, Sheets: rows by sheet name })
// sheetKey: 'orders'|'spf'|'storage'|'ads'|'google_ads'|'' (empty = all)
async function processAllSheets(jobId, pool, wb, marketplace, filename, sheetKey = '') {
  const job = jobs.get(jobId);
  const results = {};
  const newColumnsFound = [];
  let mainLogId = null;
  const only = sheetKey || 'all';

  try {
    if ((only === 'all' || only === 'orders') && wb.Sheets[SETTLEMENT_SHEETS.orders]) {
      job.sheet = 'Orders (all deductions)'; job.sheetDone = 0; job.sheetTotal = 0;
      const r = await insertOrders(pool, wb.Sheets[SETTLEMENT_SHEETS.orders], marketplace, (done, total) => {
        job.sheetDone = done; job.sheetTotal = total;
      });
      results.orders = r;
      if (r.newColumns?.length) newColumnsFound.push(...r.newColumns.map(c => `Orders/${c.header}`));
      mainLogId = await logUpload(pool, 'fk_settlement_orders', filename, marketplace, r.inserted, 0, r.skipped, 'ok');
    }

    if ((only === 'all' || only === 'spf') && wb.Sheets[SETTLEMENT_SHEETS.spf]) {
      job.sheet = 'Non-Order SPF claims'; job.sheetDone = 0; job.sheetTotal = 0;
      const r = await insertSpfClaims(pool, wb.Sheets[SETTLEMENT_SHEETS.spf], marketplace);
      results.spf_claims = r;
      if (r.inserted) await logUpload(pool, 'fk_spf_claims', filename, marketplace, r.inserted, 0, r.skipped, 'ok');
    }

    if ((only === 'all' || only === 'storage') && wb.Sheets[SETTLEMENT_SHEETS.storage]) {
      job.sheet = 'Storage & Recall fees'; job.sheetDone = 0; job.sheetTotal = 0;
      const r = await insertStorageRecall(pool, wb.Sheets[SETTLEMENT_SHEETS.storage], marketplace);
      results.storage_recall = r;
      if (r.inserted) await logUpload(pool, 'fk_storage_recall', filename, marketplace, r.inserted, 0, r.skipped, 'ok');
    }

    if ((only === 'all' || only === 'ads') && wb.Sheets[SETTLEMENT_SHEETS.ads]) {
      job.sheet = 'Flipkart Ads wallet'; job.sheetDone = 0; job.sheetTotal = 0;
      const r = await insertAds(pool, wb.Sheets[SETTLEMENT_SHEETS.ads], marketplace);
      results.ads = r;
      if (r.inserted) await logUpload(pool, 'fk_ads', filename, marketplace, r.inserted, 0, r.skipped, 'ok');
    }

    if ((only === 'all' || only === 'google_ads') && wb.Sheets[SETTLEMENT_SHEETS.google_ads]) {
      job.sheet = 'Google Ads billing'; job.sheetDone = 0; job.sheetTotal = 0;
      const r = await insertGoogleAds(pool, wb.Sheets[SETTLEMENT_SHEETS.google_ads], marketplace);
      results.google_ads = r;
      if (r.inserted) await logUpload(pool, 'fk_google_ads', filename, marketplace, r.inserted, 0, r.skipped, 'ok');
    }

    const skippedSheets = KNOWN_SKIPPED_SHEETS.filter(s => wb.SheetNames.includes(s));
    results.skipped_sheets = skippedSheets;
    const newSheets = findNewSheets(wb.SheetNames);
    if (newSheets.length) results.new_sheets = newSheets;

    const totalInserted = Object.values(results)
      .filter(r => typeof r === 'object' && r?.inserted !== undefined)
      .reduce((s, r) => s + (r.inserted || 0), 0);

    // The next Payment Check visit must see the newly imported settlement, not
    // the five-minute reporting cache used to reduce repeated PostgreSQL reads.
    if (results.orders?.inserted) {
      clearSkuSettlementBenchmarkCache('flipkart');
      void notifySkuSettlementBenchmarkAfterImport(pool, 'flipkart')
        .catch(error => console.warn('[sku settlement notification]', error.message));
    }

    Object.assign(job, {
      status: 'done', ok: true,
      filename, results, totalInserted,
      sheetsProcessed: Object.keys(results).filter(k => k !== 'skipped_sheets' && k !== 'new_sheets'),
      newColumnsFound: newColumnsFound.length ? newColumnsFound : undefined,
      logId: mainLogId,
    });

    // Non-fatal: alerts the admin once per new fee column / sheet and queues a rate-card scrape.
    const signals = feeSignalsFromUpload(results.orders?.newColumns, newSheets);
    if (signals.length) await recordFeeSignals(pool, { marketplace: 'flipkart', source: 'settlement_upload', signals });

  } catch (e) {
    job.status = 'error';
    job.error = e.message;
    try {
      await logUpload(getPool(), 'fk_settlement', filename, marketplace, 0, 0, 0, 'error', e.message);
    } catch {}
  }
  // Auto-expire job entry after 5 minutes
  setTimeout(() => jobs.delete(jobId), 300_000);
}

// ── POST / — respond instantly, do ALL work in background ────────────────────
router.post('/', upload.single('file'), async (req, res) => {
  if (!(await isDbConfigured())) return res.status(503).json({ error: 'Database not configured' });
  if (!req.file) return res.status(400).json({ error: 'No file provided' });

  const sheetKey = req.body.sheetKey || ''; // 'orders'|'spf'|'storage'|'ads'|'google_ads'|'' = all
  if (!isSettlementSheetKey(sheetKey)) {
    return res.status(400).json({
      error: `Unknown sheetKey. Use one of: ${Object.keys(SETTLEMENT_SHEETS).join(', ')}, or leave it empty to import every sheet.`,
    });
  }

  const marketplace = req.body.marketplace || 'flipkart';
  const filename    = req.file.originalname;
  const buffer      = req.file.buffer; // hold ref before multer GC

  const jobId = `fk_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;
  jobs.set(jobId, { status: 'processing', sheet: 'Parsing file…', sheetDone: 0, sheetTotal: 0 });

  // ← Response sent here, BEFORE any parsing or DB work
  res.json({ jobId, status: 'started' });

  // Everything below runs after the response is already delivered; tracked
  // so graceful shutdown waits for it before closing the pool.
  const job = jobs.get(jobId);
  runTrackedJob('fk-settlement', jobId, job, async () => {
    try {
      const pool = getPool();
      job.sheet = 'Reading workbook…';
      const wb = await parseSpreadsheet(buffer, {
        // dateNF: default-format Excel date cells display as US "4/5/26" text,
        // which the day-first column inference swapped or rejected. ISO text
        // is unambiguous; custom-formatted dates are unaffected.
        read: { raw: false, dateNF: 'yyyy-mm-dd' },
        sheets: settlementSheets(sheetKey),
        json: SHEET_ROWS,
        transfer: true,
      });
      await processAllSheets(jobId, pool, wb, marketplace, filename, sheetKey);
    } catch (e) {
      if (job) { job.status = 'error'; job.error = e.message; }
      try {
        await logUpload(getPool(), 'fk_settlement', filename, marketplace, 0, 0, 0, 'error', e.message);
      } catch {}
    } finally {
      // The response above cleared the report cache before any row was
      // written; reports computed during the import saw partial data.
      invalidateReportCache();
    }
  });
});

// ── GET /progress/:jobId — frontend polls this every 2s ──────────────────────
router.get('/progress/:jobId', async (req, res) => {
  const job = jobs.get(req.params.jobId) || await sharedJob(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found or expired' });
  res.json(job);
});

export default router;
