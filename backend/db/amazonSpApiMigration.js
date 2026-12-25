import { refreshAmazonSettlementRollups } from '../services/amazonSettlementRollups.js';
import { AMAZON_SETTLEMENT_INGEST_LOCK_KEY } from '../services/amazonSettlementIngest.js';
/**
 * Amazon SP-API sync schema (`2026.12.amazon-spapi-1`).
 *
 * - amazon_sync_runs     one row per sync run (audit + troubleshooting)
 * - amazon_sync_chunks   one row per (stream, window): which date windows are
 *                        already synced, so a run resumes and never refetches
 * - amazon_sync_cursors  per stream, the date everything before which is synced
 * - amazon_reimbursements  GET_FBA_REIMBURSEMENTS_DATA rows (many per order)
 * - orders.payment_method  'COD' | 'PREPAID' from Orders API payment executions
 *
 * Additive and idempotent. Applied through runVersionedMigration, so it does
 * not bump CURRENT_SCHEMA_VERSION.
 */
export const AMAZON_SPAPI_SCHEMA_VERSION = '2026.12.amazon-spapi-1';

export const SYNC_STREAMS = Object.freeze(['orders', 'shipments', 'returns_fba', 'reimbursements', 'settlements', 'settlements_history', 'payments']);

export async function applyAmazonSpApiSchema(tx) {
  const streams = SYNC_STREAMS.map(s => `'${s}'`).join(',');
  await tx.query(`
    CREATE TABLE IF NOT EXISTS amazon_sync_runs (
      id BIGSERIAL PRIMARY KEY,
      trigger TEXT NOT NULL CHECK (trigger IN ('schedule','manual','backfill')),
      status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','ok','partial','error')),
      started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      finished_at TIMESTAMPTZ,
      summary JSONB NOT NULL DEFAULT '{}'::jsonb,
      error_msg TEXT
    );
    CREATE INDEX IF NOT EXISTS ix_amazon_sync_runs_started ON amazon_sync_runs (started_at DESC);

    CREATE TABLE IF NOT EXISTS amazon_sync_chunks (
      id BIGSERIAL PRIMARY KEY,
      stream TEXT NOT NULL CHECK (stream IN (${streams})),
      window_start TIMESTAMPTZ NOT NULL,
      window_end TIMESTAMPTZ NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','error')),
      attempts INT NOT NULL DEFAULT 0,
      rows_in INT NOT NULL DEFAULT 0,
      rows_out INT NOT NULL DEFAULT 0,
      report_id TEXT,
      run_id BIGINT REFERENCES amazon_sync_runs(id) ON DELETE SET NULL,
      last_error TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT ux_amazon_sync_chunks UNIQUE (stream, window_start, window_end),
      CONSTRAINT ck_amazon_sync_chunks_window CHECK (window_end > window_start)
    );
    CREATE INDEX IF NOT EXISTS ix_amazon_sync_chunks_run ON amazon_sync_chunks (run_id);

    CREATE TABLE IF NOT EXISTS amazon_sync_cursors (
      stream TEXT PRIMARY KEY CHECK (stream IN (${streams})),
      synced_through TIMESTAMPTZ NOT NULL,
      last_success_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS amazon_reimbursements (
      id BIGSERIAL PRIMARY KEY,
      reimbursement_id TEXT NOT NULL,
      amazon_order_id TEXT NOT NULL DEFAULT '',
      sku TEXT NOT NULL DEFAULT '',
      original_reimbursement_id TEXT NOT NULL DEFAULT '',
      case_id TEXT,
      fnsku TEXT,
      asin TEXT,
      product_name TEXT,
      reason TEXT,
      condition TEXT,
      currency TEXT,
      amount_per_unit NUMERIC(14,2),
      amount_total NUMERIC(14,2),
      quantity_cash INT,
      quantity_inventory INT,
      quantity_total INT,
      original_reimbursement_type TEXT,
      approval_date TIMESTAMPTZ,
      marketplace TEXT NOT NULL DEFAULT 'amazon',
      uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT ux_amazon_reimbursements UNIQUE (reimbursement_id, amazon_order_id, sku, original_reimbursement_id)
    );
    CREATE INDEX IF NOT EXISTS ix_amazon_reimbursements_order ON amazon_reimbursements (amazon_order_id);
    CREATE INDEX IF NOT EXISTS ix_amazon_reimbursements_approval ON amazon_reimbursements (approval_date);

    ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_method TEXT;
  `);
}

/** `2026.12.amazon-rate-card-1`: weight handling differs by zone, and loaded published rules must be told apart from the seller's own. */
export const AMAZON_RATE_CARD_SCHEMA_VERSION = '2026.12.amazon-rate-card-1';

export async function applyAmazonRateCardSchema(tx) {
  await tx.query(`
    ALTER TABLE amazon_rate_card_rules ADD COLUMN IF NOT EXISTS shipping_zone TEXT;
    ALTER TABLE amazon_rate_card_rules ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'manual';
  `);
}

export function runAmazonRateCardMigration(pool, runVersionedMigration) {
  return runVersionedMigration(pool, AMAZON_RATE_CARD_SCHEMA_VERSION, applyAmazonRateCardSchema, { lockTimeout: '5s' });
}

/**
 * `2026.12.amazon-fee-waivers-2`: waiver rows from Amazon's e-mails, refund fee columns on the settlement rollups, and QWHF typed as the Seller Flex centre it is (its settlement lines carry the Flex technology fee).
 */
export const AMAZON_FEE_WAIVERS_SCHEMA_VERSION = '2026.12.amazon-fee-waivers-2';

export async function applyAmazonFeeWaiverSchema(tx) {
  await tx.query(`
    CREATE TABLE IF NOT EXISTS amazon_fee_waivers (
      id             BIGSERIAL PRIMARY KEY,
      seller_account TEXT NOT NULL DEFAULT 'default',
      fee_code       TEXT NOT NULL CHECK (fee_code IN ('commission', 'fba_weight_handling')),
      fee_category   TEXT NOT NULL,
      brand_name     TEXT,
      price_min      NUMERIC(12,2) NOT NULL,
      price_max      NUMERIC(12,2) NOT NULL,
      rate           NUMERIC(8,6) NOT NULL CHECK (rate >= 0 AND rate <= 1),
      start_date     DATE NOT NULL,
      end_date       DATE NOT NULL CHECK (end_date >= start_date),
      created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT ux_amazon_fee_waivers UNIQUE (seller_account, fee_code, fee_category, price_min, price_max, rate, start_date, end_date)
    );
    UPDATE amazon_fc_master SET fc_type = 'Flex' WHERE fc_code = 'QWHF' AND fc_type IS DISTINCT FROM 'Flex';
    UPDATE orders SET fulfilment_type = 'Flex' WHERE marketplace = 'amazon' AND UPPER(warehouse_id) = 'QWHF' AND fulfilment_type = 'FBA';
  `);
  const { rows } = await tx.query("SELECT to_regclass('amazon_order_settlement_rollups') AS rollups");
  if (!rows[0]?.rollups) return;
  await tx.query(`
    ALTER TABLE amazon_order_settlement_rollups
      ADD COLUMN IF NOT EXISTS refund_fee_base NUMERIC(14,2) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS refund_fee_tax NUMERIC(14,2) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS refund_fee_credit NUMERIC(14,2) NOT NULL DEFAULT 0
  `);
}

/**
 * Moves the refund fee out of commission in the stored rollups. It reads the whole settlement ledger, so it runs after the
 * API is ready: inside startup it outlasted the deploy's health wait and the release was rolled back.
 */
export const AMAZON_REFUND_FEE_BACKFILL_VERSION = '2026.12.amazon-refund-fee-backfill-1';

export async function applyAmazonRefundFeeBackfill(tx) {
  const { rows } = await tx.query("SELECT to_regclass('amazon_order_settlement_rollups') AS rollups");
  if (!rows[0]?.rollups) return;
  // The settlement import lock, so a running import is never overwritten with the lines it is replacing.
  await tx.query('SELECT pg_advisory_xact_lock($1)', [AMAZON_SETTLEMENT_INGEST_LOCK_KEY]);
  await refreshAmazonSettlementRollups(tx, null, { refundFeeOrdersOnly: true });
}

export function runAmazonRefundFeeBackfill(pool, runVersionedMigration) {
  return runVersionedMigration(pool, AMAZON_REFUND_FEE_BACKFILL_VERSION, applyAmazonRefundFeeBackfill, { lockTimeout: '60s' });
}

export function runAmazonFeeWaiverMigration(pool, runVersionedMigration) {
  return runVersionedMigration(pool, AMAZON_FEE_WAIVERS_SCHEMA_VERSION, applyAmazonFeeWaiverSchema, { lockTimeout: '5s' });
}

export function runAmazonSpApiMigration(pool, runVersionedMigration) {
  return runVersionedMigration(pool, AMAZON_SPAPI_SCHEMA_VERSION, applyAmazonSpApiSchema, { lockTimeout: '5s' });
}

/**
 * `2026.12.amazon-returns-requested-date-1`: FBA returns were stored without return_requested_date, the column the Returns
 * list, Return Tracker and order drawer read, so their return date showed blank. The report has one return date; copy it
 * where the column is empty. Bounded (FBA returns only) and idempotent.
 */
export const AMAZON_RETURNS_DATE_VERSION = '2026.12.amazon-returns-requested-date-1';

export async function applyAmazonReturnsRequestedDate(tx) {
  await tx.query(`UPDATE returns SET return_requested_date = return_date
                    WHERE marketplace = 'amazon' AND fulfilment_type = 'FBA' AND return_requested_date IS NULL AND return_date IS NOT NULL`);
}

export function runAmazonReturnsDateMigration(pool, runVersionedMigration) {
  return runVersionedMigration(pool, AMAZON_RETURNS_DATE_VERSION, applyAmazonReturnsRequestedDate, { lockTimeout: '5s' });
}

/**
 * `2026.12.amazon-order-item-identity-1`: two Amazon lines of one order can share a SKU.
 * The old (order_id, sku) unique index merged them. Real order-item-ids are unique;
 * a sale-order row that still has no real id stays unique on (order_id, sku).
 */
export const AMAZON_ORDER_ITEM_IDENTITY_VERSION = '2026.12.amazon-order-item-identity-1';

export async function applyAmazonOrderItemIdentity(tx) {
  await tx.query('DROP INDEX IF EXISTS uq_orders_amazon_natural');
  await tx.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_amazon_item
      ON orders (order_item_id)
      WHERE marketplace = 'amazon' AND order_item_id IS NOT NULL AND order_item_id NOT LIKE 'AMZ:%'`);
  await tx.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_amazon_pending
      ON orders (order_id, sku)
      WHERE marketplace = 'amazon' AND (order_item_id IS NULL OR order_item_id LIKE 'AMZ:%')`);
  await tx.query(`
    CREATE TABLE IF NOT EXISTS amazon_order_item_warehouses (
      order_item_id TEXT NOT NULL,
      warehouse_id TEXT NOT NULL,
      order_id TEXT NOT NULL,
      sku TEXT,
      PRIMARY KEY (order_item_id, warehouse_id)
    )`);
}

export function runAmazonOrderItemIdentityMigration(pool, runVersionedMigration) {
  return runVersionedMigration(pool, AMAZON_ORDER_ITEM_IDENTITY_VERSION, applyAmazonOrderItemIdentity, { lockTimeout: '5s' });
}
