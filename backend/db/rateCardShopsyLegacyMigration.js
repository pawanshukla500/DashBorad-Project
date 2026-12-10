/**
 * Shopsy rate rows keyed under marketplace 'flipkart' (`2026.12.rc-shopsy-legacy-1`).
 *
 * Shopsy rates were stored under marketplace 'flipkart' (categories `shopsy_*`) until
 * the 'shopsy' key took over on 2026-10-27. Those rows were never closed, and every
 * later run closes only rows of its own marketplace, so they stayed open. The compare
 * endpoint loads marketplace 'flipkart' for all categories, so it priced Shopsy from
 * July fees (for example reverse 0.5-1 kg at 144 instead of the current 174).
 *
 * This closes each open legacy row the day before the first dated 'shopsy' row of the
 * same category and seller account. Categories are compared in their canonical form,
 * so a legacy `shopsy_saree` closes against its `shopsy_sari` successor. A legacy row
 * with no start date has been active since before the switch, so it is closed too. It
 * deletes nothing and keeps the history. A legacy row with no dated Shopsy successor
 * is left alone. Re-running it is safe: a closed row no longer matches.
 */
import { normalizeMarketplaceCategory } from '../services/rateCard.js';

export const RATE_CARD_SHOPSY_LEGACY_SCHEMA_VERSION = '2026.12.rc-shopsy-legacy-1';

const SHOPSY_KEYED_TABLES = ['rc_commission', 'rc_fixed_fee', 'rc_collection_fee', 'rc_reverse_shipping', 'rc_pick_pack'];
const ACCOUNT = "COALESCE(NULLIF(TRIM(seller_account), ''), 'default')";
const SHOPSY_CATEGORY = /^shopsy[_\s-]+/i;
const categoryAccount = (category, account) => `${normalizeMarketplaceCategory(category, 'shopsy')}|${account}`;

export async function runRateCardShopsyLegacyMigration(pool, runVersionedMigration) {
  return runVersionedMigration(pool, RATE_CARD_SHOPSY_LEGACY_SCHEMA_VERSION, async (tx) => {
    for (const table of SHOPSY_KEYED_TABLES) {
      const successors = new Map();
      const dated = await tx.query(`
        SELECT category, ${ACCOUNT} AS account, to_char(MIN(start_date), 'YYYY-MM-DD') AS first_start
        FROM ${table}
        WHERE marketplace = 'shopsy' AND start_date IS NOT NULL
        GROUP BY category, ${ACCOUNT}`);
      for (const row of dated.rows) {
        const key = categoryAccount(row.category, row.account);
        if (!successors.has(key) || row.first_start < successors.get(key)) successors.set(key, row.first_start);
      }
      const open = await tx.query(`
        SELECT id, category, ${ACCOUNT} AS account
        FROM ${table}
        WHERE marketplace = 'flipkart' AND category ILIKE 'shopsy%' AND end_date IS NULL`);
      for (const row of open.rows) {
        const successor = SHOPSY_CATEGORY.test(row.category) && successors.get(categoryAccount(row.category, row.account));
        if (!successor) continue;
        await tx.query(`
          UPDATE ${table}
          SET end_date = $2::date - 1, updated_at = NOW()
          WHERE id = $1 AND (start_date IS NULL OR start_date <= $2::date - 1)`, [row.id, successor]);
      }
    }
  });
}
