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
 * same category and seller account. A legacy row with no start date has been active
 * since before the switch, so it is closed too. It deletes nothing and keeps the
 * history. A legacy row with no dated Shopsy successor is left alone. Re-running it is
 * safe: a closed row no longer matches.
 */
export const RATE_CARD_SHOPSY_LEGACY_SCHEMA_VERSION = '2026.12.rc-shopsy-legacy-1';

const SHOPSY_KEYED_TABLES = ['rc_commission', 'rc_fixed_fee', 'rc_collection_fee', 'rc_reverse_shipping', 'rc_pick_pack'];

export async function runRateCardShopsyLegacyMigration(pool, runVersionedMigration) {
  return runVersionedMigration(pool, RATE_CARD_SHOPSY_LEGACY_SCHEMA_VERSION, async (tx) => {
    for (const table of SHOPSY_KEYED_TABLES) {
      await tx.query(`
        UPDATE ${table} AS legacy
        SET end_date = successor.first_start - 1, updated_at = NOW()
        FROM (
          SELECT category, COALESCE(NULLIF(TRIM(seller_account), ''), 'default') AS account, MIN(start_date) AS first_start
          FROM ${table}
          WHERE marketplace = 'shopsy'
          GROUP BY 1, 2
        ) AS successor
        WHERE legacy.marketplace = 'flipkart'
          AND left(legacy.category, 7) = 'shopsy_'
          AND legacy.end_date IS NULL
          AND legacy.category = successor.category
          AND COALESCE(NULLIF(TRIM(legacy.seller_account), ''), 'default') = successor.account
          AND successor.first_start IS NOT NULL
          AND (legacy.start_date IS NULL OR legacy.start_date <= successor.first_start - 1)
      `);
    }
  });
}
