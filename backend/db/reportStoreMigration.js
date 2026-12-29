// Tables and triggers of the stored report totals (services/reportStore.js). Only adds objects; no source row changes.
import { CASH_IN_SQL, markTriggerName, REPORT_STORES, SETTLEMENT_DAY_SUMS, SETTLEMENT_DAYS } from '../services/reportStore.js';

export const REPORT_STORE_SCHEMA_VERSION = '2026.12.report-store-1';

/** One mark per store and writing transaction; unique per transaction, so writers never wait for each other. */
async function ensureMarks(client) {
  await client.query(`CREATE TABLE IF NOT EXISTS report_store_dirty (store TEXT NOT NULL, xid BIGINT NOT NULL, PRIMARY KEY (store, xid))`);
  await client.query(`CREATE TABLE IF NOT EXISTS report_store_state (store TEXT PRIMARY KEY, code_version TEXT NOT NULL, built_at TIMESTAMPTZ NOT NULL)`);
  // SECURITY DEFINER: a role allowed to write a source table must not start failing for lack of rights on the mark.
  await client.query(`CREATE OR REPLACE FUNCTION report_store_mark() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $$
    BEGIN
      INSERT INTO report_store_dirty (store, xid) VALUES (TG_ARGV[0], txid_current()) ON CONFLICT DO NOTHING;
      RETURN NULL;
    END $$`);
}

async function ensureTriggers(client, store) {
  for (const table of REPORT_STORES[store].sources) {
    await client.query(`DROP TRIGGER IF EXISTS ${markTriggerName(store)} ON ${table}`);
    await client.query(`CREATE TRIGGER ${markTriggerName(store)} AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON ${table}
      FOR EACH STATEMENT EXECUTE FUNCTION report_store_mark('${store}')`);
  }
}

export async function applyReportStoreSchema(client) {
  await ensureMarks(client);
  // Column types are those of the sums (a view column's NUMERIC(p,s) would cap a day's total); the builder fills the
  // table after the API is ready.
  await client.query(`CREATE TABLE IF NOT EXISTS report_settlement_days AS
    SELECT marketplace, seller_account, payment_date, ${SETTLEMENT_DAY_SUMS.map(column => `SUM(${column}) AS ${column}`).join(', ')},
      SUM(${CASH_IN_SQL}) AS cash_in, COUNT(*) AS row_count
    FROM unified_settlements GROUP BY marketplace, seller_account, payment_date WITH NO DATA`);
  await client.query(`CREATE TABLE IF NOT EXISTS report_settlement_month_items (
    month DATE NOT NULL, meesho BOOLEAN NOT NULL, marketplace TEXT, seller_account TEXT, items BIGINT NOT NULL)`);
  await ensureTriggers(client, SETTLEMENT_DAYS);
}
