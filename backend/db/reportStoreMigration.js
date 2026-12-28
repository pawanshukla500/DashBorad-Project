// Tables and triggers of the stored report totals (services/reportStore.js). Only adds objects; no source row changes.
import { createHash } from 'node:crypto';
import { ORDER_FACTS_SELECT } from '../services/orderFacts.js';
import { CASH_IN_SQL, markTriggerName, ORDER_FACTS, REPORT_STORES, SETTLEMENT_DAY_SUMS, SETTLEMENT_DAYS } from '../services/reportStore.js';

export const REPORT_STORE_SCHEMA_VERSION = '2026.12.report-store-1';
// The row's definition is part of the version: a change to what an order row holds recreates the (derived) table.
export const REPORT_ORDER_FACTS_SCHEMA_VERSION = `2026.12.report-store-2-${createHash('sha256').update(ORDER_FACTS_SELECT).digest('hex').slice(0, 8)}`;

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

export async function applyReportOrderFactsSchema(client) {
  await client.query('DROP TABLE IF EXISTS report_order_facts');
  await client.query(`CREATE TABLE report_order_facts AS
    SELECT x.*, ''::text AS row_hash FROM (${ORDER_FACTS_SELECT}) x WITH NO DATA`);
  await client.query('CREATE UNIQUE INDEX ux_report_order_facts ON report_order_facts (id, ret_id)');
  // The Outstanding orders page, in its sort order.
  await client.query(`CREATE INDEX ix_report_order_facts_unsettled
    ON report_order_facts (order_date DESC NULLS LAST, order_item_id) WHERE unsettled`);
  await ensureTriggers(client, ORDER_FACTS);
  // The new table is empty: it must not be read before the builder has filled it.
  await client.query('DELETE FROM report_store_state WHERE store = $1', [ORDER_FACTS]);
}
