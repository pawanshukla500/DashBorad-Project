// Older Upload screens posted Meesho orders/returns to the Flipkart-shaped /orders and /returns routes.
// Those files have Sub Order No / Quantity, not Order Item ID / QTY / Amount, so the generic mapper
// rejected them. This bridge detects a Meesho workbook and imports it through the native pipeline,
// returning the { inserted, updated, skipped, total } shape the generic Upload page already understands.
import { parseSpreadsheet } from '../spreadsheetWorker.js';
import { ingestMeeshoFile, MeeshoImportError, PARSE_OPTIONS } from './ingest.js';
import { detectMeeshoKind } from './detect.js';
import { MeeshoJobError, resolveMeeshoAccount } from './jobs.js';
import { sanitizeUploadFileName } from '../../utils/uploadSecurity.js';

const marketplaceOf = req => String(req.body?.marketplace || '').trim().toLowerCase();

function genericResult(result) {
  const totals = result.rowTotals || {};
  const skipped = (totals.rejected || 0) + (totals.conflict || 0) + (totals.duplicate || 0);
  const total = ['inserted', 'updated', 'unchanged', 'duplicate', 'rejected', 'conflict']
    .reduce((sum, key) => sum + (totals[key] || 0), 0);
  return {
    ok: true,
    marketplace: 'meesho',
    inserted: totals.inserted ?? 0,
    updated: totals.updated ?? 0,
    skipped,
    total,
    unchanged: totals.unchanged ?? 0,
    logId: result.uploadLogId ?? null,
    native: true,
    dataset: result.dataset,
    periodStart: result.periodStart ?? null,
    periodEnd: result.periodEnd ?? null,
  };
}

/**
 * If this upload is a Meesho file (by marketplace or by headers), import it natively and write the response.
 * @returns {Promise<boolean>} true when the response was sent
 */
export async function handleMeeshoGenericUpload(req, res, dataset, pool) {
  const marketplace = marketplaceOf(req);
  let sheets;
  try {
    const book = await parseSpreadsheet(req.file.buffer, PARSE_OPTIONS);
    sheets = book.Sheets;
  } catch (error) {
    if (marketplace !== 'meesho') return false;
    res.status(400).json({ error: `The file could not be read as a spreadsheet (${String(error?.message ?? error).slice(0, 160)}).` });
    return true;
  }

  const kind = detectMeeshoKind(sheets);
  if (marketplace !== 'meesho' && kind !== dataset) return false;
  if (kind && kind !== dataset) {
    res.status(400).json({
      error: `This workbook looks like a Meesho ${kind} file. Choose Meesho and the matching dataset (Sales / orders, Returns, or Settlement), then upload it again.`,
    });
    return true;
  }

  try {
    const account = await resolveMeeshoAccount(pool, req.body?.seller_account ?? req.query?.seller_account);
    const result = await ingestMeeshoFile(pool, {
      account,
      dataset,
      buffer: req.file.buffer,
      fileName: sanitizeUploadFileName(req.file.originalname),
      fileSize: req.file.size ?? req.file.buffer.length,
    });
    if (result.finalStatus === 'failed' || result.needsReview) {
      res.status(400).json({ error: result.error || 'The Meesho file could not be imported.', result });
      return true;
    }
    res.json(genericResult(result));
    return true;
  } catch (error) {
    if (error instanceof MeeshoJobError) {
      res.status(error.status).json({ error: error.message });
      return true;
    }
    if (error instanceof MeeshoImportError) {
      res.status(error.status || 400).json({ error: error.message });
      return true;
    }
    throw error;
  }
}
