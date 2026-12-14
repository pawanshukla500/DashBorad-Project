/**
 * Rate-card identity keys (`2026.12.rc-identity-keys-1`).
 *
 * The unique indexes behind publication must match the natural identity that
 * the planner uses (`RATE_TABLES` in `backend/services/rateCardObservationPlan.js`),
 * or valid rows collide:
 * - rc_pick_pack keys ignore the weight slab, so a second weight band for the
 *   same price band cannot be stored and the publish fails with a duplicate key;
 * - rc_commission keys compare the brand case-sensitively, while the planner
 *   lowercases it, so 'Here&Now' and 'HERE&NOW' can both be active and the
 *   comparison then refuses the whole channel.
 *
 * This migration recreates those indexes with the planner's keys under the same
 * names, which the publish readiness gate checks. It deletes and rewrites no rows,
 * and production had no conflicting rows under the new keys when it was written.
 * Re-running it is safe: each index is dropped and recreated.
 *
 * shortcut: the commission key lowercases the brand but does not trim it or map
 * 'General' / 'All Brands' to blank as the planner does. The publisher writes only
 * planner-normalised brands and production had no raw ones (checked 2026-12-09), so
 * no duplicate gets through; upgrade to the planner's full expression in a new
 * version if raw brand text can reach rc_commission.
 */
export const RATE_CARD_IDENTITY_KEY_SCHEMA_VERSION = '2026.12.rc-identity-keys-1';

const PICK_PACK_KEYS = `COALESCE(fulfilment_type, ''), COALESCE(weight_min, 0), COALESCE(weight_max, 999999)`;

export async function runRateCardIdentityKeyMigration(pool, runVersionedMigration) {
  return runVersionedMigration(pool, RATE_CARD_IDENTITY_KEY_SCHEMA_VERSION, async (tx) => {
    await tx.query(`
      DROP INDEX IF EXISTS rc_commission_uniq_active;
      CREATE UNIQUE INDEX rc_commission_uniq_active
        ON rc_commission (marketplace, seller_account, category, lower(COALESCE(brand_name, '')), price_min, price_max)
        WHERE end_date IS NULL;

      DROP INDEX IF EXISTS rc_commission_uniq_portal_active;
      CREATE UNIQUE INDEX rc_commission_uniq_portal_active
        ON rc_commission (marketplace, seller_account, category, lower(COALESCE(brand_name, '')), start_date, price_min, price_max)
        WHERE end_date IS NULL;

      DROP INDEX IF EXISTS rc_commission_uniq_period;
      CREATE UNIQUE INDEX rc_commission_uniq_period
        ON rc_commission (marketplace, seller_account, category, lower(COALESCE(brand_name, '')), start_date, end_date, price_min, price_max);

      DROP INDEX IF EXISTS rc_pick_pack_uniq_active;
      CREATE UNIQUE INDEX rc_pick_pack_uniq_active
        ON rc_pick_pack (marketplace, seller_account, category, ${PICK_PACK_KEYS}, start_date, price_min, price_max)
        WHERE end_date IS NULL;

      DROP INDEX IF EXISTS rc_pick_pack_uniq_portal_active;
      CREATE UNIQUE INDEX rc_pick_pack_uniq_portal_active
        ON rc_pick_pack (marketplace, seller_account, category, ${PICK_PACK_KEYS}, start_date, price_min, price_max)
        WHERE end_date IS NULL;

      DROP INDEX IF EXISTS rc_pick_pack_uniq_period;
      CREATE UNIQUE INDEX rc_pick_pack_uniq_period
        ON rc_pick_pack (marketplace, seller_account, category, ${PICK_PACK_KEYS}, start_date, end_date, price_min, price_max);
    `);
  });
}
