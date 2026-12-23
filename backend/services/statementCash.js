// Money in a bank transfer that sits outside any order settlement, for the Statements "Bank receipts by payment month" view.
import { CATEGORY_CASE_SQL } from './amazonSettlementReports.js';

/**
 * Signed (line_date, kind 'ads' | 'storage' | 'other', amount) rows for one marketplace filter ('' = all), or null when it
 * has none. Meesho has its own lines (meeshoNonOrderLinesSql). Each WHERE is the complement of what unified_settlements
 * takes from the same table, so no line is counted twice.
 * shortcut: the Flipkart workbook's MP Fee Rebate, Value Added Services, TCS_Recovery and TDS sheets are not imported, so
 * they are missing here; add them when the importer stores them.
 */
export function nonOrderCashLinesSql(marketplace) {
  const parts = [];
  if (!marketplace || marketplace === 'flipkart') {
    for (const [table, kind] of [['fk_ads', 'ads'], ['fk_google_ads', 'ads'], ['fk_storage_recall', 'storage'], ['fk_spf_claims', 'other']]) {
      parts.push(`SELECT payment_date AS line_date, '${kind}' AS kind, settlement_value AS amount FROM ${table}`);
    }
  }
  if (!marketplace || marketplace === 'amazon') {
    parts.push(`
      SELECT posted_date AS line_date, CASE WHEN category = 'ads_billing' THEN 'ads' WHEN category IN ('storage_fee', 'removal_fee') THEN 'storage' ELSE 'other' END AS kind, amount
      FROM (SELECT posted_date, amount, ${CATEGORY_CASE_SQL} AS category FROM amazon_settlement_lines
            WHERE (order_id ~ '^\\d{3}-\\d{7}-\\d{7}$') IS NOT TRUE) a`);
  }
  if (!marketplace || marketplace.startsWith('myntra')) {
    const account = marketplace === 'myntra_vb' ? "AND COALESCE(seller_account, 'myntra_vb') = 'myntra_vb'"
      : marketplace === 'myntra_ej' ? "AND seller_account = 'myntra_ej'" : '';
    parts.push(`
      SELECT payment_date AS line_date, 'other' AS kind, amount_received AS amount FROM mp_invoices
      WHERE marketplace = 'myntra' AND (order_type = 'nod' OR order_release_id IS NULL OR order_line_id IS NULL) ${account}`);
  }
  return parts.length ? parts.join('\n      UNION ALL ') : null;
}
