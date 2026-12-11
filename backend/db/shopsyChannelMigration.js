// Shopsy rows imported under marketplace flipkart move to the Shopsy channel their orders are rated
// from. Ids, dates and values are kept; the planner then closes what the Shopsy portal does not report.
export const SHOPSY_CHANNEL_SCHEMA_VERSION = '2026.12.shopsy-channel-1';
const CHANNEL_TABLES = ['rc_commission', 'rc_fixed_fee', 'rc_collection_fee', 'rc_pick_pack', 'rc_reverse_shipping'];

export async function runShopsyChannelMigration(pool, runVersionedMigration) {
  return runVersionedMigration(pool, SHOPSY_CHANNEL_SCHEMA_VERSION, async (tx) => {
    for (const table of CHANNEL_TABLES) {
      await tx.query(`
        UPDATE ${table} SET marketplace = 'shopsy'
        WHERE marketplace = 'flipkart' AND LOWER(TRIM(category)) ~ '^shopsy([[:space:]_-]+)'
      `);
    }
  });
}
