import bcrypt from 'bcryptjs';
import { getPool, isDbConfigured } from './index.js';
import {
  MP_ANALYSIS_FEATURE,
  MP_ANALYSIS_SCHEMA_VERSION,
  MP_ANALYSIS_TRGM_VERSION,
  applyMarketplaceAnalysisSchema,
  buildMarketplaceAnalysisSearchIndex,
} from '../services/marketplaceAnalysisStore.js';
import { AMAZON_BRAND, ensureAmazonSettlementRollups } from '../services/amazonSettlementRollups.js';
import { amazonReportingRollupUnifiedSelect, ensureAmazonSettlementReportingRollups } from '../services/amazonSettlementReportingRollups.js';
import { myntraInvoicesUnifiedSelect } from '../services/myntraSettlementReportingRollups.js';
import { meeshoSettlementUnifiedSelect } from '../services/meeshoSettlementReportingRollups.js';
import { ensureOrderSettlementTotals, refreshOrderSettlementTotals, ORDER_SETTLEMENT_TOTALS_TABLE } from '../services/orderSettlementTotals.js';
import { orderTotalsSql, sameOrderSql } from '../services/orderScopeSql.js';
import { COGS_JOINS, COGS_TOTAL_SQL, COGS_UNIT_SQL, NET_CASH_SQL } from '../services/settlementSql.js';
import { AMAZON_SALE_ORDER_SHIPMENTS_DDL } from '../services/amazonSaleOrderShipments.js';
import { MYNTRA_SYNTHESIZED_RETURN_REASONS } from '../services/myntraSettlementReportingRollups.js';
import { featureUnavailable, setFeatureReadiness } from '../services/featureReadiness.js';
import { latestAmazonReturnSql } from '../services/returnClassSql.js';
import { rebuildAjioSorLedger } from '../services/sorMirror.js';
import { reencryptMarketplaceCredentials } from '../utils/credentialCrypto.js';
import { runRateCardDimensionalMigration } from './rateCardDimensionalMigration.js';
import { runRateCardIdentityKeyMigration } from './rateCardIdentityKeyMigration.js';
import { runRateCardShopsyLegacyMigration } from './rateCardShopsyLegacyMigration.js';
import { runShopsyChannelMigration } from './shopsyChannelMigration.js';
import { applyReportOrderFactsSchema, applyReportStoreSchema, REPORT_ORDER_FACTS_SCHEMA_VERSION, REPORT_STORE_SCHEMA_VERSION } from './reportStoreMigration.js';
import { runRateCardMonitoringMigration } from './rateCardMonitoringMigration.js';
import { runFeeSignalsMigration } from './feeSignalsMigration.js';
import { runDesktopAgentMigration } from './desktopAgentMigration.js';
import { API_KEYS_SCHEMA_VERSION, API_KEY_LIMITS_SCHEMA_VERSION, applyApiKeyLimitsSchema, applyApiKeysSchema } from './apiKeysMigration.js';
import { runAmazonSpApiMigration, runAmazonReturnsDateMigration, runAmazonOrderItemIdentityMigration, runAmazonRateCardMigration, runAmazonFeeWaiverMigration, runAmazonRefundFeeBackfill } from './amazonSpApiMigration.js';
import { invalidateAmazonReconciliationCache } from '../services/amazonReconciliationCache.js';
import { MEESHO_SCHEMA_VERSION, MEESHO_UPLOAD_LOG_ID_VERSION, ensureMeeshoSchemaOn, widenUploadLogIds } from './meeshoSchema.js';
import { ensureOrdersAccountIdentityOn } from '../services/meesho/rollup.js';

// Every item below this version is idempotent but not free: ALTER TABLE takes
// a table lock even when the column already exists. Record completion so a
// normal backend restart is a quick health check rather than a full DDL pass.
//
// Bumping CURRENT_SCHEMA_VERSION sends every installation through the full DDL
// pass (dozens of ALTER TABLE orders/returns statements) on the next boot. The
// SOR migrations below are self-versioned and also run on the already-current
// path, so they deliberately do NOT bump it.
export const CURRENT_SCHEMA_VERSION = '2026.10.sor-invoice-1';
// sor-invoice-2: same Phase 0 steps as sor-invoice-1, now transactional. A
// distinct string from CURRENT_SCHEMA_VERSION, so a failed SOR step on a fresh
// install can never be marked done by the full pass's final version insert.
const OMSGURU_SCHEMA_VERSION = '2027.01.omsguru-sync-1';
const SOR_INVOICE_SCHEMA_VERSION = '2026.10.sor-invoice-2';
// -2 suffixes: earlier unmerged revisions of these steps (PR #44 / #48) used
// the -1 names with different contents, so a database where one of them ran
// must still get the current steps.
const SOR_LEDGER_SCHEMA_VERSION = '2026.10.sor-ledger-2';
const SOR_FK_DEDUPE_SCHEMA_VERSION = '2026.10.sor-fk-dedupe-1';
// -3: re-runs the AJIO rebuild once more after sor-streams-1 so every
// mirrored line gets its source_key / entry date (lines written before have
// NULL keys, which never de-duplicate against uploads).
const SOR_AJIO_MIRROR_SCHEMA_VERSION = '2026.10.sor-ajio-mirror-3';
const SOR_STREAMS_SCHEMA_VERSION = '2026.10.sor-streams-1';
const MYNTRA_UPLOAD_SCHEMA_VERSION = '2026.08.myntra-ej-vb-order-return-1';
const MYNTRA_SELLER_ID_SCHEMA_VERSION = '2026.08.myntra-seller-id-guard-1';
const UPLOAD_AUDIT_RETENTION_SCHEMA_VERSION = '2026.08.upload-audit-retention-1';
const NORMALIZED_RATE_CARD_SCHEMA_VERSION = '2026.08.normalized-rate-card-rules-1';
const MP_INVOICE_IDEMPOTENCY_SCHEMA_VERSION = '2026.08.mp-invoice-idempotency-1';
const MYNTRA_PAYMENT_LINKAGE_SCHEMA_VERSION = '2026.09.myntra-payment-linkage-1';
const MYNTRA_ORDER_TYPE_SCHEMA_VERSION = '2026.09.myntra-order-type-1';
const MYNTRA_ITEMIZED_FEES_SCHEMA_VERSION = '2026.09.myntra-itemized-fees-1';
const MP_LEDGER_IDEMPOTENCY_SCHEMA_VERSION = '2026.08.mp-ledger-idempotency-1';
const MYNTRA_RTO_RETURN_DATE_SCHEMA_VERSION = '2026.09.myntra-rto-return-date-1';
const MYNTRA_PARTNER_WH_SCHEMA_VERSION = '2026.09.myntra-partner-warehouse-1';
const MYNTRA_BLANK_TRACKING_RTO_SCHEMA_VERSION = '2026.09.myntra-blank-tracking-rto-1';
const MYNTRA_BLANK_TRACKING_CANCELLED_SCHEMA_VERSION = '2026.09.myntra-blank-tracking-cancelled-2';
const MYNTRA_EJ_RATE_CARDS_SCHEMA_VERSION = '2026.09.myntra-ej-rate-cards-1';
const MYNTRA_LOGISTICS_FEES_SCHEMA_VERSION = '2026.12.myntra-logistics-fees-1';
const MYNTRA_LOGISTICS_ZONE_SCHEMA_VERSION = '2026.12.myntra-logistics-zone-1';
const DB_CONNECTION_OPTIMIZATION_SCHEMA_VERSION = '2026.09.db-connection-optimization-1';
const LOOKUP_INDEXES_SCHEMA_VERSION = '2026.12.lookup-indexes-3';
const REVERSAL_NETTING_SCHEMA_VERSION = '2026.12.reversal-netting-1';
const SEARCH_TRGM_SCHEMA_VERSION = '2026.11.search-trgm-1';
const MYNTRA_SHIPPED_SYNTHETIC_RETURNS_SCHEMA_VERSION = '2026.11.myntra-shipped-synthetic-returns-2';
const MARKETPLACE_CREDENTIALS_SCHEMA_VERSION = '2026.10.marketplace-credentials-1';
export const RATE_CARD_WORKER_SCHEMA_VERSION = '2026.10.ratecard-worker-jobs-1';
export const RATE_CARD_LOADER_COLUMNS_SCHEMA_VERSION = '2026.12.rc-loader-columns-1';
// Dimensional rate-card migration version lives in ./rateCardDimensionalMigration.js.

const TABLES = [`
  CREATE TABLE IF NOT EXISTS orders (
    id                      SERIAL PRIMARY KEY,
    order_id                TEXT,
    order_item_id           TEXT NOT NULL,
    fsn                     TEXT,
    sku                     TEXT,
    brand                   TEXT,
    selling_channel         TEXT,
    category                TEXT,
    hsn_code                TEXT,
    order_type              TEXT,
    fulfilment_type         TEXT,
    order_date              DATE,
    qty                     INT,
    final_invoice_amount    NUMERIC(14,2),
    total_share_amount      NUMERIC(14,2),
    my_share                NUMERIC(14,2),
    delivery_state          TEXT,
    delivery_city           TEXT,
    warehouse_id            TEXT,
    warehouse_city          TEXT,
    delivery_pincode        TEXT,
    vb_export_sku           TEXT,
    vb_export_category      TEXT,
    orders_status           TEXT,
    return_type             TEXT,
    weight_slab             TEXT,
    shipping_zone           TEXT,
    commission              NUMERIC(14,2),
    fixed_fee               NUMERIC(14,2),
    collection_fee          NUMERIC(14,2),
    pick_pack_fee           NUMERIC(14,2),
    shipping_fee            NUMERIC(14,2),
    reverse_shipping        NUMERIC(14,2),
    franchise               NUMERIC(14,2),
    customer_addon_recovery NUMERIC(14,2),
    tcs                     NUMERIC(14,2),
    tds                     NUMERIC(14,2),
    gst_on_mp               NUMERIC(14,2),
    settlement_amount       NUMERIC(14,2),
    return_received_amount  NUMERIC(14,2),
    spf_amount              NUMERIC(14,2),
    marketplace             TEXT DEFAULT 'flipkart',
    uploaded_at             TIMESTAMPTZ DEFAULT NOW(),
    CONSTRAINT UQ_orders_item UNIQUE (order_item_id)
  )`,

  `CREATE TABLE IF NOT EXISTS returns (
    id                            SERIAL PRIMARY KEY,
    return_id                     TEXT,
    order_item_id                 TEXT NOT NULL,
    fulfilment_type               TEXT,
    return_requested_date         DATE,
    return_approval_date          DATE,
    return_status                 TEXT,
    return_reason                 TEXT,
    return_sub_reason             TEXT,
    return_type                   TEXT,
    return_result                 TEXT,
    return_expectation            TEXT,
    reverse_logistics_tracking_id TEXT,
    sku                           TEXT,
    fsn                           TEXT,
    product_title                 TEXT,
    quantity                      INT,
    return_completion_type        TEXT,
    primary_pv_output             TEXT,
    detailed_pv_output            TEXT,
    final_condition               TEXT,
    return_cancellation_reason    TEXT,
    tech_visit_sla                TEXT,
    tech_visit_by_date            DATE,
    tech_visit_completion_datetime TEXT,
    tech_visit_completion_breach  TEXT,
    return_completion_sla         TEXT,
    return_complete_by_date       DATE,
    return_completion_date        DATE,
    return_completion_breach      TEXT,
    return_cancellation_date      DATE,
    marketplace                   TEXT DEFAULT 'flipkart',
    uploaded_at                   TIMESTAMPTZ DEFAULT NOW(),
    CONSTRAINT UQ_return_order_item UNIQUE (order_item_id)
  )`,

  `CREATE TABLE IF NOT EXISTS settlements (
    id                      SERIAL PRIMARY KEY,
    neft_id                 TEXT,
    neft_type               TEXT,
    payment_date            DATE,
    bank_settlement         NUMERIC(14,2),
    input_gst_tcs           NUMERIC(14,2),
    income_tax_credits      NUMERIC(14,2),
    order_id                TEXT,
    order_item_id           TEXT,
    sale_amount             NUMERIC(14,2),
    total_offer_amount      NUMERIC(14,2),
    my_share                NUMERIC(14,2),
    customer_addons         NUMERIC(14,2),
    marketplace_fee         NUMERIC(14,2),
    taxes                   NUMERIC(14,2),
    offer_adjustments       NUMERIC(14,2),
    protection_fund         NUMERIC(14,2),
    refund                  NUMERIC(14,2),
    tier                    TEXT,
    commission_rate         NUMERIC(10,6),
    commission              NUMERIC(14,2),
    fixed_fee               NUMERIC(14,2),
    collection_fee          NUMERIC(14,2),
    pick_pack_fee           NUMERIC(14,2),
    shipping_fee            NUMERIC(14,2),
    reverse_shipping        NUMERIC(14,2),
    customer_addon_recovery NUMERIC(14,2),
    franchise_fee           NUMERIC(14,2),
    tcs                     NUMERIC(14,2),
    tds                     NUMERIC(14,2),
    gst_on_mp_fees          NUMERIC(14,2),
    shipping_zone           TEXT,
    order_date              DATE,
    dispatch_date           DATE,
    marketplace             TEXT DEFAULT 'flipkart',
    uploaded_at             TIMESTAMPTZ DEFAULT NOW()
  )`,

  `CREATE TABLE IF NOT EXISTS statements (
    id          SERIAL PRIMARY KEY,
    month       TEXT NOT NULL,
    period      TEXT,
    description TEXT,
    credits     NUMERIC(14,2),
    debits      NUMERIC(14,2),
    net         NUMERIC(14,2),
    amount      NUMERIC(14,2),
    category    TEXT,
    pct         NUMERIC(10,6),
    uploaded_at TIMESTAMPTZ DEFAULT NOW()
  )`,

  `CREATE TABLE IF NOT EXISTS reconciliation_reports (
    id                SERIAL PRIMARY KEY,
    order_date        TEXT,
    order_item_id     TEXT,
    order_id          TEXT,
    category          TEXT,
    fulfilment_type   TEXT,
    delivery_state    TEXT,
    invoice_amount    NUMERIC(14,2),
    bank_received     NUMERIC(14,2),
    refund_debited    NUMERIC(14,2),
    net_settlement    NUMERIC(14,2),
    return_reason     TEXT,
    return_type       TEXT,
    settlement_status TEXT,
    report_generated  TIMESTAMPTZ DEFAULT NOW()
  )`,

  `CREATE TABLE IF NOT EXISTS upload_log (
    id            SERIAL PRIMARY KEY,
    data_type     TEXT,
    filename      TEXT,
    marketplace   TEXT DEFAULT 'flipkart',
    rows_inserted INT,
    rows_updated  INT,
    rows_skipped  INT,
    status        TEXT,
    error_msg     TEXT,
    remark        TEXT,
    data_cleared_at TIMESTAMPTZ,
    cleared_by      TEXT,
    cleared_by_email TEXT,
    clear_reason    TEXT,
    cleared_row_counts JSONB,
    uploaded_at   TIMESTAMPTZ DEFAULT NOW()
  )`,

  `CREATE TABLE IF NOT EXISTS upload_skipped_rows (
    id            SERIAL PRIMARY KEY,
    upload_log_id INTEGER,
    row_num       INTEGER,
    skip_reason   TEXT,
    raw_json      JSONB,
    created_at    TIMESTAMPTZ DEFAULT NOW()
  )`,

  `CREATE TABLE IF NOT EXISTS charges_config (
    id           SERIAL PRIMARY KEY,
    key          TEXT NOT NULL UNIQUE,
    label        TEXT NOT NULL,
    category     TEXT NOT NULL DEFAULT 'marketplace_fee',
    source       TEXT NOT NULL DEFAULT 'data',
    enabled      BOOLEAN DEFAULT true,
    custom_type  TEXT,
    custom_value NUMERIC(14,4),
    sort_order   INT DEFAULT 0,
    updated_at   TIMESTAMPTZ DEFAULT NOW()
  )`,

  /* ── Rate Card tables ───────────────────────────────────────────────────── */
  `CREATE TABLE IF NOT EXISTS rc_commission (
    id         SERIAL PRIMARY KEY,
    category   TEXT NOT NULL,
    start_date DATE,
    end_date   DATE,
    price_min  NUMERIC(12,2) DEFAULT 0,
    price_max  NUMERIC(12,2) DEFAULT 999999,
    rate       NUMERIC(8,6)  NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS rc_fixed_fee (
    id              SERIAL PRIMARY KEY,
    category        TEXT NOT NULL,
    start_date      DATE,
    end_date        DATE,
    fulfilment_type TEXT DEFAULT 'ALL',
    price_min       NUMERIC(12,2) DEFAULT 0,
    price_max       NUMERIC(12,2) DEFAULT 999999,
    rate            NUMERIC(10,2) NOT NULL DEFAULT 0,
    updated_at      TIMESTAMPTZ DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS rc_collection_fee (
    id         SERIAL PRIMARY KEY,
    category   TEXT NOT NULL,
    start_date DATE,
    end_date   DATE,
    price_min  NUMERIC(12,2) DEFAULT 0,
    price_max  NUMERIC(12,2) DEFAULT 999999,
    prepaid    NUMERIC(8,6)  DEFAULT 0,
    postpaid   NUMERIC(8,6)  DEFAULT 0,
    updated_at TIMESTAMPTZ DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS rc_pick_pack (
    id         SERIAL PRIMARY KEY,
    category   TEXT NOT NULL,
    start_date DATE,
    end_date   DATE,
    price_min  NUMERIC(12,2) DEFAULT 0,
    price_max  NUMERIC(12,2) DEFAULT 999999,
    rate       NUMERIC(10,2) NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS rc_reverse_shipping (
    id          SERIAL PRIMARY KEY,
    category    TEXT NOT NULL,
    start_date  DATE,
    end_date    DATE,
    price_min   NUMERIC(12,2) DEFAULT 0,
    price_max   NUMERIC(12,2) DEFAULT 999999,
    weight_slab TEXT,
    local_fee   NUMERIC(10,2) DEFAULT 0,
    zonal_fee   NUMERIC(10,2) DEFAULT 0,
    national_fee NUMERIC(10,2) DEFAULT 0,
    updated_at  TIMESTAMPTZ DEFAULT NOW()
  )`,

  `CREATE TABLE IF NOT EXISTS fk_settlement_orders (
    id                       SERIAL PRIMARY KEY,
    neft_id                  TEXT,
    neft_type                TEXT,
    payment_date             DATE,
    bank_settlement          NUMERIC(14,2),
    input_gst_tcs            NUMERIC(14,2),
    income_tax_credits       NUMERIC(14,2),
    order_id                 TEXT,
    order_item_id            TEXT,
    sale_amount              NUMERIC(14,2),
    total_offer_amount       NUMERIC(14,2),
    my_share                 NUMERIC(14,2),
    customer_addons          NUMERIC(14,2),
    marketplace_fee          NUMERIC(14,2),
    taxes                    NUMERIC(14,2),
    offer_adjustments        NUMERIC(14,2),
    protection_fund          NUMERIC(14,2),
    refund                   NUMERIC(14,2),
    tier                     TEXT,
    commission_rate          NUMERIC(10,6),
    commission               NUMERIC(14,2),
    fixed_fee                NUMERIC(14,2),
    collection_fee           NUMERIC(14,2),
    pick_pack_fee            NUMERIC(14,2),
    shipping_fee             NUMERIC(14,2),
    reverse_shipping         NUMERIC(14,2),
    no_cost_emi_fee          NUMERIC(14,2),
    installation_fee         NUMERIC(14,2),
    tech_visit_fee           NUMERIC(14,2),
    uninstallation_fee       NUMERIC(14,2),
    customer_addon_recovery  NUMERIC(14,2),
    franchise_fee            NUMERIC(14,2),
    shopsy_marketing_fee     NUMERIC(14,2),
    cancellation_fee         NUMERIC(14,2),
    tcs                      NUMERIC(14,2),
    tds                      NUMERIC(14,2),
    gst_on_mp_fees           NUMERIC(14,2),
    offer_amount_discount_mp NUMERIC(14,2),
    item_gst_rate            NUMERIC(10,4),
    discount_mp_fees         NUMERIC(14,2),
    gst_on_discount          NUMERIC(14,2),
    total_discount_mp_fee    NUMERIC(14,2),
    offer_adjustment_detail  NUMERIC(14,2),
    dead_weight              NUMERIC(10,4),
    dimensions               TEXT,
    volumetric_weight        NUMERIC(10,4),
    chargeable_weight_source TEXT,
    chargeable_weight_type   TEXT,
    chargeable_weight_slab   TEXT,
    shipping_zone            TEXT,
    order_date               DATE,
    dispatch_date            DATE,
    fulfilment_type          TEXT,
    seller_sku               TEXT,
    quantity                 INT,
    product_sub_category     TEXT,
    additional_info          TEXT,
    return_type              TEXT,
    shopsy_order             TEXT,
    item_return_status       TEXT,
    invoice_id               TEXT,
    invoice_date             DATE,
    marketplace              TEXT DEFAULT 'flipkart',
    uploaded_at              TIMESTAMPTZ DEFAULT NOW(),
    CONSTRAINT UQ_fk_sett_neft_item UNIQUE (neft_id, order_item_id)
  )`,

  `CREATE TABLE IF NOT EXISTS fk_spf_claims (
    id                SERIAL PRIMARY KEY,
    neft_id           TEXT,
    payment_date      DATE,
    settlement_value  NUMERIC(14,2),
    claim_id          TEXT,
    order_item_id     TEXT,
    status            TEXT,
    protection_reason TEXT,
    seller_sku        TEXT,
    fsn               TEXT,
    selling_price     NUMERIC(14,2),
    warehouse_id      TEXT,
    marketplace       TEXT DEFAULT 'flipkart',
    uploaded_at       TIMESTAMPTZ DEFAULT NOW(),
    CONSTRAINT UQ_fk_spf_claim_neft UNIQUE (claim_id, neft_id)
  )`,

  `CREATE TABLE IF NOT EXISTS return_tracking (
    id                 SERIAL PRIMARY KEY,
    order_item_id      TEXT NOT NULL,
    marketplace        TEXT DEFAULT 'flipkart',
    physical_condition TEXT,
    spf_status         TEXT,
    remarks            TEXT,
    updated_at         TIMESTAMPTZ DEFAULT NOW(),
    CONSTRAINT UQ_return_tracking_item UNIQUE (order_item_id, marketplace)
  )`,

  `CREATE TABLE IF NOT EXISTS fk_storage_recall (
    id                       SERIAL PRIMARY KEY,
    neft_id                  TEXT,
    payment_date             DATE,
    settlement_value         NUMERIC(14,2),
    service_name             TEXT,
    listing_id               TEXT,
    recall_id                TEXT,
    warehouse_state          TEXT,
    fsn                      TEXT,
    marketplace_fees         NUMERIC(14,2),
    gst_fees                 NUMERIC(14,2),
    removal_fee_units        NUMERIC(10,4),
    removal_fee              NUMERIC(14,2),
    storage_fee_units        NUMERIC(10,4),
    storage_fee              NUMERIC(14,2),
    sellable_regular_units   NUMERIC(10,4),
    sellable_regular         NUMERIC(14,2),
    unsellable_regular_units NUMERIC(10,4),
    unsellable_regular       NUMERIC(14,2),
    product_sub_category     TEXT,
    dead_weight              NUMERIC(10,4),
    volumetric_weight        NUMERIC(10,4),
    chargeable_weight_slab   TEXT,
    marketplace              TEXT DEFAULT 'flipkart',
    uploaded_at              TIMESTAMPTZ DEFAULT NOW()
  )`,

  `CREATE TABLE IF NOT EXISTS fk_ads (
    id                     SERIAL PRIMARY KEY,
    neft_id                TEXT,
    payment_date           DATE,
    settlement_value       NUMERIC(14,2),
    transaction_type       TEXT,
    campaign_id            TEXT,
    wallet_redeem          NUMERIC(14,2),
    wallet_redeem_reversal NUMERIC(14,2),
    wallet_topup           NUMERIC(14,2),
    wallet_refund          NUMERIC(14,2),
    gst_on_ads             NUMERIC(14,2),
    marketplace            TEXT DEFAULT 'flipkart',
    uploaded_at            TIMESTAMPTZ DEFAULT NOW()
  )`,

  `CREATE TABLE IF NOT EXISTS fk_google_ads (
    id               SERIAL PRIMARY KEY,
    neft_id          TEXT,
    payment_date     DATE,
    settlement_value NUMERIC(14,2),
    service_name     TEXT,
    service_details  TEXT,
    service_order_id TEXT,
    purchase_date    DATE,
    total_amount     NUMERIC(14,2),
    service_amount   NUMERIC(14,2),
    gst_on_service   NUMERIC(14,2),
    marketplace      TEXT DEFAULT 'flipkart',
    uploaded_at      TIMESTAMPTZ DEFAULT NOW()
  )`,

  /* ── Amazon Settlement — raw V2 line items ─────────────────────────────────── */

  /* 💰 Meesho Settlement — raw multi-sheet items -------------------------------- */
  `CREATE TABLE IF NOT EXISTS meesho_settlement_items (
    id                   SERIAL PRIMARY KEY,
    settlement_id        TEXT,
    payment_date         DATE,
    order_item_id        TEXT,
    sku                  TEXT,
    transaction_type     TEXT,
    bank_settlement      NUMERIC(14,2),
    sale_amount          NUMERIC(14,2),
    commission_fee       NUMERIC(10,2),
    fixed_fee            NUMERIC(10,2),
    shipping_fee         NUMERIC(10,2),
    reverse_shipping     NUMERIC(10,2),
    other_fee            NUMERIC(10,2),
    tcs                  NUMERIC(10,2),
    tds                  NUMERIC(10,2),
    claims               NUMERIC(14,2),
    uploaded_at          TIMESTAMPTZ DEFAULT NOW()
  )`,

  `CREATE TABLE IF NOT EXISTS amazon_settlement_items (
    id                          SERIAL PRIMARY KEY,
    settlement_id               TEXT,
    settlement_start_date       DATE,
    settlement_end_date         DATE,
    deposit_date                DATE,
    total_amount                NUMERIC(14,2),
    currency                    TEXT DEFAULT 'INR',
    transaction_type            TEXT,
    order_id                    TEXT,
    merchant_order_id           TEXT,
    adjustment_id               TEXT,
    shipment_id                 TEXT,
    marketplace_name            TEXT,
    shipment_fee_type           TEXT,
    shipment_fee_amount         NUMERIC(14,2),
    order_fee_type              TEXT,
    order_fee_amount            NUMERIC(14,2),
    fulfillment_id              TEXT,
    posted_date                 DATE,
    order_item_code             TEXT,
    merchant_order_item_id      TEXT,
    sku                         TEXT,
    quantity_purchased          INT,
    price_type                  TEXT,
    price_amount                NUMERIC(14,2),
    item_related_fee_type       TEXT,
    item_related_fee_amount     NUMERIC(14,2),
    uploaded_at                 TIMESTAMPTZ DEFAULT NOW()
  )`,

  /* ── SKU Master — maps marketplace listing SKUs to master SKUs + COGS ──────── */
  `CREATE TABLE IF NOT EXISTS sku_master (
    id          SERIAL PRIMARY KEY,
    master_sku  TEXT NOT NULL,
    marketplace TEXT NOT NULL DEFAULT 'all',
    listing_sku TEXT NOT NULL,
    cogs        NUMERIC(14,2) NOT NULL DEFAULT 0,
    category    TEXT,
    created_at  TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(marketplace, listing_sku)
  )`,

  /* ── VB Export Master SKU — parent catalog level metadata, COGS & Weight Slabs ── */
  `CREATE TABLE IF NOT EXISTS vb_sku_master (
    vb_export_sku TEXT PRIMARY KEY,
    category      TEXT,
    cogs          NUMERIC(14,2) NOT NULL DEFAULT 0,
    weight_slab   NUMERIC(6,2),
    product_name  TEXT,
    created_at    TIMESTAMPTZ DEFAULT NOW(),
    updated_at    TIMESTAMPTZ DEFAULT NOW()
  )`,

  `CREATE TABLE IF NOT EXISTS catalog_cogs (
    id           SERIAL PRIMARY KEY,
    marketplace  TEXT NOT NULL DEFAULT 'all',
    catalog_id   TEXT NOT NULL,
    category     TEXT,
    cogs         NUMERIC(14,2) NOT NULL DEFAULT 0,
    product_name TEXT,
    brand_name   TEXT,
    updated_at   TIMESTAMPTZ DEFAULT NOW(),
    created_at   TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(marketplace, catalog_id)
  )`,

  /* ── Users — stores credentialed accounts and access levels ────────────────── */
  `CREATE TABLE IF NOT EXISTS users (
    id            SERIAL PRIMARY KEY,
    username      TEXT,
    email         TEXT NOT NULL UNIQUE,
    password_hash TEXT,
    role          TEXT DEFAULT 'viewer',
    firebase_uid  TEXT,
    created_at    TIMESTAMPTZ DEFAULT NOW()
  )`,

  `CREATE TABLE IF NOT EXISTS audit_events (
    id            BIGSERIAL PRIMARY KEY,
    actor_user_id INTEGER,
    actor_email   TEXT,
    actor_role    TEXT,
    action        TEXT NOT NULL,
    entity_type   TEXT,
    entity_id     TEXT,
    details       JSONB DEFAULT '{}'::jsonb,
    ip_address    TEXT,
    created_at    TIMESTAMPTZ DEFAULT NOW()
  )`,

  `CREATE TABLE IF NOT EXISTS rate_card_versions (
    id              BIGSERIAL PRIMARY KEY,
    marketplace     TEXT NOT NULL DEFAULT 'flipkart',
    seller_account  TEXT NOT NULL DEFAULT 'default',
    version_name    TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'draft',
    effective_from  DATE,
    effective_to    DATE,
    snapshot        JSONB NOT NULL,
    created_by      INTEGER,
    published_by    INTEGER,
    created_at      TIMESTAMPTZ DEFAULT NOW(),
    published_at    TIMESTAMPTZ,
    CONSTRAINT ck_rate_card_version_status CHECK (status IN ('draft','published','archived'))
  )`,

  /* Historical marketplace fee extraction log & dual-comparison snapshots.
     Enables comparing new extractions against both the last successfully
     validated extraction and the active database rate card, regardless of multi-day gaps. */
  `CREATE TABLE IF NOT EXISTS rate_card_extractions (
    id                  BIGSERIAL PRIMARY KEY,
    marketplace         TEXT NOT NULL DEFAULT 'flipkart',
    seller_account      TEXT NOT NULL DEFAULT 'default',
    extraction_date     DATE NOT NULL,
    extracted_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    status              TEXT NOT NULL DEFAULT 'staged',
    source              TEXT NOT NULL DEFAULT 'desktop_worker',
    rate_cards          JSONB NOT NULL DEFAULT '[]'::jsonb,
    parameters_summary  JSONB NOT NULL DEFAULT '{}'::jsonb,
    dual_comparison     JSONB NOT NULL DEFAULT '{}'::jsonb,
    anomalies           JSONB NOT NULL DEFAULT '[]'::jsonb,
    version_id          BIGINT,
    error_message       TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT ck_rate_card_extraction_status CHECK (status IN ('staged','validated','anomalies_detected','published','failed','incomplete'))
  )`,

  /* Delivery record for rate-card change emails. A successful Resend API
     request means accepted by Resend; final mailbox delivery/open events need
     a Resend webhook and are deliberately not inferred here. */
  `CREATE TABLE IF NOT EXISTS rate_card_notification_log (
    id                  BIGSERIAL PRIMARY KEY,
    event_type          TEXT NOT NULL,
    recipient           TEXT NOT NULL,
    subject             TEXT NOT NULL,
    payload             JSONB NOT NULL DEFAULT '{}'::jsonb,
    status              TEXT NOT NULL DEFAULT 'queued',
    provider_message_id TEXT,
    error_message       TEXT,
    created_at          TIMESTAMPTZ DEFAULT NOW(),
    sent_at             TIMESTAMPTZ
  )`,

  /* Amazon expected-charge rules.  Raw settlement lines remain unchanged;
     these are only the seller's verified commercial terms used for comparison.
     We intentionally do not seed public/default Amazon rates. */
  `CREATE TABLE IF NOT EXISTS amazon_rate_card_rules (
    id                  BIGSERIAL PRIMARY KEY,
    seller_account      TEXT NOT NULL DEFAULT 'default',
    fee_code            TEXT NOT NULL,
    program             TEXT NOT NULL DEFAULT 'ALL',
    category            TEXT NOT NULL DEFAULT 'ALL',
    brand_name          TEXT,
    weight_slab         TEXT,
    start_date          DATE,
    end_date            DATE,
    price_min           NUMERIC(12,2) NOT NULL DEFAULT 0,
    price_max           NUMERIC(12,2) NOT NULL DEFAULT 999999,
    calculation_basis   TEXT NOT NULL DEFAULT 'per_unit',
    rate                NUMERIC(14,6) NOT NULL,
    tax_rate            NUMERIC(8,6) NOT NULL DEFAULT 0.18,
    priority            INTEGER NOT NULL DEFAULT 0,
    is_active           BOOLEAN NOT NULL DEFAULT TRUE,
    notes               TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT ck_amazon_rule_program CHECK (program IN ('ALL','FBA','FLEX')),
    CONSTRAINT ck_amazon_rule_basis CHECK (calculation_basis IN ('per_order_line','per_unit','percent_of_sale')),
    CONSTRAINT ck_amazon_rule_price_range CHECK (price_max >= price_min),
    CONSTRAINT ck_amazon_rule_dates CHECK (end_date IS NULL OR start_date IS NULL OR end_date >= start_date)
  )`,

  `CREATE TABLE IF NOT EXISTS exception_resolutions (
    exception_key TEXT PRIMARY KEY,
    status        TEXT NOT NULL DEFAULT 'open',
    note          TEXT,
    resolved_by   INTEGER,
    resolved_at   TIMESTAMPTZ,
    updated_at    TIMESTAMPTZ DEFAULT NOW()
  )`,

  /* One claim can exist for each fee type on an order item.  The rate-audit
     screens already use this table; declaring it here makes a fresh database
     safe instead of leaving the dispute workflow dependent on old state. */
  `CREATE TABLE IF NOT EXISTS fee_disputes (
    id              SERIAL PRIMARY KEY,
    order_item_id   TEXT NOT NULL,
    fee_type        TEXT NOT NULL,
    expected_amount NUMERIC(14,2),
    actual_amount   NUMERIC(14,2),
    dispute_status  TEXT NOT NULL DEFAULT 'open',
    created_at      TIMESTAMPTZ DEFAULT NOW(),
    updated_at      TIMESTAMPTZ DEFAULT NOW(),
    CONSTRAINT uq_fee_disputes_item_fee UNIQUE (order_item_id, fee_type)
  )`,

  /* ── SOR Level Payment Reconciliation — invoice grain (2026.10.sor-invoice-1) ── */
  // Per-portal invoice headers. The UNIQUE constraint enforces de-dup of the
  // same physical invoice if it's uploaded twice. portal_id is the lowercase
  // portal slug from the AGENTS.md marketplace enumeration; portal_account is
  // the seller-account key (e.g. '10708' / '45833' for Myntra, 'ajio_main',
  // 'zepto_main', 'cocoblu_main' until Pawan names them).
  `CREATE TABLE IF NOT EXISTS sor_invoice (
    id              BIGSERIAL PRIMARY KEY,
    portal          TEXT NOT NULL,
    portal_account  TEXT NOT NULL DEFAULT 'default',
    invoice_no      TEXT NOT NULL,
    invoice_date    DATE,
    period_from     DATE,
    period_to       DATE,
    invoice_type    TEXT NOT NULL,
    gross_amount    NUMERIC(14,2),
    fee_amount      NUMERIC(14,2),
    tds_amount      NUMERIC(14,2),
    net_payable     NUMERIC(14,2),
    raw_payload     JSONB NOT NULL,
    uploaded_by     TEXT,
    uploaded_at     TIMESTAMPTZ DEFAULT NOW(),
    CONSTRAINT uq_sor_invoice_portal_account_no_type UNIQUE (portal, portal_account, invoice_no, invoice_type)
  )`,
  // Line items that link invoice ↔ order ↔ settlement. FK references on
  // settlement_id and order_row_id protect referential integrity — deleting
  // the parent settlement or order cascades into NULLs (not the lines
  // themselves) so audit history is preserved.
  // `line_type` is the SOR accounting-ledger discriminator (Phase 0.5):
  //   'sale'        — invoice sale line (qty × unit_price per SKU)
  //   'payment'     — payment line applied to this invoice
  //   'return'      — return line applied to this invoice
  //   'deduction'   — TDS / GST / reverse-charge / other debit note
  `CREATE TABLE IF NOT EXISTS sor_invoice_line (
    id              BIGSERIAL PRIMARY KEY,
    invoice_id      BIGINT NOT NULL REFERENCES sor_invoice(id) ON DELETE CASCADE,
    line_type       TEXT NOT NULL DEFAULT 'sale',
    order_id        TEXT,
    sku             TEXT,
    vb_export_sku   TEXT,
    quantity        INT,
    gross_amount    NUMERIC(14,2),
    fee_amount      NUMERIC(14,2),
    settlement_id   BIGINT REFERENCES settlements(id) ON DELETE SET NULL,
    order_row_id    BIGINT REFERENCES orders(id)      ON DELETE SET NULL,
    raw_payload     JSONB NOT NULL,
    -- Lineage: which pipeline owns the line (e.g. 'mp_invoices:ajio'). A
    -- re-sync replaces only its own lines on an invoice.
    source          TEXT,
    -- Upload streams (sor-streams-1): ledger entry date, document reference
    -- (UTR, credit note, debit note), label, and the idempotency key that
    -- makes a re-uploaded file update its lines instead of adding new ones.
    line_date       DATE,
    reference_no    TEXT,
    description     TEXT,
    source_key      TEXT,
    CONSTRAINT sor_invoice_line_line_type_check
        CHECK (line_type IN ('sale', 'payment', 'return', 'deduction'))
  )`,
  // Audit trail for SOR uploads. One row per uploaded file. The
  // ensureSorInvoiceSchema() migration below adds a trigger that mirrors
  // every insert into upload_log (with marketplace = portal) so existing
  // Audit History queries surface SOR uploads alongside marketplace
  // uploads — no Audit History code change required.
  `CREATE TABLE IF NOT EXISTS sor_upload_log (
    id            SERIAL PRIMARY KEY,
    portal        TEXT NOT NULL,
    portal_account TEXT NOT NULL DEFAULT 'default',
    filename      TEXT,
    rows_inserted INT DEFAULT 0,
    rows_updated  INT DEFAULT 0,
    rows_skipped  INT DEFAULT 0,
    status        TEXT,
    error_msg     TEXT,
    remark        TEXT,
    uploaded_by   TEXT,
    uploaded_at   TIMESTAMPTZ DEFAULT NOW()
  )`,
];

const INDEXES = [
  `CREATE INDEX IF NOT EXISTS IX_settlements_order_item ON settlements(order_item_id)`,
  `CREATE INDEX IF NOT EXISTS IX_settlements_order_id  ON settlements(order_id)`,
  `CREATE INDEX IF NOT EXISTS IX_settlements_payment_date ON settlements(payment_date)`,
  `CREATE INDEX IF NOT EXISTS IX_skipped_log ON upload_skipped_rows(upload_log_id)`,
  `CREATE INDEX IF NOT EXISTS IX_upload_log_history ON upload_log(uploaded_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS IX_upload_log_market_history ON upload_log(marketplace, uploaded_at DESC)`,
  `CREATE INDEX IF NOT EXISTS IX_upload_log_type_history ON upload_log(data_type, uploaded_at DESC)`,
  `CREATE INDEX IF NOT EXISTS IX_upload_log_cleared_history ON upload_log(data_cleared_at DESC, uploaded_at DESC)`,
  `CREATE INDEX IF NOT EXISTS IX_amzn_sett_order   ON amazon_settlement_items(order_id)`,
  `CREATE INDEX IF NOT EXISTS IX_amzn_sett_deposit  ON amazon_settlement_items(deposit_date)`,
  `CREATE INDEX IF NOT EXISTS IX_amzn_sett_sett_id  ON amazon_settlement_items(settlement_id)`,
  `CREATE INDEX IF NOT EXISTS IX_sku_master_listing ON sku_master(marketplace, listing_sku)`,
  `CREATE INDEX IF NOT EXISTS IX_sku_master_master  ON sku_master(master_sku)`,
  `CREATE INDEX IF NOT EXISTS IX_sku_master_category ON sku_master(category)`,
  `CREATE INDEX IF NOT EXISTS IX_vb_sku_master_category ON vb_sku_master(category)`,
  `CREATE INDEX IF NOT EXISTS IX_orders_vb_export_sku ON orders(vb_export_sku)`,
  `CREATE INDEX IF NOT EXISTS IX_orders_vb_export_cat ON orders(vb_export_category)`,
  `CREATE INDEX IF NOT EXISTS IX_catalog_cogs_lookup ON catalog_cogs(marketplace, catalog_id)`,
  `CREATE INDEX IF NOT EXISTS IX_audit_created ON audit_events(created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS IX_audit_actor ON audit_events(actor_user_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS IX_rate_versions_scope ON rate_card_versions(marketplace, seller_account, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS IX_rate_card_extractions_scope ON rate_card_extractions(marketplace, seller_account, extraction_date DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS IX_rate_card_notification_log_created ON rate_card_notification_log(created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS IX_amazon_rate_rules_match ON amazon_rate_card_rules(seller_account, fee_code, program, is_active, start_date DESC)`,
  `CREATE INDEX IF NOT EXISTS IX_orders_date_cat   ON orders(order_date, category, delivery_state, orders_status)`,
  /* Dashboard filters always start with marketplace and a time range. */
  `CREATE INDEX IF NOT EXISTS IX_orders_market_date ON orders(marketplace, order_date DESC)`,
  `CREATE INDEX IF NOT EXISTS IX_orders_market_order_sku ON orders(marketplace, order_id, sku)`,
  `CREATE INDEX IF NOT EXISTS IX_returns_item       ON returns(order_item_id)`,
  `CREATE INDEX IF NOT EXISTS IX_returns_market_requested ON returns(marketplace, return_requested_date DESC)`,
  `CREATE INDEX IF NOT EXISTS IX_returns_market_order_sku ON returns(marketplace, order_id, sku)`,
  `CREATE INDEX IF NOT EXISTS IX_meesho_item ON meesho_settlement_items(order_item_id)`,
  `CREATE INDEX IF NOT EXISTS IX_meesho_date ON meesho_settlement_items(payment_date)`,
  `CREATE INDEX IF NOT EXISTS IX_fko_item           ON fk_settlement_orders(order_item_id)`,
  `CREATE INDEX IF NOT EXISTS IX_fko_payment_date   ON fk_settlement_orders(payment_date)`,
  `CREATE INDEX IF NOT EXISTS IX_fko_market_payment ON fk_settlement_orders(marketplace, payment_date DESC)`,
  `CREATE INDEX IF NOT EXISTS IX_fko_neft_id        ON fk_settlement_orders(neft_id)`,
  `CREATE INDEX IF NOT EXISTS IX_spf_neft_id        ON fk_spf_claims(neft_id)`,
  `CREATE INDEX IF NOT EXISTS IX_storage_neft_id    ON fk_storage_recall(neft_id)`,
  `CREATE INDEX IF NOT EXISTS IX_ads_neft_id        ON fk_ads(neft_id)`,
  `CREATE INDEX IF NOT EXISTS IX_gadss_neft_id      ON fk_google_ads(neft_id)`,
  // ── Performance indexes added for the dashboard/report hot paths ────────────
  // "Unsettled order" queries filter orders by status + return_type IS NULL +
  // date range. The existing IX_orders_market_date helps the marketplace + date
  // part but the status / return_type filter is applied as a heap filter
  // without a covering index.
  `CREATE INDEX IF NOT EXISTS IX_orders_status_return_type_date ON orders(orders_status, return_type, order_date DESC)`,
  // Catalog COGS lookups join and count orders by fsn (catalog_cogs.catalog_id),
  // a full scan without an index on fsn. Many marketplaces share the same
  // catalog id (fsn), so a partial index on non-empty values keeps it tight.
  `CREATE INDEX IF NOT EXISTS IX_orders_fsn ON orders(fsn) WHERE fsn IS NOT NULL AND fsn <> ''`,
  // Myntra-specific seller_account queries can dominate when running with both
  // vb and ej accounts; the existing ix_orders_myntra_account_date is partial
  // on marketplace='myntra' but the brand-level filter still needs a fallback.
  `CREATE INDEX IF NOT EXISTS IX_orders_seller_account_date ON orders(seller_account, order_date DESC) WHERE seller_account IS NOT NULL`,
  // Filter sidebar pulls distinct marketplace/account pairs; the existing
  // IX_orders_market_account_date covers (marketplace, seller_account) but a
  // seller_account-only index helps filter-only requests.
  `CREATE INDEX IF NOT EXISTS IX_returns_market_account_requested ON returns(marketplace, seller_account, return_requested_date DESC)`,
  // ── Round 2 — bundle-side and tail query coverage ───────────────────────────
  // orders(vb_export_sku) (COGS_JOINS / master-catalog joins) is IX_orders_vb_export_sku
  // above; a second, partial definition with the same name was never created.
  // returns(order_item_id), on the critical path of order_returns and nearly
  // every report, is IX_returns_item above (a second copy was dropped by
  // 2026.11.redundant-indexes-1).
  // Faster sidebar filter for the Returns tab and the Returns tab's source
  // drill-down on (marketplace, return_status, return_requested_date).
  `CREATE INDEX IF NOT EXISTS IX_returns_market_status_requested ON returns(marketplace, return_status, return_requested_date DESC) WHERE return_status IS NOT NULL`,
  /* SOR invoice — drives /sor/* pages and the SOR reconciliation views. */
  `CREATE INDEX IF NOT EXISTS IX_sor_invoice_portal ON sor_invoice(portal, portal_account)`,
  `CREATE INDEX IF NOT EXISTS IX_sor_invoice_date   ON sor_invoice(invoice_date DESC)`,
  `CREATE INDEX IF NOT EXISTS IX_sor_invoice_period ON sor_invoice(period_from, period_to)`,
  `CREATE INDEX IF NOT EXISTS IX_sor_invoice_line_order ON sor_invoice_line(order_id) WHERE order_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS IX_sor_invoice_line_sku   ON sor_invoice_line(vb_export_sku) WHERE vb_export_sku IS NOT NULL`,
  // sor_invoice_line(invoice_id) is served by IX_sor_invoice_line_invoice_cover
  // (created in ensureSorLedgerSchema).
  // Phase 0.5 — the line_type covering index and the FK-column indexes are
  // created INSIDE ensureSorLedgerSchema after the columns are added, so
  // existing installs that pre-date the columns don't crash on this DDL.
  `CREATE INDEX IF NOT EXISTS IX_sor_upload_log_portal_date ON sor_upload_log(portal, uploaded_at DESC)`,
];

// Startup DDL runs where the schema is owned: the production container (CI
// deploy) or a database a developer explicitly opts in. A development backend
// usually points at the shared production database — directly or through the
// SSH tunnel on 127.0.0.1, so the host cannot tell them apart — and an
// unmerged branch's migrations must never reach it before review.
export function schemaMigrationsEnabled(env = process.env) {
  if (env.NODE_ENV === 'production') return true;
  return /^(1|true|yes)$/i.test(String(env.RUN_SCHEMA_MIGRATIONS || '').trim());
}

// Session-level advisory lock held for the whole initDb run. Two backends
// booting together (a deploy overlapping a restart) otherwise raced the same
// DDL; the second now waits, then finds the schema current and takes the fast
// path. Advisory locks are per database, so the other databases on the shared
// server are unaffected.
export const SCHEMA_INIT_LOCK_KEY = 7_140_231_100;
// Limits for the startup DDL session. A table lock request queues every later
// session behind it, so no statement may wait longer than lock_timeout for one;
// a timed-out step is retried on the next attempt. statement_timeout matches
// runVersionedMigration.
export const SCHEMA_DDL_LOCK_TIMEOUT = '3s';
export const SCHEMA_DDL_STATEMENT_TIMEOUT = '120s';

// SQLSTATEs of a statement cancelled by lock_timeout / statement_timeout.
const INTERRUPTED_SQLSTATES = new Set(['55P03', '57014']);
const SQL_IDENTIFIER = String.raw`("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)`;
const ADD_COLUMN_SQL = new RegExp(String.raw`^\s*ALTER\s+TABLE\s+${SQL_IDENTIFIER}\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+${SQL_IDENTIFIER}\s`, 'i');
const DROP_NOT_NULL_SQL = new RegExp(String.raw`^\s*ALTER\s+TABLE\s+${SQL_IDENTIFIER}\s+ALTER\s+COLUMN\s+${SQL_IDENTIFIER}\s+DROP\s+NOT\s+NULL\s*$`, 'i');
// Any other statement that can remove a column or relation (DROP CONSTRAINT
// drops its index too) makes the catalog snapshot stale.
const REMOVES_SCHEMA_OBJECTS_SQL = /\bDROP\s+(INDEX|CONSTRAINT|COLUMN|TABLE)\b|\bRENAME\b/i;
const CREATE_INDEX_SQL = new RegExp(String.raw`^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+${SQL_IDENTIFIER}\s+ON\s`, 'i');
const SCHEMA_VERSION_INSERT_SQL = /^\s*INSERT\s+INTO\s+schema_version\b/i;

function sqlIdentifier(raw) {
  return raw.startsWith('"') ? raw.slice(1, -1).replace(/""/g, '"') : raw.toLowerCase();
}

// True for one statement with one action. Literals and parenthesised groups
// (NUMERIC(14,2), index column lists) are removed first, so a remaining comma
// or semicolon marks a second ALTER action or a second statement. Comments,
// dollar quoting and E'' strings can hide either, so such text never counts.
function isSingleSqlAction(sql) {
  if (/--|\/\*|\$\w*\$|(^|\W)E'/i.test(sql)) return false;
  let flat = sql.replace(/'(?:[^']|'')*'/g, "''");
  for (let previous = ''; previous !== flat;) {
    previous = flat;
    flat = flat.replace(/\([^()]*\)/g, '');
  }
  return !/[,;]/.test(flat.trim().replace(/;$/, ''));
}

async function loadSchemaCatalog(client) {
  const columns = new Map();
  const { rows: columnRows } = await client.query(`
    SELECT table_name, column_name, is_nullable = 'YES' AS nullable
    FROM information_schema.columns
    WHERE table_schema = current_schema()
  `);
  for (const row of columnRows) {
    if (!columns.has(row.table_name)) columns.set(row.table_name, new Map());
    columns.get(row.table_name).set(row.column_name, row.nullable);
  }
  const { rows: relationRows } = await client.query(`
    SELECT relname FROM pg_class WHERE relnamespace = current_schema()::regnamespace
  `);
  return { columns, relations: new Set(relationRows.map(row => row.relname)) };
}

/**
 * The queryable the startup schema pass runs on: one dedicated client, so the
 * advisory lock and the session's lock_timeout cover every statement.
 *
 * ADD COLUMN IF NOT EXISTS, ALTER COLUMN ... DROP NOT NULL and CREATE INDEX IF
 * NOT EXISTS lock their table (ACCESS EXCLUSIVE or SHARE) even when they change
 * nothing. They are skipped when a catalog snapshot already shows the end
 * state; otherwise the unchanged statement runs and its IF NOT EXISTS still
 * decides. The snapshot is read on first use and again after any statement
 * that drops or renames objects, so it can only be stale towards "missing",
 * which just means the statement runs as before.
 *
 * Many startup statements swallow their errors. A statement cancelled by
 * lock_timeout or statement_timeout is remembered, and from then on no
 * schema_version row is written in this run, so a step that did not finish is
 * retried on the next attempt instead of being recorded as applied.
 */
export function createSchemaInitQueryable(client) {
  const interrupted = [];
  let catalog = null;

  // A failed catalog read only means "not known to be applied": the
  // statement then runs, and its own outcome is what gets recorded.
  async function alreadyApplied(text) {
    try {
      return await matchesCatalog(text);
    } catch {
      return false;
    }
  }

  async function matchesCatalog(text) {
    if (!isSingleSqlAction(text)) return false;
    let match = ADD_COLUMN_SQL.exec(text);
    if (match) {
      catalog ??= await loadSchemaCatalog(client);
      return catalog.columns.get(sqlIdentifier(match[1]))?.has(sqlIdentifier(match[2])) ?? false;
    }
    match = DROP_NOT_NULL_SQL.exec(text);
    if (match) {
      catalog ??= await loadSchemaCatalog(client);
      return catalog.columns.get(sqlIdentifier(match[1]))?.get(sqlIdentifier(match[2])) === true;
    }
    match = CREATE_INDEX_SQL.exec(text);
    if (match) {
      catalog ??= await loadSchemaCatalog(client);
      return catalog.relations.has(sqlIdentifier(match[1]));
    }
    return false;
  }

  // Keep the snapshot true after a statement this run applied itself.
  function recordApplied(text) {
    if (!catalog) return;
    if (!isSingleSqlAction(text)) {
      if (REMOVES_SCHEMA_OBJECTS_SQL.test(text)) catalog = null;
      return;
    }
    let match = ADD_COLUMN_SQL.exec(text);
    if (match) {
      const table = sqlIdentifier(match[1]);
      if (!catalog.columns.has(table)) catalog.columns.set(table, new Map());
      // Nullability unknown: a later DROP NOT NULL still runs.
      catalog.columns.get(table).set(sqlIdentifier(match[2]), null);
      return;
    }
    match = DROP_NOT_NULL_SQL.exec(text);
    if (match) {
      catalog.columns.get(sqlIdentifier(match[1]))?.set(sqlIdentifier(match[2]), true);
      return;
    }
    match = CREATE_INDEX_SQL.exec(text);
    if (match) {
      catalog.relations.add(sqlIdentifier(match[1]));
      return;
    }
    if (REMOVES_SCHEMA_OBJECTS_SQL.test(text)) catalog = null;
  }

  function interruptedError() {
    return new Error(
      `${interrupted.length} startup schema statement(s) timed out (first: "${interrupted[0]}"); `
      + 'no schema version is recorded so the next attempt retries them.',
    );
  }

  return {
    async query(text, params) {
      if (typeof text === 'string') {
        if (interrupted.length && SCHEMA_VERSION_INSERT_SQL.test(text)) throw interruptedError();
        if (await alreadyApplied(text)) return { rows: [], rowCount: 0, skipped: true };
      }
      try {
        const result = await client.query(text, params);
        if (typeof text === 'string') recordApplied(text);
        return result;
      } catch (error) {
        if (INTERRUPTED_SQLSTATES.has(error?.code)) {
          interrupted.push(String(text?.text ?? text).replace(/\s+/g, ' ').trim().slice(0, 120));
        }
        throw error;
      }
    },
    throwIfInterrupted() {
      if (interrupted.length) throw interruptedError();
    },
  };
}

// Waits while another backend runs initDb. The wait is a Node-side poll, not
// a blocking pg_advisory_lock: a backend blocked inside a statement holds a
// snapshot, and the lock holder's CREATE INDEX CONCURRENTLY waits for every
// older snapshot to finish — a cycle through Node that PostgreSQL's deadlock
// detector cannot see.
export const SCHEMA_INIT_LOCK_POLL_MS = 1_000;

async function acquireSchemaInitLock(client) {
  for (let attempt = 0; ; attempt += 1) {
    const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS locked', [SCHEMA_INIT_LOCK_KEY]);
    if (rows[0]?.locked) return;
    if (attempt % 30 === 0) console.log('[db] Another backend is applying startup migrations; waiting for it to finish…');
    await new Promise(resolve => setTimeout(resolve, SCHEMA_INIT_LOCK_POLL_MS));
  }
}

// The pool's release only resets statement_timeout. If the session cannot be
// cleaned up, destroying it releases the advisory lock server-side.
async function releaseSchemaInitClient(client) {
  try {
    await client.query('RESET lock_timeout; RESET statement_timeout');
    await client.query('SELECT pg_advisory_unlock($1)', [SCHEMA_INIT_LOCK_KEY]);
    client.release();
  } catch (error) {
    client.release(error instanceof Error ? error : new Error(String(error)));
  }
}

/**
 * Every self-versioned step, view and read model, in dependency order. An up-to-date database runs only this list; a new
 * or older one runs it after the full pass in initDb has created the tables, columns and indexes it needs.
 */
async function applyVersionedSchema(pool, db) {
  await ensureMyntraUploadSchema(db);
  await ensureMyntraSellerIdSchema(db);
  await ensureUploadAuditRetentionSchema(db);
  await ensureNormalizedRateCardSchema(db);
  await ensureRateCardLoaderColumns(db);
  await ensureMpInvoiceIdempotencySchema(db);
  await ensureMpLedgerIdempotencySchema(db);
  await ensureMyntraPaymentLinkageSchema(db);
  await ensureMyntraOrderTypeSchema(db);
  await ensureMyntraItemizedFeesSchema(db);
  await ensureMyntraRtoReturnDateFix(db);
  await ensureMyntraPartnerWarehouseSchema(db);
  await ensureMyntraBlankTrackingRtoFix(db);
  await ensureMyntraBlankTrackingCancelledFix(db);
  await ensureMyntraShippedSyntheticReturnsCleanup(pool);
  await ensureMyntraEjRateCardsSeed(db);
  await ensureSorSchema(pool);
  await ensureMarketplaceAnalysisSchema(pool);
  await ensureMyntraLogisticsSchema(pool);
  await ensureMyntraLogisticsZoneSchema(pool);
  await ensureMeeshoSchema(pool);
  await ensureOrdersAccountIdentity(pool, db);
  await ensureDbConnectionOptimization(db);
  await ensureRedundantIndexCleanup(pool);
  scheduleBackgroundIndexBuilds(pool);
  await ensureMarketplaceCredentialsSchema(db);
  recordRateCardWorkerReadiness(await ensureRateCardWorkerSchema(pool));
  await ensureAmazonSpApiSchema(pool);
  await ensureOmsguruSchema(pool);
  // A read-model migration changes the view definition as well as the
  // backing table, so it must run on already-current installations too.
  // Per-shipment Amazon Sale Order ledger (CREATE TABLE IF NOT EXISTS).
  await db.query(AMAZON_SALE_ORDER_SHIPMENTS_DDL);
  await ensureAmazonSettlementReportingRollups(pool, db);
  await ensureOrderReturnsView(db);
  await ensureUnifiedSettlementsView(db);
  await ensureOrderSettlementTotals(pool, db);
  await ensureOrderItemsSummaryView(db);
  await ensureApiKeysSchema(pool);
  // Last: it puts triggers on tables the steps above create.
  await runVersionedMigration(pool, REPORT_STORE_SCHEMA_VERSION, applyReportStoreSchema);
  await runVersionedMigration(pool, REPORT_ORDER_FACTS_SCHEMA_VERSION, applyReportOrderFactsSchema);
}

export async function initDb() {
  if (!(await isDbConfigured())) {
    console.log('[db] PostgreSQL not configured — skipping schema init');
    return;
  }
  if (!schemaMigrationsEnabled()) {
    console.warn('[db] Schema migrations skipped: NODE_ENV is not "production". Set RUN_SCHEMA_MIGRATIONS=true to apply this branch\'s migrations to the configured database (never the shared production database).');
    return;
  }
  let client = null;
  try {
    const pool = getPool();
    client = await pool.connect();
    await acquireSchemaInitLock(client);
    await client.query(`SET lock_timeout = '${SCHEMA_DDL_LOCK_TIMEOUT}'; SET statement_timeout = '${SCHEMA_DDL_STATEMENT_TIMEOUT}'`);
    // Schema work goes through `db`. `pool` is only passed to steps that own
    // their own transaction (they connect a client and BEGIN) and to
    // ensureLookupIndexes, whose CONCURRENTLY builds take no blocking lock but
    // do wait out older transactions, which a 3 s lock_timeout would fail.
    const db = createSchemaInitQueryable(client);

    // schema_version is deliberately created before the rest of the schema so
    // established installations can skip startup DDL entirely. On a fresh or
    // older database the full migration below still runs once as before.
    await db.query(`
      CREATE TABLE IF NOT EXISTS schema_version (
        id SERIAL PRIMARY KEY,
        version TEXT NOT NULL UNIQUE,
        applied_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    const { rowCount: alreadyCurrent } = await db.query(
      `SELECT 1 FROM schema_version WHERE version = $1 LIMIT 1`,
      [CURRENT_SCHEMA_VERSION],
    );
    if (alreadyCurrent) {
      await applyVersionedSchema(pool, db);
      // A view replacement that timed out (and was logged) would otherwise
      // leave the previous definition in place until the next restart.
      db.throwIfInterrupted();
      console.log(`[db] Schema ${CURRENT_SCHEMA_VERSION} already ready; skipping startup DDL.`);
      return;
    }

    for (const ddl of TABLES)   { await db.query(ddl); }

    // Column migrations – safe to run on existing tables
    await db.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS brand TEXT`);
    await db.query(`ALTER TABLE returns ADD COLUMN IF NOT EXISTS return_cancellation_reason TEXT`);
    await db.query(`ALTER TABLE returns ADD COLUMN IF NOT EXISTS tech_visit_sla TEXT`);
    await db.query(`ALTER TABLE returns ADD COLUMN IF NOT EXISTS tech_visit_by_date DATE`);
    await db.query(`ALTER TABLE returns ADD COLUMN IF NOT EXISTS tech_visit_completion_datetime TEXT`);
    await db.query(`ALTER TABLE returns ADD COLUMN IF NOT EXISTS tech_visit_completion_breach TEXT`);
    await db.query(`ALTER TABLE returns ADD COLUMN IF NOT EXISTS return_completion_sla TEXT`);
    await db.query(`ALTER TABLE returns ADD COLUMN IF NOT EXISTS return_complete_by_date DATE`);
    await db.query(`ALTER TABLE returns ADD COLUMN IF NOT EXISTS return_completion_date DATE`);
    await db.query(`ALTER TABLE returns ADD COLUMN IF NOT EXISTS return_completion_breach TEXT`);
    await db.query(`ALTER TABLE returns ADD COLUMN IF NOT EXISTS return_cancellation_date DATE`);

    await db.query(`ALTER TABLE upload_skipped_rows ADD COLUMN IF NOT EXISTS skip_reason TEXT`).catch(() => {});
    // returns are keyed by marketplace + seller account + order_item_id (applyVersionedSchema), not by return_id
    await db.query(`ALTER TABLE returns ALTER COLUMN return_id DROP NOT NULL`).catch(() => {});
    await db.query(`ALTER TABLE returns DROP CONSTRAINT IF EXISTS uq_return_id`).catch(() => {});
    await db.query(`ALTER TABLE returns DROP CONSTRAINT IF EXISTS "UQ_return_id"`).catch(() => {});

    // RC table migrations — add marketplace column so rates are scoped per marketplace
    for (const t of ['rc_commission','rc_fixed_fee','rc_collection_fee','rc_pick_pack','rc_reverse_shipping']) {
      await db.query(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS marketplace TEXT NOT NULL DEFAULT 'flipkart'`).catch(() => {});
    }
    // Collection fee: mixed flat-₹ / % per slab + FBF vs Non-FBF fulfilment distinction
    await db.query(`ALTER TABLE rc_collection_fee ADD COLUMN IF NOT EXISTS fulfilment_type TEXT DEFAULT 'All'`).catch(() => {});
    // Pick & Pack: add fulfilment_type so FBA vs Flex can have different rates (Amazon)
    await db.query(`ALTER TABLE rc_pick_pack ADD COLUMN IF NOT EXISTS fulfilment_type TEXT NOT NULL DEFAULT 'ALL'`).catch(() => {});
    await db.query(`ALTER TABLE rc_collection_fee ADD COLUMN IF NOT EXISTS prepaid_type    TEXT DEFAULT 'pct'`).catch(() => {});
    await db.query(`ALTER TABLE rc_collection_fee ADD COLUMN IF NOT EXISTS postpaid_type   TEXT DEFAULT 'pct'`).catch(() => {});
    // seller_account — scopes rate cards per seller account / brand (e.g. Myntra brand names)
    for (const t of ['rc_commission','rc_fixed_fee','rc_collection_fee','rc_pick_pack','rc_reverse_shipping']) {
      await db.query(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS seller_account TEXT NOT NULL DEFAULT 'default'`).catch(() => {});
    }
    // Reverse shipping is rate-carded by both order item value and weight.
    // Existing rows retain their previous behaviour through this unrestricted range.
    await db.query(`ALTER TABLE rc_reverse_shipping ADD COLUMN IF NOT EXISTS price_min NUMERIC(12,2) NOT NULL DEFAULT 0`).catch(() => {});
    await db.query(`ALTER TABLE rc_reverse_shipping ADD COLUMN IF NOT EXISTS price_max NUMERIC(12,2) NOT NULL DEFAULT 999999`).catch(() => {});
    await db.query(`ALTER TABLE users ALTER COLUMN role SET DEFAULT 'viewer'`).catch(() => {});
    await db.query(`UPDATE users SET role = 'operator' WHERE role = 'user'`).catch(() => {});
    // seller_account on orders — identifies which brand/account an order belongs to (Myntra brand etc.)
    await db.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS seller_account TEXT NOT NULL DEFAULT 'default'`).catch(() => {});
    await db.query(`ALTER TABLE returns ADD COLUMN IF NOT EXISTS seller_account TEXT NOT NULL DEFAULT 'default'`).catch(() => {});
    await db.query(`CREATE INDEX IF NOT EXISTS IX_orders_market_account_date ON orders(marketplace, seller_account, order_date DESC)`).catch(() => {});
    // marketplace_accounts — stores named accounts/brands per marketplace
    await db.query(`
      CREATE TABLE IF NOT EXISTS marketplace_accounts (
        id           SERIAL PRIMARY KEY,
        marketplace  TEXT NOT NULL,
        account_id   TEXT NOT NULL,
        display_name TEXT NOT NULL,
        is_active    BOOLEAN DEFAULT true,
        created_at   TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(marketplace, account_id)
      )
    `).catch(() => {});
    // Seed one default account per marketplace. Myntra is deliberately split
    // into its two operating accounts below; its legacy default stays only for
    // old data and is deactivated once it no longer contains invoice rows.
    for (const [mp, name] of [['flipkart','Flipkart'],['amazon','Amazon'],['myntra','Myntra'],['meesho','Meesho'],['jiomart','JioMart']]) {
      await db.query(
        `INSERT INTO marketplace_accounts (marketplace, account_id, display_name) VALUES ($1,'default',$2) ON CONFLICT DO NOTHING`,
        [mp, name]
      ).catch(() => {});
    }
    for (const [accountId, displayName] of [
      ['myntra_vb', 'Myntra (VB)'],
      ['myntra_ej', 'Myntra (EJ)'],
    ]) {
      await db.query(
        `INSERT INTO marketplace_accounts (marketplace, account_id, display_name)
         VALUES ('myntra', $1, $2)
         ON CONFLICT (marketplace, account_id)
         DO UPDATE SET display_name = EXCLUDED.display_name, is_active = TRUE`,
        [accountId, displayName]
      ).catch(() => {});
    }
    // Seed default charges_config entries (ON CONFLICT DO NOTHING preserves user customizations)
    const DEFAULT_CHARGES = [
      ['commission',              'Commission',                    'marketplace_fee',  0],
      ['fixed_fee',               'Fixed Fee',                     'marketplace_fee',  1],
      ['collection_fee',          'Collection Fee',                'marketplace_fee',  2],
      ['pick_pack_fee',           'Pick & Pack Fee',               'marketplace_fee',  3],
      ['shipping_fee',            'Shipping Fee',                  'logistics',        4],
      ['reverse_shipping',        'Reverse Shipping',              'logistics',        5],
      ['franchise_fee',           'Franchise Fee',                 'marketplace_fee',  6],
      ['customer_addon_recovery', 'Customer Addon Recovery',       'marketplace_fee',  7],
      ['no_cost_emi',             'No Cost EMI Fee',               'marketplace_fee',  8],
      ['shopsy_marketing',        'Shopsy Marketing Fee',          'marketplace_fee',  9],
      ['cancellation_fee',        'Cancellation Fee',              'marketplace_fee', 10],
      ['tcs',                     'TCS (Tax Collected at Source)', 'tax',             11],
      ['tds',                     'TDS (Tax Deducted at Source)',  'tax',             12],
      ['gst_on_mp_fees',          'GST on MP Fees',                'tax',             13],
      ['fk_ads',                  'Flipkart Ads Spend',            'ads',             14],
      ['fk_storage',              'Storage & Recall Fees',         'storage',         15],
    ];
    for (const [key, label, category, sortOrder] of DEFAULT_CHARGES) {
      await db.query(
        `INSERT INTO charges_config (key, label, category, source, sort_order)
         VALUES ($1,$2,$3,'data',$4) ON CONFLICT (key) DO NOTHING`,
        [key, label, category, sortOrder]
      );
    }

    // SKU master — add lifecycle fields (safe on existing tables)
    await db.query(`ALTER TABLE sku_master ADD COLUMN IF NOT EXISTS launch_date DATE`).catch(() => {});
    await db.query(`ALTER TABLE sku_master ADD COLUMN IF NOT EXISTS product_name TEXT`).catch(() => {});
    await db.query(`ALTER TABLE sku_master ADD COLUMN IF NOT EXISTS weight_slab NUMERIC(6,2)`).catch(() => {});
    // SKU master — brand_name: master brand column, backfills orders.brand_name automatically
    await db.query(`ALTER TABLE sku_master ADD COLUMN IF NOT EXISTS brand_name TEXT`).catch(() => {});
    await db.query(`ALTER TABLE sku_master ADD COLUMN IF NOT EXISTS category TEXT`).catch(() => {});

    // Orders — add vb_export_sku and vb_export_category
    await db.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS vb_export_sku TEXT`).catch(() => {});
    await db.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS vb_export_category TEXT`).catch(() => {});

    // Returns — add return_date column (used by Amazon returns report)
    await db.query(`ALTER TABLE returns ADD COLUMN IF NOT EXISTS return_date DATE`).catch(() => {});

    // Orders — add brand_name (mapped from 'Brand' column in FK/Amazon order report)
    await db.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS brand_name TEXT`).catch(() => {});
    // Amazon is a single-brand account. Apply the business identity at the
    // canonical order layer so every dashboard and rate comparison agrees.
    await db.query(`
      UPDATE orders
      SET brand_name = $1, brand = $1
      WHERE marketplace = 'amazon'
        AND (brand_name IS DISTINCT FROM $1 OR brand IS DISTINCT FROM $1)
    `, [AMAZON_BRAND]).catch(e => console.warn('[db] Amazon brand backfill:', e.message));

    // RC commission — brand-specific rates: brand_name NULL = applies to all brands (fallback)
    await db.query(`ALTER TABLE rc_commission ADD COLUMN IF NOT EXISTS brand_name TEXT DEFAULT NULL`).catch(() => {});

    // Franchise fee rate card table (FK charges flat ₹/order for certain brands/categories)
    await db.query(`
      CREATE TABLE IF NOT EXISTS rc_franchise_fee (
        id             SERIAL PRIMARY KEY,
        category       TEXT NOT NULL DEFAULT 'ALL',
        brand_name     TEXT DEFAULT NULL,
        marketplace    TEXT NOT NULL DEFAULT 'flipkart',
        seller_account TEXT NOT NULL DEFAULT 'default',
        start_date     DATE,
        end_date       DATE,
        price_min      NUMERIC(12,2) DEFAULT 0,
        price_max      NUMERIC(12,2) DEFAULT 999999,
        rate           NUMERIC(10,2) NOT NULL DEFAULT 0,
        updated_at     TIMESTAMPTZ DEFAULT NOW()
      )
    `).catch(() => {});

    // ── Rate Card schema hardening ────────────────────────────────────────────
    // Add CHECK constraints, UNIQUE constraints, and covering indexes for the
    // six rc_* rate tables. These were missing historically:
    //   * no CHECK on (end_date >= start_date)
    //   * no UNIQUE constraint (double-saves could insert duplicates)
    //   * only the PK index (every "active rule for today" lookup was a seq scan)
    //
    // All migrations are idempotent (`IF NOT EXISTS`) and degrade gracefully
    // (`.catch(() => {})`) so older Postgres versions or partial state can't
    // block startup.
    const RC_TABLES = ['rc_commission', 'rc_fixed_fee', 'rc_collection_fee', 'rc_pick_pack', 'rc_reverse_shipping', 'rc_franchise_fee'];
    for (const tbl of RC_TABLES) {
      // Date-range sanity
      await db.query(
        `DO $$ BEGIN
          ALTER TABLE ${tbl}
            ADD CONSTRAINT ${tbl}_dates_ok
            CHECK (start_date IS NULL OR end_date IS NULL OR end_date >= start_date);
        EXCEPTION WHEN duplicate_object THEN NULL;
        END $$;`
      ).catch(() => {});
      // Prevent accidental duplicate rules per marketplace+account+category+brand+date+price-band.
      // Only these two have a brand; ensureRateCardWorkerSchema keys the others by fulfilment or weight slab.
      if (['rc_commission', 'rc_franchise_fee'].includes(tbl)) await db.query(
        `CREATE UNIQUE INDEX IF NOT EXISTS ${tbl}_uniq_period
         ON ${tbl} (marketplace, seller_account, category, COALESCE(brand_name, ''),
                    start_date, end_date, price_min, price_max)`
      ).catch(() => {});
      // Covering index for the dominant query shape: active rules per
      // marketplace + account + category, sorted by recency.
      await db.query(
        `CREATE INDEX IF NOT EXISTS ${tbl}_match
         ON ${tbl} (marketplace, seller_account, category, start_date DESC NULLS LAST, end_date DESC NULLS LAST)`
      ).catch(() => {});
      // Partial index for the "currently active" subset (end_date IS NULL).
      await db.query(
        `CREATE INDEX IF NOT EXISTS ${tbl}_active_null_end
         ON ${tbl} (marketplace, seller_account, category)
         WHERE end_date IS NULL`
      ).catch(() => {});
    }
    // Migration: add SPF received tracking columns
    await db.query(`ALTER TABLE fk_settlement_orders ADD COLUMN IF NOT EXISTS spf_received BOOLEAN DEFAULT FALSE`).catch(() => {});
    await db.query(`ALTER TABLE fk_settlement_orders ADD COLUMN IF NOT EXISTS spf_received_date DATE`).catch(() => {});
    await db.query(`ALTER TABLE fk_settlement_orders ADD COLUMN IF NOT EXISTS spf_received_amount NUMERIC(14,2) DEFAULT 0`).catch(() => {});
    await db.query(`ALTER TABLE fk_settlement_orders ADD COLUMN IF NOT EXISTS spf_received_neft_id TEXT`).catch(() => {});
    await db.query(`ALTER TABLE returns ADD COLUMN IF NOT EXISTS is_received BOOLEAN DEFAULT FALSE`).catch(() => {});
    await db.query(`ALTER TABLE returns ADD COLUMN IF NOT EXISTS received_date DATE`).catch(() => {});
      await db.query(`ALTER TABLE meesho_settlement_items ADD COLUMN IF NOT EXISTS reverse_shipping NUMERIC(10,2) DEFAULT 0`).catch(() => {});

    // order_spf_tracking: track SPF received vs not received per order
    await db.query(`
      CREATE TABLE IF NOT EXISTS order_spf_tracking (
        id SERIAL PRIMARY KEY,
        order_item_id TEXT NOT NULL,
        spf_deducted NUMERIC(14,2) DEFAULT 0,
        spf_received BOOLEAN DEFAULT FALSE,
        spf_received_date DATE,
        spf_received_amount NUMERIC(14,2) DEFAULT 0,
        spf_claim_id TEXT,
        neft_id TEXT,
        status TEXT DEFAULT 'pending',
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        CONSTRAINT uq_spf_order UNIQUE (order_item_id)
      )
    `).catch(() => {});

    // ── Multi-marketplace settlement ─────────────────────────────────────────
    // mp_config: registry of all marketplaces + their reconciliation type
    await db.query(`
      CREATE TABLE IF NOT EXISTS mp_config (
        marketplace   VARCHAR(50)  PRIMARY KEY,
        display_name  VARCHAR(100) NOT NULL,
        reco_type     VARCHAR(20)  NOT NULL DEFAULT 'order',  -- order | invoice | ledger
        is_active     BOOLEAN      DEFAULT TRUE,
        color         VARCHAR(20)  DEFAULT 'slate',
        notes         TEXT,
        created_at    TIMESTAMPTZ  DEFAULT NOW()
      )
    `).catch(() => {});

    // Seed known marketplaces (idempotent)
    await db.query(`
      INSERT INTO mp_config (marketplace, display_name, reco_type, color) VALUES
        ('flipkart',  'Flipkart',    'order',   'indigo'),
        ('shopsy',    'Shopsy',      'order',   'violet'),
        ('amazon',    'Amazon',      'order',   'amber'),
        ('myntra',    'Myntra SOR',  'invoice', 'rose'),
        ('meesho',    'Meesho',      'order',   'emerald'),
        ('zepto',     'Zepto',       'ledger',  'emerald'),
        ('cocoblue',  'Cocoblue',    'invoice', 'sky')
      ON CONFLICT (marketplace) DO NOTHING
    `).catch(() => {});

    // mp_invoices: invoice-based reconciliation (Myntra SOR, Cocoblue, etc.)
    await db.query(`
      CREATE TABLE IF NOT EXISTS mp_invoices (
        id                  SERIAL PRIMARY KEY,
        marketplace         VARCHAR(50)  NOT NULL,
        seller_account      VARCHAR(100) DEFAULT 'default',
        invoice_number      VARCHAR(100),
        invoice_date        DATE,
        dispatch_date       DATE,
        sku                 TEXT,
        product_title       TEXT,
        quantity            INTEGER      DEFAULT 1,
        mrp                 NUMERIC(14,2) DEFAULT 0,
        selling_price       NUMERIC(14,2) DEFAULT 0,
        invoice_amount      NUMERIC(14,2) DEFAULT 0,
        commission_pct      NUMERIC(8,4)  DEFAULT 0,
        commission_amount   NUMERIC(14,2) DEFAULT 0,
        tds_pct             NUMERIC(8,4)  DEFAULT 0,
        tds_amount          NUMERIC(14,2) DEFAULT 0,
        other_deductions    NUMERIC(14,2) DEFAULT 0,
        net_payable         NUMERIC(14,2) DEFAULT 0,
        amount_received     NUMERIC(14,2) DEFAULT 0,
        payment_date        DATE,
        payment_reference   TEXT,
        order_release_id     TEXT,
        order_line_id        TEXT,
        return_id            TEXT,
        order_type           TEXT,
        tcs_amount           NUMERIC(14,2),
        fixed_fee_amount     NUMERIC(14,2),
        shipping_fee_amount  NUMERIC(14,2),
        pick_pack_fee_amount NUMERIC(14,2),
        gateway_fee_amount   NUMERIC(14,2),
        gst_on_mp_fees       NUMERIC(14,2),
        source_fingerprint  TEXT,
        status              VARCHAR(30)   DEFAULT 'Pending',
        notes               TEXT,
        upload_batch        VARCHAR(100),
        created_at          TIMESTAMPTZ   DEFAULT NOW(),
        updated_at          TIMESTAMPTZ   DEFAULT NOW()
      )
    `).catch(() => {});
    await db.query(`CREATE INDEX IF NOT EXISTS IX_mp_inv_mp    ON mp_invoices(marketplace)`).catch(() => {});
    await db.query(`CREATE INDEX IF NOT EXISTS IX_mp_inv_date  ON mp_invoices(invoice_date)`).catch(() => {});
    await db.query(`CREATE INDEX IF NOT EXISTS IX_mp_inv_sku   ON mp_invoices(sku)`).catch(() => {});
    // The account is always selected before a Myntra import. These composite
    // indexes keep account-specific payment checks from reading the other
    // account's rows as the invoice table grows.
    await db.query(`CREATE INDEX IF NOT EXISTS IX_mp_inv_market_account_date ON mp_invoices(marketplace, seller_account, invoice_date DESC)`).catch(() => {});
    await db.query(`CREATE INDEX IF NOT EXISTS IX_mp_inv_market_account_status ON mp_invoices(marketplace, seller_account, status)`).catch(() => {});
    // Settlement benchmark reads only Paid rows for two months at a time.
    // This partial index avoids scanning an account's historical open invoices
    // as imported payment data grows.
    await db.query(`
      CREATE INDEX IF NOT EXISTS IX_mp_inv_benchmark_paid
      ON mp_invoices (marketplace, payment_date DESC, seller_account, sku)
      WHERE payment_date IS NOT NULL
        AND amount_received > 0
        AND LOWER(TRIM(COALESCE(status, ''))) = 'paid'
        AND NULLIF(TRIM(sku), '') IS NOT NULL
    `).catch(() => {});
    // Do not hide an existing legacy account that still owns data. New Myntra
    // imports must use VB or EJ, so a clean database exposes only those two.
    await db.query(`
      UPDATE marketplace_accounts account
      SET is_active = FALSE
      WHERE account.marketplace = 'myntra'
        AND account.account_id = 'default'
        AND NOT EXISTS (
          SELECT 1
          FROM mp_invoices invoice
          WHERE invoice.marketplace = 'myntra'
            AND invoice.seller_account = 'default'
        )
    `).catch(() => {});

    // mp_ledger_entries: ledger-based reconciliation (Zepto, etc.)
    await db.query(`
      CREATE TABLE IF NOT EXISTS mp_ledger_entries (
        id               SERIAL PRIMARY KEY,
        marketplace      VARCHAR(50)  NOT NULL,
        seller_account   VARCHAR(100) DEFAULT 'default',
        entry_date       DATE         NOT NULL,
        reference_number VARCHAR(100),
        order_id         TEXT,
        description      TEXT,
        entry_type       VARCHAR(50)  DEFAULT 'Other',
        debit            NUMERIC(14,2) DEFAULT 0,
        credit           NUMERIC(14,2) DEFAULT 0,
        running_balance  NUMERIC(14,2),
        is_reconciled    BOOLEAN       DEFAULT FALSE,
        notes            TEXT,
        upload_batch     VARCHAR(100),
        source_fingerprint TEXT,
        created_at       TIMESTAMPTZ   DEFAULT NOW(),
        updated_at       TIMESTAMPTZ   DEFAULT NOW()
      )
    `).catch(() => {});
    await db.query(`CREATE INDEX IF NOT EXISTS IX_mp_led_mp    ON mp_ledger_entries(marketplace)`).catch(() => {});
    await db.query(`CREATE INDEX IF NOT EXISTS IX_mp_led_date  ON mp_ledger_entries(entry_date)`).catch(() => {});

    // returns_received: track received returns upload
    await db.query(`
      CREATE TABLE IF NOT EXISTS returns_received (
        id SERIAL PRIMARY KEY,
        order_item_id TEXT NOT NULL,
        received_date DATE NOT NULL,
        is_bad_return BOOLEAN DEFAULT FALSE,
        notes TEXT,
        marketplace TEXT DEFAULT 'flipkart',
        uploaded_at TIMESTAMPTZ DEFAULT NOW(),
        CONSTRAINT uq_returns_received_order UNIQUE (order_item_id)
      )
    `).catch(() => {});

    // Data cleanup: round floating-point noise in rc_commission.rate to exactly 0
    // (AI image parser occasionally saves -0.0007 instead of 0.000000)
    // Threshold 0.005 = 0.5% — no legitimate commission rate exists below 1%
    await db.query(
      `UPDATE rc_commission SET rate = 0.000000 WHERE ABS(rate) < 0.005 AND rate <> 0`
    ).catch(() => {});

    // ── Amazon multi-source linkage (June 2026) ────────────────────────────────
    // orders: extra columns sourced from "Order Reports" + "Order Summary" files
    const ORDER_COLS = [
      ['fnsku',                   'TEXT'],
      ['selling_zone',            'TEXT'],          // Local / Regional / National (origin zone from Order Summary)
      ['composite_key',           'TEXT'],          // AMZ-{order_id}-{seller_sku} — joins returns when real order_item_id missing
      ['merchant_order_id',       'TEXT'],
      ['item_tax',                'NUMERIC(14,2)'], // line-level tax (Order Reports)
      ['shipping_tax',            'NUMERIC(14,2)'],
      ['item_promotion_discount', 'NUMERIC(14,2)'],
      ['ship_promotion_discount', 'NUMERIC(14,2)'],
      ['gift_wrap_price',         'NUMERIC(14,2)'],
      ['gift_wrap_tax',           'NUMERIC(14,2)'],
      ['order_status',            'TEXT'],          // Order Reports: Pending / Shipped / Canceled
      ['item_status',             'TEXT'],
      ['is_business_order',       'BOOLEAN'],
      ['is_replacement_order',    'BOOLEAN'],
      ['is_exchange_order',       'BOOLEAN'],
      ['original_order_id',       'TEXT'],
      ['is_iba',                  'BOOLEAN'],
      ['purchase_order_number',   'TEXT'],
      ['price_designation',       'TEXT'],
      ['promotion_ids',           'TEXT'],
      ['ship_service_level',      'TEXT'],
      ['last_updated_date',       'TIMESTAMPTZ'],
      ['purchase_date_time',      'TIMESTAMPTZ'],   // full precision of purchase-date from Order Reports
      ['ship_country',            'TEXT'],
      ['ship_from_state',         'TEXT'],          // origin state from Order Summary
      ['ship_from_city',          'TEXT'],
      ['product_name',            'TEXT'],
      ['url',                     'TEXT'],
      ['order_channel',           'TEXT'],
      ['fulfilled_by',            'TEXT'],
      ['currency',                'TEXT'],
      ['product_amount',          'NUMERIC(14,2)'], // Sale Order export: Product Amount
      ['sale_shipping_amount',    'NUMERIC(14,2)'], // customer-paid shipping revenue
      ['sale_gift_amount',        'NUMERIC(14,2)'], // customer-paid gift-wrap revenue
    ];
    for (const [col, type] of ORDER_COLS) {
      await db.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS ${col} ${type}`).catch(() => {});
    }
    await db.query(`CREATE INDEX IF NOT EXISTS IX_orders_composite ON orders(composite_key)`).catch(() => {});
    await db.query(`CREATE INDEX IF NOT EXISTS IX_orders_order_id  ON orders(order_id)`).catch(() => {});
    await db.query(`CREATE INDEX IF NOT EXISTS IX_orders_sku       ON orders(sku)`).catch(() => {});

    // returns: extra columns sourced from FBA and Flex return reports
    const RETURN_COLS = [
      ['fnsku',                      'TEXT'],
      ['order_id',                   'TEXT'],
      ['composite_key',              'TEXT'],          // AMZ-{order_id}-{seller_sku} — joins to orders
      ['shipment_id',                'TEXT'],          // Flex
      ['carrier',                    'TEXT'],          // Flex: ATSPL / DELHIVERY / etc.
      ['forward_tracking_id',        'TEXT'],          // Flex
      ['days_in_transit',            'INT'],           // Flex
      ['days_since_return_complete', 'INT'],           // Flex
      ['returned_with_otp',          'BOOLEAN'],       // Flex
      ['customer_comment',           'TEXT'],          // FBA: customer-comments
      ['license_plate_number',       'TEXT'],          // FBA: physical return barcode (used as return_id)
      ['rma_id',                     'TEXT'],          // Flex: used as return_id
      ['disposition',                'TEXT'],          // FBA: SELLABLE/DEFECTIVE/etc.
      ['warehouse_id',               'TEXT'],          // FBA: fulfillment-center-id
      ['return_date_time',           'TIMESTAMPTZ'],   // FBA: full ISO 8601 timestamp
      ['units',                      'INT'],           // alias for quantity (Flex)
      ['asin',                       'TEXT'],          // for cross-reference (separate from fsn=ASIN per FK semantics)
    ];
    for (const [col, type] of RETURN_COLS) {
      await db.query(`ALTER TABLE returns ADD COLUMN IF NOT EXISTS ${col} ${type}`).catch(() => {});
    }
    await db.query(`CREATE INDEX IF NOT EXISTS IX_returns_composite ON returns(composite_key)`).catch(() => {});
    await db.query(`CREATE INDEX IF NOT EXISTS IX_returns_order_sku ON returns(order_id, sku)`).catch(() => {});

    // sku_master: cross-link Amazon identifiers (fnsku + asin) so FBA returns
    // (which carry seller SKU directly) and other sources can resolve via FNSKU/ASIN.
    await db.query(`ALTER TABLE sku_master ADD COLUMN IF NOT EXISTS fnsku TEXT`).catch(() => {});
    await db.query(`ALTER TABLE sku_master ADD COLUMN IF NOT EXISTS asin  TEXT`).catch(() => {});
    await db.query(`CREATE INDEX IF NOT EXISTS IX_sku_master_fnsku ON sku_master(fnsku)`).catch(() => {});
    await db.query(`CREATE INDEX IF NOT EXISTS IX_sku_master_asin  ON sku_master(asin)`).catch(() => {});

    // ── Amazon FC Master ───────────────────────────────────────────────────────
    await db.query(`
      CREATE TABLE IF NOT EXISTS amazon_fc_master (
        fc_code VARCHAR(50) PRIMARY KEY,
        city VARCHAR(100),
        state VARCHAR(100),
        fc_type VARCHAR(50) DEFAULT 'FBA'
      )
    `).catch(() => {});
    
    // Seed default Amazon FCs
    await db.query(`
      INSERT INTO amazon_fc_master (fc_code, city, state) VALUES
        ('DEX3', 'New Delhi', 'DELHI'),
        ('PNQ2', 'New Delhi', 'DELHI'),
        ('DEX8', 'New Delhi', 'DELHI'),
        ('AMD2', 'Ahmedabad', 'GUJARAT'),
        ('SAMB', 'Ahmedabad', 'GUJARAT'),
        ('SDEC', 'Gurugram', 'HARYANA'),
        ('DED5', 'Gurugram', 'HARYANA'),
        ('DED4', 'Gurugram', 'HARYANA'),
        ('DED3', 'Gurugram', 'HARYANA'),
        ('DEL8', 'Gurugram', 'HARYANA'),
        ('DEL5', 'Gurugram', 'HARYANA'),
        ('DEL4', 'Gurugram', 'HARYANA'),
        ('DEL3', 'Gurugram', 'HARYANA'),
        ('DEL2', 'Gurugram', 'HARYANA'),
        ('BLR8', 'Bangalore', 'KARNATAKA'),
        ('BLR7', 'Bangalore', 'KARNATAKA'),
        ('BLR5', 'Bangalore', 'KARNATAKA'),
        ('BLR4', 'Bangalore', 'KARNATAKA'),
        ('BOM7', 'Bhiwandi', 'MAHARASHTRA'),
        ('BOM5', 'Bhiwandi', 'MAHARASHTRA'),
        ('BOM4', 'Mumbai', 'MAHARASHTRA'),
        ('BOM3', 'Mumbai', 'MAHARASHTRA'),
        ('BOM1', 'Mumbai', 'MAHARASHTRA'),
        ('ISK3', 'Mumbai', 'MAHARASHTRA'),
        ('NAG1', 'Nagpur', 'MAHARASHTRA'),
        ('PNQ3', 'Pune', 'MAHARASHTRA'),
        ('HYD3', 'Hyderabad', 'TELANGANA'),
        ('HYD8', 'Hyderabad', 'TELANGANA'),
        ('FHYA', 'Hyderabad', 'TELANGANA'),
        ('SLKA', 'Lucknow', 'UTTAR PRADESH'),
        ('LKO1', 'Lucknow', 'UTTAR PRADESH'),
        ('CCU1', 'Howrah', 'WEST BENGAL'),
        ('SCCA', 'Kolkata', 'WEST BENGAL'),
        ('SCCG', 'Kolkata', 'WEST BENGAL'),
        ('SCCH', 'Kolkata', 'WEST BENGAL'),
        ('SCCC', 'Kolkata', 'WEST BENGAL'),
        ('CCX2', 'Kolkata', 'WEST BENGAL'),
        ('CCX1', 'Kolkata', 'WEST BENGAL'),
        ('QWHF', 'Surat', 'GUJARAT'),
        ('XZUC', 'Surat', 'GUJARAT'),
        ('MAA4', 'Chennai', 'TAMIL NADU'),
        ('CJB1', 'Coimbatore', 'TAMIL NADU'),
        ('LDX1', 'Patiala', 'PUNJAB'),
        ('NAX1', 'Nagpur', 'MAHARASHTRA'),
        ('SBLL', 'Hubballi', 'KARNATAKA'),
        ('ATX1', 'Ludhiana', 'PUNJAB')
      ON CONFLICT (fc_code) DO NOTHING
    `).catch(() => {});

    // ── Amazon Settlement — long format (envelope + line items) ────────────────
    // Replaces the old single-table amazon_settlement_items model. Old table is
    // kept around for back-compat reads but no new writes go to it.
    await db.query(`
      CREATE TABLE IF NOT EXISTS amazon_settlements (
        settlement_id           TEXT PRIMARY KEY,
        settlement_start_date   DATE,
        settlement_end_date     DATE,
        deposit_date            DATE,
        total_amount            NUMERIC(14,2),
        currency                TEXT DEFAULT 'INR',
        filename                TEXT,
        marketplace             TEXT DEFAULT 'amazon',
        uploaded_at             TIMESTAMPTZ DEFAULT NOW()
      )
    `).catch(() => {});

    await db.query(`
      CREATE TABLE IF NOT EXISTS amazon_settlement_lines (
        id                     SERIAL PRIMARY KEY,
        settlement_id          TEXT,
        posted_date            DATE,
        posted_at              TIMESTAMPTZ,
        transaction_type       TEXT,        -- Order | Refund | Fulfillment Fee Refund | other-transaction
        amount_type            TEXT,        -- ItemPrice | ItemFees | ItemTCS | ItemTDS | Promotion | Item Fee Adjustment | FBA Inventory Reimbursement
        amount_description     TEXT,        -- Principal | Product Tax | FBA Weight Handling Fee | TCS-IGST | TDS (Section 194-O) | …
        amount                 NUMERIC(14,2), -- signed: negative = deduction
        order_id               TEXT,
        merchant_order_id      TEXT,
        shipment_id            TEXT,
        adjustment_id          TEXT,
        order_item_code        TEXT,        -- Amazon's native 14-digit ID, exact match to orders.order_item_id
        merchant_order_item_id TEXT,
        sku                    TEXT,        -- seller SKU (matches orders.sku)
        composite_key          TEXT,        -- legacy only; current imports use natural Amazon keys
        quantity               INT,
        fulfillment_id         TEXT,        -- AFN / MFN
        promotion_id           TEXT,
        marketplace_name       TEXT,        -- Amazon.in
        currency               TEXT DEFAULT 'INR',
        marketplace            TEXT DEFAULT 'amazon',
        brand_name             TEXT,
        uploaded_at            TIMESTAMPTZ DEFAULT NOW()
      )
    `).catch(() => {});
    await db.query(`ALTER TABLE amazon_settlement_lines ADD COLUMN IF NOT EXISTS brand_name TEXT`).catch(() => {});
    await db.query(`UPDATE amazon_settlement_lines SET brand_name = $1 WHERE brand_name IS DISTINCT FROM $1`, [AMAZON_BRAND]).catch(e => console.warn('[db] Amazon settlement brand backfill:', e.message));
    await db.query(`ALTER TABLE fk_spf_claims ADD COLUMN IF NOT EXISTS order_item_id TEXT`).catch(() => {});
    await db.query(`ALTER TABLE fk_spf_claims ADD COLUMN IF NOT EXISTS status TEXT`).catch(() => {});
    await db.query(`CREATE INDEX IF NOT EXISTS IX_amzn_lines_order_item ON amazon_settlement_lines(order_item_code)`).catch(() => {});
    await db.query(`CREATE INDEX IF NOT EXISTS IX_amzn_lines_composite  ON amazon_settlement_lines(composite_key)`).catch(() => {});
    await db.query(`CREATE INDEX IF NOT EXISTS IX_amzn_lines_posted     ON amazon_settlement_lines(posted_date)`).catch(() => {});
    await db.query(`CREATE INDEX IF NOT EXISTS IX_amzn_lines_tax_desc   ON amazon_settlement_lines(amount_type, amount_description)`).catch(() => {});
    await db.query(`CREATE INDEX IF NOT EXISTS IX_amzn_lines_order_sku  ON amazon_settlement_lines(order_id, sku)`).catch(() => {});
    await db.query(`CREATE INDEX IF NOT EXISTS IX_amzn_lines_settle_date ON amazon_settlement_lines(settlement_id, posted_date DESC)`).catch(() => {});
    await ensureAmazonSettlementRollups(pool, db).catch(e => console.warn('[db] Amazon settlement rollups:', e.message));
    await ensureAmazonSettlementReportingRollups(pool, db).catch(e => console.warn('[db] Amazon reporting rollups:', e.message));

    // ── Amazon: support Order Summary as primary sale source (no real order-item-id) ──
    // The Order Summary file has no order-item-id column. To make it usable as
    // the primary sale source, we (a) drop NOT NULL on orders.order_item_id and
    // (b) add a partial UNIQUE on (order_id, sku) WHERE marketplace='amazon'
    // as the natural key for upserts. Order Reports uploads can later UPDATE
    // the order_item_id column on matching rows.
    await db.query(`ALTER TABLE orders ALTER COLUMN order_item_id DROP NOT NULL`).catch(e => {
      console.warn('[db] orders.order_item_id DROP NOT NULL:', e.message);
    });
    await db.query(`DROP INDEX IF EXISTS uq_orders_amazon_natural`).catch(e => console.warn('[db] drop uq_orders_amazon_natural:', e.message));
    await db.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_amazon_item
        ON orders (order_item_id)
        WHERE marketplace = 'amazon' AND order_item_id IS NOT NULL AND order_item_id NOT LIKE 'AMZ:%'
    `).catch(e => console.warn('[db] uq_orders_amazon_item:', e.message));
    await db.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_amazon_pending
        ON orders (order_id, sku)
        WHERE marketplace = 'amazon' AND (order_item_id IS NULL OR order_item_id LIKE 'AMZ:%')
    `).catch(e => console.warn('[db] uq_orders_amazon_pending:', e.message));

    // Amazon Sale Orders do not include Amazon's native order-item code. A
    // deterministic internal key lets settlement and return reports join on
    // (order_id, sku) without changing either marketplace source value. This
    // only fills missing values; a later Order Report can still replace it.
    await db.query(`
      UPDATE orders
      SET order_item_id = 'AMZ:' || order_id || ':' || sku
      WHERE marketplace = 'amazon'
        AND order_item_id IS NULL
        AND order_id IS NOT NULL
        AND sku IS NOT NULL
    `).catch(e => console.warn('[db] amazon reporting key backfill:', e.message));

    // ── Seed Admin User (only when ADMIN_SEED_EMAIL + ADMIN_SEED_PASSWORD set) ──
    // Never hardcode production passwords. Existing users are not overwritten.
    const adminEmail = process.env.ADMIN_SEED_EMAIL;
    const adminPass  = process.env.ADMIN_SEED_PASSWORD;
    if (adminEmail && adminPass) {
      const hashedPass = await bcrypt.hash(adminPass, 10);
      const { rowCount } = await db.query(
        `INSERT INTO users (username, email, password_hash, role)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (email) DO NOTHING`,
        [process.env.ADMIN_SEED_NAME || 'Administrator', adminEmail, hashedPass, 'admin']
      );
      if (rowCount > 0) {
        console.log(`[db] Seeded Administrator <${adminEmail}>`);
      }
    }

    // Schema version tracking
    await db.query(`
      CREATE TABLE IF NOT EXISTS schema_version (
        id SERIAL PRIMARY KEY,
        version TEXT NOT NULL UNIQUE,
        applied_at TIMESTAMPTZ DEFAULT NOW()
      )
    `).catch(() => {});

    for (const ddl of INDEXES) { await db.query(ddl); }

    // ── order_returns view (deduplicates returns per order item) ─────────────
    await ensureOrderReturnsView(db);

    await applyVersionedSchema(pool, db);

    db.throwIfInterrupted();
    await db.query(
      `INSERT INTO schema_version (version) VALUES ('2026.07.longterm-1') ON CONFLICT (version) DO NOTHING`
    ).catch(() => {});
    await db.query(
      `INSERT INTO schema_version (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
      [CURRENT_SCHEMA_VERSION],
    );

  } catch (e) {
    console.warn('[db] Schema init warning:', e.message);
    // The server must keep its API gated and retry if a required migration
    // fails. Reporting a partially initialized schema as ready caused the
    // browser to appear disconnected even though PostgreSQL was reachable.
    throw e;
  } finally {
    if (client) await releaseSchemaInitClient(client);
  }
}

/**
 * Normalized Multi-Marketplace Rate Card schema (Fee Catalog, Rate Cards, Rules, Imports).
 * Implements the normalized engine while preserving existing rc_* tables.
 */
async function ensureNormalizedRateCardSchema(pool) {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM schema_version WHERE version = $1 LIMIT 1`,
    [NORMALIZED_RATE_CARD_SCHEMA_VERSION],
  );
  if (rowCount) return;

  await pool.query(`
    CREATE TABLE IF NOT EXISTS fee_catalog (
      fee_code        TEXT PRIMARY KEY,
      marketplace     TEXT NOT NULL DEFAULT 'all',
      display_name    TEXT NOT NULL,
      fee_group       TEXT NOT NULL, -- revenue, marketplace_fee, logistics, tax, adjustment
      order_level     BOOLEAN NOT NULL DEFAULT true,
      active          BOOLEAN NOT NULL DEFAULT true,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS rate_card_imports (
      id                BIGSERIAL PRIMARY KEY,
      marketplace       TEXT NOT NULL,
      seller_account    TEXT NOT NULL DEFAULT 'default',
      original_filename TEXT NOT NULL,
      file_sha256       TEXT NOT NULL,
      source_type       TEXT NOT NULL, -- xlsx, csv, api, manual
      source_period     TEXT,
      raw_headers       JSONB NOT NULL DEFAULT '[]'::jsonb,
      parse_summary     JSONB NOT NULL DEFAULT '{}'::jsonb,
      status            TEXT NOT NULL DEFAULT 'staged',
      uploaded_by       INTEGER,
      uploaded_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (marketplace, seller_account, file_sha256)
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS marketplace_rate_cards (
      id                BIGSERIAL PRIMARY KEY,
      marketplace       TEXT NOT NULL,
      seller_account    TEXT NOT NULL DEFAULT 'default',
      name              TEXT NOT NULL,
      version_name      TEXT NOT NULL,
      effective_from    DATE NOT NULL,
      effective_to      DATE,
      status            TEXT NOT NULL DEFAULT 'draft', -- draft, published, archived
      source_import_id  BIGINT REFERENCES rate_card_imports(id),
      approved_by       INTEGER,
      approved_at       TIMESTAMPTZ,
      created_by        INTEGER,
      created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
      CHECK (effective_to IS NULL OR effective_to >= effective_from),
      UNIQUE (marketplace, seller_account, version_name)
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS marketplace_rate_card_rules (
      id                BIGSERIAL PRIMARY KEY,
      rate_card_id      BIGINT NOT NULL REFERENCES marketplace_rate_cards(id) ON DELETE CASCADE,
      fee_code          TEXT NOT NULL REFERENCES fee_catalog(fee_code),
      category          TEXT,              -- normalized marketplace category; null = all
      brand_name        TEXT,              -- null = all
      fulfilment_type   TEXT,              -- FBA, FLEX, FBF, etc.; null = all
      payment_type      TEXT,              -- prepaid, COD, etc.; null = all
      zone              TEXT,              -- local, zonal, national; null = all
      order_value_min   NUMERIC(14,2) NOT NULL DEFAULT 0,
      order_value_max   NUMERIC(14,2) NOT NULL DEFAULT 999999,
      weight_min_kg     NUMERIC(10,3) NOT NULL DEFAULT 0,
      weight_max_kg     NUMERIC(10,3) NOT NULL DEFAULT 999999,
      quantity_min      NUMERIC(12,3) NOT NULL DEFAULT 0,
      quantity_max      NUMERIC(12,3) NOT NULL DEFAULT 999999,
      calculation_type  TEXT NOT NULL,     -- flat, percentage, per_unit, formula
      rate              NUMERIC(16,6) NOT NULL DEFAULT 0,
      minimum_fee       NUMERIC(14,2),
      maximum_fee       NUMERIC(14,2),
      gst_rate          NUMERIC(8,6),
      tax_inclusive     BOOLEAN NOT NULL DEFAULT false,
      priority          INT NOT NULL DEFAULT 100,
      conditions        JSONB NOT NULL DEFAULT '{}'::jsonb,
      source_reference  JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
      CHECK (order_value_max >= order_value_min),
      CHECK (weight_max_kg >= weight_min_kg),
      CHECK (quantity_max >= quantity_min)
    )
  `);

  await pool.query(`CREATE INDEX IF NOT EXISTS ix_rate_cards_active_lookup ON marketplace_rate_cards (marketplace, seller_account, status, effective_from DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS ix_rate_rules_lookup ON marketplace_rate_card_rules (rate_card_id, fee_code, category, fulfilment_type, priority)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS ix_fee_catalog_lookup ON fee_catalog (marketplace, fee_group, active)`);

  // Seed fee_catalog with known marketplace fee definitions
  const CATALOG_SEEDS = [
    // Flipkart
    ['commission',              'flipkart', 'Commission',                   'marketplace_fee', true],
    ['fixed_fee',               'flipkart', 'Fixed Closing Fee',            'marketplace_fee', true],
    ['collection_fee',          'flipkart', 'Collection Fee',               'marketplace_fee', true],
    ['pick_pack_fee',           'flipkart', 'Pick & Pack Fee',              'marketplace_fee', true],
    ['reverse_shipping',        'flipkart', 'Reverse Shipping Fee',         'logistics',       true],
    ['franchise_fee',           'flipkart', 'Franchise Fee',                'marketplace_fee', true],
    ['shopsy_marketing_fee',    'flipkart', 'Shopsy Marketing Fee',         'marketplace_fee', true],
    ['cancellation_fee',        'flipkart', 'Cancellation Fee',             'marketplace_fee', true],
    // Amazon
    ['referral_fee',            'amazon',   'Referral / Commission Fee',    'marketplace_fee', true],
    ['closing_fee',             'amazon',   'Fixed Closing Fee',            'marketplace_fee', true],
    ['fba_pick_pack_fee',       'amazon',   'FBA Pick & Pack Fee',          'logistics',       true],
    ['fba_weight_handling_fee', 'amazon',   'FBA Weight Handling Fee',      'logistics',       true],
    ['technology_fee',          'amazon',   'Technology Fee',               'marketplace_fee', true],
    ['refund_commission',       'amazon',   'Refund Commission',            'adjustment',      true],
    // Myntra
    ['myntra_commission',       'myntra',   'Myntra SOR Commission',        'marketplace_fee', true],
    ['myntra_logistics',        'myntra',   'Myntra Logistics Deduction',   'logistics',       true],
    ['myntra_pg_fee',           'myntra',   'Payment Gateway Fee',          'marketplace_fee', true],
    // Meesho
    ['meesho_commission',       'meesho',   'Meesho Marketplace Commission','marketplace_fee', true],
    ['meesho_shipping',         'meesho',   'Meesho Shipping Fee',          'logistics',       true],
  ];

  for (const [code, mp, name, group, orderLvl] of CATALOG_SEEDS) {
    await pool.query(
      `INSERT INTO fee_catalog (fee_code, marketplace, display_name, fee_group, order_level, active)
       VALUES ($1, $2, $3, $4, $5, true)
       ON CONFLICT (fee_code) DO UPDATE
       SET display_name = EXCLUDED.display_name, fee_group = EXCLUDED.fee_group, active = true`,
      [code, mp, name, group, orderLvl],
    ).catch(e => console.warn('[db] fee_catalog seed warning:', e.message));
  }

  await pool.query(
    `INSERT INTO schema_version (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
    [NORMALIZED_RATE_CARD_SCHEMA_VERSION],
  );
  console.log(`[db] Schema ${NORMALIZED_RATE_CARD_SCHEMA_VERSION} applied.`);
}

/**
 * Every column loadFromDb selects from the rc_* tables, ensured on
 * already-current databases too. The same ALTERs in the full startup pass
 * never run there, so a table created before a column existed (collection
 * fulfilment_type, fixed-fee fulfilment_type, franchise marketplace /
 * seller_account, ...) failed every card load and the order drawer died
 * with "The <marketplace> rate card could not be loaded".
 */
export async function ensureRateCardLoaderColumns(pool) {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM schema_version WHERE version = $1 LIMIT 1`,
    [RATE_CARD_LOADER_COLUMNS_SCHEMA_VERSION],
  );
  if (rowCount) return;

  const TABLES = ['rc_commission', 'rc_fixed_fee', 'rc_collection_fee', 'rc_pick_pack', 'rc_reverse_shipping', 'rc_franchise_fee'];
  // A table may legitimately be absent on an already-current database
  // (loadFromDb reads a missing rc_franchise_fee as empty); ALTERs against
  // it would abort startup with 42P01, so only existing tables are altered.
  const { rows: present } = await pool.query(
    // Scoped to the active schema: a table that exists only in another
    // schema is not ALTER-able unqualified and must count as absent.
    `SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ANY($1)`,
    [TABLES],
  );
  const existing = new Set(present.map(r => r.table_name));
  const alter = (table, sql) => (existing.has(table) ? pool.query(sql) : Promise.resolve());
  for (const t of TABLES) {
    await alter(t, `ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS marketplace TEXT NOT NULL DEFAULT 'flipkart'`);
    await alter(t, `ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS seller_account TEXT NOT NULL DEFAULT 'default'`);
  }
  await alter('rc_commission', `ALTER TABLE rc_commission ADD COLUMN IF NOT EXISTS brand_name TEXT DEFAULT NULL`);
  await alter('rc_fixed_fee', `ALTER TABLE rc_fixed_fee ADD COLUMN IF NOT EXISTS fulfilment_type TEXT DEFAULT 'ALL'`);
  await alter('rc_collection_fee', `ALTER TABLE rc_collection_fee ADD COLUMN IF NOT EXISTS fulfilment_type TEXT DEFAULT 'All'`);
  await alter('rc_collection_fee', `ALTER TABLE rc_collection_fee ADD COLUMN IF NOT EXISTS prepaid_type TEXT DEFAULT 'pct'`);
  await alter('rc_collection_fee', `ALTER TABLE rc_collection_fee ADD COLUMN IF NOT EXISTS postpaid_type TEXT DEFAULT 'pct'`);
  await alter('rc_pick_pack', `ALTER TABLE rc_pick_pack ADD COLUMN IF NOT EXISTS fulfilment_type TEXT NOT NULL DEFAULT 'ALL'`);
  await alter('rc_reverse_shipping', `ALTER TABLE rc_reverse_shipping ADD COLUMN IF NOT EXISTS price_min NUMERIC(12,2) NOT NULL DEFAULT 0`);
  await alter('rc_reverse_shipping', `ALTER TABLE rc_reverse_shipping ADD COLUMN IF NOT EXISTS price_max NUMERIC(12,2) NOT NULL DEFAULT 999999`);
  await alter('rc_franchise_fee', `ALTER TABLE rc_franchise_fee ADD COLUMN IF NOT EXISTS brand_name TEXT DEFAULT NULL`);

  await pool.query(
    `INSERT INTO schema_version (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
    [RATE_CARD_LOADER_COLUMNS_SCHEMA_VERSION],
  );
}

/**
 * Gives invoice imports a stable natural identity. Legacy duplicate records
 * remain intact for audit, but one canonical legacy row is fingerprinted so a
 * future re-upload updates it instead of appending a second financial line.
 */
async function ensureMpInvoiceIdempotencySchema(pool) {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM schema_version WHERE version = $1 LIMIT 1`,
    [MP_INVOICE_IDEMPOTENCY_SCHEMA_VERSION],
  );
  if (rowCount) return;

  await pool.query(`ALTER TABLE mp_invoices ADD COLUMN IF NOT EXISTS source_fingerprint TEXT`);
  // `\x1f` matches the application fingerprint separator. Use the first
  // historical occurrence only: any legacy duplicate stays unchanged and
  // visible, while new uploads become safely idempotent from this point.
  await pool.query(`
    WITH hashed AS (
      SELECT
        id,
        md5(concat_ws(E'\\x1f',
          COALESCE(marketplace, ''),
          COALESCE(seller_account, 'default'),
          COALESCE(invoice_number, ''),
          COALESCE(invoice_date::text, ''),
          COALESCE(sku, ''),
          COALESCE(payment_reference, '')
        )) AS fingerprint
      FROM mp_invoices
      WHERE source_fingerprint IS NULL
    ), ranked AS (
      SELECT id, fingerprint,
             ROW_NUMBER() OVER (PARTITION BY fingerprint ORDER BY id) AS occurrence
      FROM hashed
    )
    UPDATE mp_invoices invoice
    SET source_fingerprint = ranked.fingerprint
    FROM ranked
    WHERE invoice.id = ranked.id
      AND ranked.occurrence = 1
  `);
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_mp_invoices_source_fingerprint
    ON mp_invoices (source_fingerprint)
    WHERE source_fingerprint IS NOT NULL
  `);
  await pool.query(
    `INSERT INTO schema_version (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
    [MP_INVOICE_IDEMPOTENCY_SCHEMA_VERSION],
  );
  console.log(`[db] Schema ${MP_INVOICE_IDEMPOTENCY_SCHEMA_VERSION} applied.`);
}

/**
 * Ledger statements are commonly re-exported and uploaded more than once.
 * Store a stable source identity and retain the original first occurrence so
 * re-importing a statement updates its source values without resetting an
 * operator's reconciliation decision.
 */
/**
 * A Myntra order is settled more than once: a Forward payout, a Reverse
 * refund line for the same order, and sometimes a second payout under a new
 * NEFT reference. Payment rows now keep the Order Release / Order Line /
 * Return identities from the payment export so every settlement of one order
 * stays distinct and can be linked back to the imported Order rows
 * (orders.order_id = Order Release ID, orders.order_item_id = Order Line ID).
 */
async function ensureMyntraPaymentLinkageSchema(pool) {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM schema_version WHERE version = $1 LIMIT 1`,
    [MYNTRA_PAYMENT_LINKAGE_SCHEMA_VERSION],
  );
  if (rowCount) return;

  await pool.query(`ALTER TABLE mp_invoices ADD COLUMN IF NOT EXISTS order_release_id TEXT`).catch(() => {});
  await pool.query(`ALTER TABLE mp_invoices ADD COLUMN IF NOT EXISTS order_line_id TEXT`).catch(() => {});
  await pool.query(`ALTER TABLE mp_invoices ADD COLUMN IF NOT EXISTS return_id TEXT`).catch(() => {});
  await pool.query(`CREATE INDEX IF NOT EXISTS IX_mp_inv_release
    ON mp_invoices (marketplace, seller_account, order_release_id)`).catch(() => {});
  await pool.query(`CREATE INDEX IF NOT EXISTS IX_mp_inv_release_line
    ON mp_invoices (order_release_id, order_line_id)`).catch(() => {});

  // Myntra (EJ and VB) return exports carry gatepass columns. Keep them in the
  // account-scoped audit table; they are not part of the normalized model.
  await pool.query(`ALTER TABLE myntra_return_details ADD COLUMN IF NOT EXISTS gatepass_id TEXT`).catch(() => {});
  await pool.query(`ALTER TABLE myntra_return_details ADD COLUMN IF NOT EXISTS gatepass_status TEXT`).catch(() => {});
  await pool.query(`ALTER TABLE myntra_return_details ADD COLUMN IF NOT EXISTS gatepass_type TEXT`).catch(() => {});
  await pool.query(`ALTER TABLE myntra_return_details ADD COLUMN IF NOT EXISTS gatepass_lastmodified DATE`).catch(() => {});

  await pool.query(
    `INSERT INTO schema_version (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
    [MYNTRA_PAYMENT_LINKAGE_SCHEMA_VERSION],
  );
  console.log(`[db] Schema ${MYNTRA_PAYMENT_LINKAGE_SCHEMA_VERSION} applied.`);
}

/**
 * SOR Level Payment Reconciliation — invoice grain across portals.
 * Tables sor_invoice, sor_invoice_line, sor_upload_log are created by the
 * TABLES array on a fresh install. This function then adds the FK
 * constraints on sor_invoice_line (referential integrity on settlement /
 * order), and the upload_log mirror trigger (so Audit History surfaces SOR
 * uploads alongside marketplace uploads), then records the schema version.
 *
 * Per-portal reconciliation rules live in docs/SOR_LEVEL_PAYMENT_RECO.md.
 */
async function ensureSorInvoiceSchema(pool) {
  return runVersionedMigration(pool, SOR_INVOICE_SCHEMA_VERSION, async client => {
    // FK constraints on sor_invoice_line. CREATE TABLE on a fresh install
    // already declares them inline; only a table that pre-dates the inline
    // declaration (no FK to the parent at all) gets one added here. SET NULL
    // preserves audit rows when the parent settlement or order is later cleared.
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = 'sor_invoice_line'::regclass AND contype = 'f'
            AND confrelid = 'settlements'::regclass
        ) THEN
          ALTER TABLE sor_invoice_line
            ADD CONSTRAINT fk_sor_invoice_line_settlement
            FOREIGN KEY (settlement_id) REFERENCES settlements(id) ON DELETE SET NULL;
        END IF;
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = 'sor_invoice_line'::regclass AND contype = 'f'
            AND confrelid = 'orders'::regclass
        ) THEN
          ALTER TABLE sor_invoice_line
            ADD CONSTRAINT fk_sor_invoice_line_order
            FOREIGN KEY (order_row_id) REFERENCES orders(id) ON DELETE SET NULL;
        END IF;
      END $$;
    `);

    // Mirror SOR upload events into upload_log so the existing Audit History
    // query surfaces them without a code change. data_type = 'sor_invoice'
    // makes them filterable; marketplace = portal keeps the column truthful.
    await client.query(`
      CREATE OR REPLACE FUNCTION sor_upload_log_mirror() RETURNS TRIGGER AS $$
      BEGIN
        INSERT INTO upload_log (
          data_type, filename, marketplace, rows_inserted, rows_updated,
          rows_skipped, status, error_msg, remark, uploaded_at
        ) VALUES (
          'sor_invoice', NEW.filename, NEW.portal, NEW.rows_inserted,
          NEW.rows_updated, NEW.rows_skipped, NEW.status, NEW.error_msg,
          COALESCE(NEW.remark, '') || ' | portal_account=' || NEW.portal_account,
          NEW.uploaded_at
        );
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);

    await client.query(`
      DROP TRIGGER IF EXISTS trg_sor_upload_log_mirror ON sor_upload_log;
      CREATE TRIGGER trg_sor_upload_log_mirror
        AFTER INSERT ON sor_upload_log
        FOR EACH ROW EXECUTE FUNCTION sor_upload_log_mirror();
    `);
  });
}


/**
 * All SOR schema steps, in dependency order. Called from both the full and
 * the already-current initDb paths. Each step is self-versioned; a failing
 * step logs and leaves its version unrecorded (retried next boot) without
 * gating the rest of the API on an optional workspace.
 */
export async function ensureSorSchema(pool) {
  const invoiceReady = await ensureSorInvoiceSchema(pool);
  const ledgerReady = await ensureSorLedgerSchema(pool);
  const dedupeReady = await ensureSorForeignKeyDedupe(pool);
  let ready = invoiceReady && ledgerReady && dedupeReady;
  if (ledgerReady) {
    const streamsReady = await ensureSorStreamsSchema(pool);
    const viewReady = await ensureSorOutstandingView(pool);
    ready = ready && streamsReady && viewReady;
  }
  sorSchemaPending = !ready;
  return ready;
  // The AJIO backfill is data, not schema: server.js runs finishSorSchema()
  // after the API is ready so it never delays startup.
}

let sorSchemaPending = false;
const SOR_SCHEMA_RETRY_MS = 60_000;
const SOR_SCHEMA_MAX_RETRIES = 30;

/**
 * After the API is ready: retry any SOR schema step that failed at startup
 * (e.g. a lock timeout on the shared server) every minute instead of waiting
 * for the next restart, then run the one-time AJIO backfill.
 */
export async function finishSorSchema(pool, { retryMs = SOR_SCHEMA_RETRY_MS, maxRetries = SOR_SCHEMA_MAX_RETRIES } = {}) {
  for (let attempt = 1; sorSchemaPending && attempt <= maxRetries; attempt++) {
    await new Promise(resolve => setTimeout(resolve, retryMs));
    try {
      await ensureSorSchema(pool);
    } catch (error) {
      console.error('[db] SOR schema retry failed:', error.message);
    }
  }
  if (sorSchemaPending) {
    console.error('[db] SOR schema steps are still pending; SOR uploads and the AJIO mirror stay unavailable until they apply.');
    return false;
  }
  await ensureSorAjioBackfill(pool);
  return true;
}

/**
 * Marketplace Analysis report library (services/marketplaceAnalysisStore.js).
 * Self-versioned and optional: a failure is logged and retried on the next
 * boot without gating the rest of the API, and it never bumps
 * CURRENT_SCHEMA_VERSION.
 */
export async function ensureMarketplaceAnalysisSchema(pool) {
  const ready = await runVersionedMigration(pool, MP_ANALYSIS_SCHEMA_VERSION, applyMarketplaceAnalysisSchema);
  // Until the tables exist the routes answer a clear 503, not raw SQL errors.
  setFeatureReadiness(MP_ANALYSIS_FEATURE, ready,
    'Marketplace Analysis is being set up (a database migration is pending and retries automatically). Please try again in a minute.');
  return ready;
}

/**
 * After the API is ready: retry a Marketplace Analysis migration that failed
 * at startup (e.g. a lock timeout on the shared server) every minute for the
 * first `fastRetries` attempts, then every `slowRetryMs`, until it applies, so
 * the page recovers without waiting for a restart however long the outage.
 */
export async function finishMarketplaceAnalysisSchema(pool, {
  retryMs = 60_000, fastRetries = 30, slowRetryMs = 10 * 60_000, maxRetries = Infinity,
} = {}) {
  for (let attempt = 1; featureUnavailable(MP_ANALYSIS_FEATURE) && attempt <= maxRetries; attempt++) {
    const delay = attempt <= fastRetries ? retryMs : slowRetryMs;
    // unref: a pending retry never keeps a shutting-down process alive.
    await new Promise(resolve => setTimeout(resolve, delay).unref?.());
    try {
      await ensureMarketplaceAnalysisSchema(pool);
    } catch (error) {
      console.error('[db] Marketplace Analysis schema retry failed:', error.message);
    }
  }
  return !featureUnavailable(MP_ANALYSIS_FEATURE);
}

/**
 * Row-search trigram index for the Marketplace Analysis library, in the
 * background index build right after pg_trgm is created. The table
 * migration (2026.12.mp-analysis-1) only adds the index when pg_trgm already
 * exists and records its version either way, so on a fresh or restored
 * database — where the background build creates pg_trgm moments later — the
 * index was never built. This step has its own version, recorded only once a
 * valid index exists, so it keeps retrying on each start until it does. (A
 * table migration that only succeeds on a later retry runs after pg_trgm
 * exists and creates the index itself; this step records it next start.)
 */
export async function ensureMarketplaceAnalysisSearchIndex(pool) {
  try {
    // Checked on every start (two catalog reads when the index is valid), not
    // only until the version is recorded: an index dropped or invalidated
    // later would otherwise leave every row search scanning all stored rows.
    const { rowCount } = await pool.query(
      `SELECT 1 FROM schema_version WHERE version = $1 LIMIT 1`,
      [MP_ANALYSIS_TRGM_VERSION],
    );
    if (!(await buildMarketplaceAnalysisSearchIndex(pool))) {
      console.warn('[db] Non-critical: Marketplace Analysis row-search index is pending (pg_trgm or its tables are missing); retried on the next start.');
      return false;
    }
    if (rowCount) return true;
    await pool.query(
      `INSERT INTO schema_version (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
      [MP_ANALYSIS_TRGM_VERSION],
    );
    console.log(`[db] Schema ${MP_ANALYSIS_TRGM_VERSION} applied.`);
    return true;
  } catch (error) {
    console.warn('[db] Non-critical: Marketplace Analysis row-search index build failed:', error.message);
    return false;
  }
}

/**
 * Myntra level-based logistics fees (reverse / forward / pick & pack and
 * the other printed families) from the portal "Logistics & Other Charges
 * Rate Card". Additive and self-versioned like Marketplace Analysis: it
 * never bumps CURRENT_SCHEMA_VERSION, and a failure is logged and retried
 * on the next start. Levels are seller levels, never weight slabs, so
 * these rows deliberately do not live in the weight-based rc_reverse_shipping.
 */
export async function ensureMyntraLogisticsSchema(pool) {
  return runVersionedMigration(pool, MYNTRA_LOGISTICS_FEES_SCHEMA_VERSION, async client => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS rc_myntra_logistics_fee (
        id              BIGSERIAL PRIMARY KEY,
        marketplace     TEXT NOT NULL DEFAULT 'myntra',
        seller_account  TEXT NOT NULL,
        fee_family      TEXT NOT NULL,
        level_label     TEXT NOT NULL,
        level_min       INT,
        level_max       INT,
        is_fallback     BOOLEAN NOT NULL DEFAULT false,
        zone            TEXT,
        amount          NUMERIC(12,2),
        start_date      DATE,
        end_date        DATE,
        source_title    TEXT,
        source_page     INT,
        source_checksum TEXT,
        conditions      TEXT,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT rc_myntra_logistics_family_ok CHECK (fee_family IN ('reverse','forward','pick_pack','air','recall','iwit','sjit_incentive')),
        CONSTRAINT rc_myntra_logistics_fallback_ok CHECK (
          (is_fallback AND level_label = 'Any Other Level' AND level_min IS NULL AND level_max IS NULL)
          OR (NOT is_fallback AND level_min IS NOT NULL AND level_max IS NOT NULL)),
        CONSTRAINT rc_myntra_logistics_zone_ok CHECK (
          (fee_family IN ('pick_pack','air','recall','iwit') AND zone IS NULL)
          OR (fee_family IN ('reverse','forward','sjit_incentive') AND zone IS NOT NULL AND zone IN ('L','Z','N'))),
        CONSTRAINT rc_myntra_logistics_amount_ok CHECK (amount IS NULL OR amount >= 0),
        CONSTRAINT rc_myntra_logistics_level_ok CHECK (level_min IS NULL OR level_max IS NULL OR level_max >= level_min),
        CONSTRAINT rc_myntra_logistics_dates_ok CHECK (start_date IS NULL OR end_date IS NULL OR end_date >= start_date)
      )`);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS rc_myntra_logistics_uniq_active
      ON rc_myntra_logistics_fee (marketplace, seller_account, fee_family, level_label, (COALESCE(zone, '')))
      WHERE end_date IS NULL`);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS rc_myntra_logistics_uniq_period
      ON rc_myntra_logistics_fee (marketplace, seller_account, fee_family, level_label, (COALESCE(zone, '')), (COALESCE(start_date, DATE '1970-01-01')))`);
    await client.query(`
      CREATE INDEX IF NOT EXISTS rc_myntra_logistics_match
      ON rc_myntra_logistics_fee (marketplace, seller_account, fee_family, start_date DESC NULLS LAST, end_date DESC NULLS LAST)`);
    await client.query(`
      CREATE OR REPLACE FUNCTION rc_myntra_logistics_no_overlap() RETURNS trigger AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock(hashtext(NEW.marketplace || '|' || NEW.seller_account || '|' || NEW.fee_family));
        IF EXISTS (
          SELECT 1 FROM rc_myntra_logistics_fee f
          WHERE f.marketplace = NEW.marketplace AND f.seller_account = NEW.seller_account
            AND f.fee_family = NEW.fee_family
            AND COALESCE(f.zone, '') = COALESCE(NEW.zone, '')
            AND f.id <> NEW.id
            AND ((f.is_fallback AND NEW.is_fallback AND f.level_label = NEW.level_label)
              OR (NOT f.is_fallback AND NOT NEW.is_fallback
                AND f.level_min <= NEW.level_max AND NEW.level_min <= f.level_max))
            AND COALESCE(NEW.start_date, DATE '-infinity') <= COALESCE(f.end_date, DATE 'infinity')
            AND COALESCE(f.start_date, DATE '-infinity') <= COALESCE(NEW.end_date, DATE 'infinity')
        ) THEN
          RAISE EXCEPTION 'Overlapping Myntra logistics period for %/%/%/%',
            NEW.seller_account, NEW.fee_family, NEW.level_label, COALESCE(NEW.zone, '-')
            USING ERRCODE = '23505';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql`);
    await client.query(`
      DROP TRIGGER IF EXISTS rc_myntra_logistics_no_overlap_trg ON rc_myntra_logistics_fee`);
    await client.query(`
      CREATE TRIGGER rc_myntra_logistics_no_overlap_trg
      BEFORE INSERT OR UPDATE ON rc_myntra_logistics_fee
      FOR EACH ROW EXECUTE FUNCTION rc_myntra_logistics_no_overlap()`);
  });
}

/**
 * Zone-rule correction (2026.12.myntra-logistics-zone-1): the fees-1 check
 * allowed a NULL zone only for pick_pack, but the real portal card also
 * prints air, recall and IWIT without zones — the normalizer and pricing
 * engine already treat those families as unzoned, so the first real seed
 * violated the constraint. Zoned families (reverse, forward, SJIT
 * incentive) still require L/Z/N.
 */
export async function ensureMyntraLogisticsZoneSchema(pool) {
  return runVersionedMigration(pool, MYNTRA_LOGISTICS_ZONE_SCHEMA_VERSION, async client => {
    await client.query(`
      ALTER TABLE rc_myntra_logistics_fee
        DROP CONSTRAINT IF EXISTS rc_myntra_logistics_zone_ok,
        ADD CONSTRAINT rc_myntra_logistics_zone_ok CHECK (
          (fee_family IN ('pick_pack','air','recall','iwit') AND zone IS NULL)
          OR (fee_family IN ('reverse','forward','sjit_incentive') AND zone IS NOT NULL AND zone IN ('L','Z','N'))
        )`);
  });
}

/**
 * Meesho native import tables (2026.12.meesho-native-1, DDL in ./meeshoSchema.js).
 * Additive and self-versioned like the Myntra logistics tables: no
 * CURRENT_SCHEMA_VERSION bump, and a failure is logged and retried on the next start.
 */
export async function ensureMeeshoSchema(pool) {
  const created = await runVersionedMigration(pool, MEESHO_SCHEMA_VERSION, ensureMeeshoSchemaOn);
  await runVersionedMigration(pool, MEESHO_UPLOAD_LOG_ID_VERSION, widenUploadLogIds);
  return created;
}

export const ORDERS_ACCOUNT_IDENTITY_VERSION = '2026.12.orders-account-identity-1';

/** Recreate the marketplace + account + line unique keys the Meesho projection upserts on. */
export async function ensureOrdersAccountIdentity(pool, db = pool) {
  const ready = await runVersionedMigration(pool, ORDERS_ACCOUNT_IDENTITY_VERSION, ensureOrdersAccountIdentityOn);
  // The version row only records the one-time constraint drop. Recreate a later-dropped index on every boot.
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_market_account_item ON orders (marketplace, seller_account, order_item_id)`);
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_returns_market_account_item ON returns (marketplace, seller_account, order_item_id)`);
  return ready;
}

/**
 * Run a versioned migration as one transaction on one client. A failing step
 * rolls the whole migration back and leaves its version unrecorded, so the
 * next boot retries it instead of silently skipping a half-applied change.
 * `lock_timeout` keeps DDL from queueing every other session on the shared
 * PostgreSQL server behind a lock it cannot get quickly.
 */
async function runVersionedMigration(pool, version, migrate, { lockTimeout = '5s' } = {}) {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM schema_version WHERE version = $1 LIMIT 1`,
    [version],
  );
  if (rowCount) return true;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('lock_timeout', $1, true)`, [lockTimeout]);
    await client.query(`SELECT set_config('statement_timeout', '120s', true)`);
    await client.query(`SELECT set_config('idle_in_transaction_session_timeout', '120s', true)`);
    await migrate(client);
    await client.query(
      `INSERT INTO schema_version (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
      [version],
    );
    await client.query('COMMIT');
    console.log(`[db] Schema ${version} applied.`);
    return true;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(`[db] Schema ${version} failed; it will be retried on the next start:`, error.message);
    return false;
  } finally {
    client.release();
  }
}

/**
 * SOR accounting ledger — Phase 0.5.
 *
 * Adds the `line_type` discriminator on `sor_invoice_line` (sale /
 * payment / return / deduction), the `source` lineage column, and the
 * indexes the ledger view and the FK `ON DELETE SET NULL` actions need.
 * Forward-portable: works on installs that pre-date the columns (Phase 0
 * on master) and installs that already declare them (fresh TABLES DDL).
 */
async function ensureSorLedgerSchema(pool) {
  return runVersionedMigration(pool, SOR_LEDGER_SCHEMA_VERSION, async client => {
    await client.query(`
      ALTER TABLE sor_invoice_line
        ADD COLUMN IF NOT EXISTS line_type   TEXT NOT NULL DEFAULT 'sale',
        ADD COLUMN IF NOT EXISTS source      TEXT,
        ADD COLUMN IF NOT EXISTS raw_payload JSONB NOT NULL DEFAULT '{}'::jsonb
    `);
    // Lines written by the earlier AJIO mirror revision carry no source; tag
    // them so the current mirror replaces them instead of counting them twice.
    await client.query(`
      UPDATE sor_invoice_line l
      SET source = 'mp_invoices:ajio'
      FROM sor_invoice i
      WHERE l.invoice_id = i.id
        AND i.portal = 'reliance-ajio'
        AND l.source IS NULL
        AND l.raw_payload->>'source' = 'mp_invoices'
    `);
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = 'sor_invoice_line'::regclass
            AND conname = 'sor_invoice_line_line_type_check'
        ) THEN
          ALTER TABLE sor_invoice_line
            ADD CONSTRAINT sor_invoice_line_line_type_check
            CHECK (line_type IN ('sale', 'payment', 'return', 'deduction'));
        END IF;
      END $$;
    `);
    // Payment / return / deduction lines carry no settlement or order link.
    await client.query(`
      ALTER TABLE sor_invoice_line
        ALTER COLUMN settlement_id DROP NOT NULL,
        ALTER COLUMN order_row_id  DROP NOT NULL
    `);
    // sor_outstanding joins lines by invoice_id and sums gross_amount per
    // line_type; INCLUDE lets that run as an index-only scan.
    await client.query(`
      CREATE INDEX IF NOT EXISTS IX_sor_invoice_line_invoice_cover
        ON sor_invoice_line(invoice_id) INCLUDE (line_type, gross_amount)
    `);
    // Deleting an order or settlement runs ON DELETE SET NULL against these
    // columns; without an index every deleted parent row scans the table.
    await client.query(`
      CREATE INDEX IF NOT EXISTS IX_sor_invoice_line_order_row
        ON sor_invoice_line(order_row_id) WHERE order_row_id IS NOT NULL
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS IX_sor_invoice_line_settlement
        ON sor_invoice_line(settlement_id) WHERE settlement_id IS NOT NULL
    `);
  });
}

/**
 * SOR upload streams (invoice / payment / payment advice / return /
 * deduction, services/sorUpload.js) and the ledger statement.
 *
 * Adds the entry date, document reference, label and idempotency key to
 * sor_invoice_line. UNIQUE (invoice_id, line_type, source_key) lets a
 * re-uploaded file update its lines; legacy rows keep a NULL key, and NULLs
 * never conflict. Existing lines get an entry date from their payload or
 * their invoice so the statement can order them.
 */
async function ensureSorStreamsSchema(pool) {
  return runVersionedMigration(pool, SOR_STREAMS_SCHEMA_VERSION, async client => {
    await client.query(`
      ALTER TABLE sor_invoice_line
        ADD COLUMN IF NOT EXISTS line_date    DATE,
        ADD COLUMN IF NOT EXISTS reference_no TEXT,
        ADD COLUMN IF NOT EXISTS description  TEXT,
        ADD COLUMN IF NOT EXISTS source_key   TEXT
    `);
    await client.query(`
      UPDATE sor_invoice_line l
      SET line_date = COALESCE(
            CASE WHEN l.raw_payload->>'payment_date' ~ '^\\d{4}-\\d{2}-\\d{2}$'
                 THEN (l.raw_payload->>'payment_date')::date END,
            i.invoice_date),
          description = COALESCE(l.description, l.raw_payload->>'fee_type')
      FROM sor_invoice i
      WHERE l.invoice_id = i.id AND l.line_date IS NULL
    `);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS UX_sor_invoice_line_source_key
        ON sor_invoice_line(invoice_id, line_type, source_key)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS IX_sor_invoice_line_date
        ON sor_invoice_line(line_date)
    `);
  });
}

/**
 * Phase 0 added named FKs (fk_sor_invoice_line_order / _settlement) on top of
 * the inline REFERENCES the table already declares, so every order or
 * settlement delete ran each SET NULL action twice. Drop a named FK only when
 * an equivalent FK on the same column remains. Short lock_timeout: dropping
 * an FK briefly locks the referenced orders / settlements table.
 */
async function ensureSorForeignKeyDedupe(pool) {
  return runVersionedMigration(pool, SOR_FK_DEDUPE_SCHEMA_VERSION, async client => {
    await client.query(`
      DO $$
      DECLARE duplicate record;
      BEGIN
        FOR duplicate IN
          SELECT con.conname
          FROM pg_constraint con
          WHERE con.conrelid = 'sor_invoice_line'::regclass
            AND con.contype = 'f'
            AND con.conname IN ('fk_sor_invoice_line_order', 'fk_sor_invoice_line_settlement')
            AND EXISTS (
              SELECT 1 FROM pg_constraint other
              WHERE other.conrelid = con.conrelid
                AND other.contype = 'f'
                AND other.conname <> con.conname
                AND other.conkey = con.conkey
                AND other.confrelid = con.confrelid
            )
        LOOP
          EXECUTE format('ALTER TABLE sor_invoice_line DROP CONSTRAINT %I', duplicate.conname);
        END LOOP;
      END $$;
    `);
  }, { lockTimeout: '3s' });
}

/**
 * The sor_outstanding view — single source of truth for the per-portal KPI
 * grid and the Outstanding Ledger UI. One row per sor_invoice:
 *   outstanding          = sale − payment − return − deduction
 *   expected_net_payable = sale − return − deduction (what the portal owes)
 *   variance             = declared net_payable − expected_net_payable
 *                          (payments are excluded: a fully paid invoice whose
 *                          components agree with the portal has 0 variance)
 *   ledger_status        = open / settled / overpaid at a ₹1 rounding band
 * Read model: replaced on every start (new columns are only ever appended),
 * like the other reporting views.
 */
async function ensureSorOutstandingView(pool) {
  const sale = `COALESCE(SUM(s.gross_amount) FILTER (WHERE s.line_type = 'sale'), 0)`;
  const payment = `COALESCE(SUM(s.gross_amount) FILTER (WHERE s.line_type = 'payment'), 0)`;
  const returned = `COALESCE(SUM(s.gross_amount) FILTER (WHERE s.line_type = 'return'), 0)`;
  const deduction = `COALESCE(SUM(s.gross_amount) FILTER (WHERE s.line_type = 'deduction'), 0)`;
  const outstanding = `(${sale} - ${payment} - ${returned} - ${deduction})`;
  const expected = `(${sale} - ${returned} - ${deduction})`;
  try {
    const select = `
      SELECT
          i.id                                     AS invoice_id,
          i.portal,
          i.portal_account,
          i.invoice_no,
          i.invoice_date,
          i.period_from,
          i.period_to,
          i.invoice_type,
          ${sale}                                  AS sale_total,
          ${payment}                               AS payment_total,
          ${returned}                              AS return_total,
          ${deduction}                             AS deduction_total,
          ${outstanding}                           AS outstanding,
          (CURRENT_DATE - i.invoice_date)          AS age_days,
          i.net_payable                            AS declared_net_payable,
          (i.net_payable - ${expected})            AS variance,
          ${expected}                              AS expected_net_payable,
          CASE
            WHEN ${outstanding} >= 1  THEN 'open'
            WHEN ${outstanding} <= -1 THEN 'overpaid'
            ELSE 'settled'
          END                                      AS ledger_status,
          i.uploaded_at                            AS last_activity_at
      FROM sor_invoice i
      LEFT JOIN sor_invoice_line s ON s.invoice_id = i.id
      GROUP BY i.id, i.portal, i.portal_account, i.invoice_no, i.invoice_date,
               i.period_from, i.period_to, i.invoice_type, i.net_payable, i.uploaded_at
    `;
    // Replaced only when the definition changed. CREATE OR REPLACE VIEW takes
    // an ACCESS EXCLUSIVE lock (briefly blocking the SOR pages) and ran on every
    // boot and on each 60 s retry while SOR migrations were pending.
    // The probe view is session-local: create, compare, drop and replace on
    // ONE client, or the comparison can run on a pooled connection that cannot
    // see the probe and replace an unchanged view anyway.
    const ownsClient = typeof pool.connect === 'function' && typeof pool.release !== 'function';
    const viewClient = ownsClient ? await pool.connect() : pool;
    try {
      await replaceViewIfChanged(viewClient, 'sor_outstanding', select, `CREATE OR REPLACE VIEW sor_outstanding AS ${select}`);
    } finally {
      if (ownsClient) viewClient.release();
    }
    return true;
  } catch (error) {
    console.error('[db] sor_outstanding view could not be created:', error.message);
    return false;
  }
}

/**
 * SOR Phase 2 — AJIO mirror backfill.
 *
 * The mpSettlement AJIO upload / edit / delete routes keep the SOR ledger in
 * sync through services/sorMirror.js. AJIO rows imported before that hook
 * existed would never reach the ledger, so this one-time step rebuilds the
 * AJIO SOR ledger from every stored AJIO mp_invoices row. It runs after the
 * API is ready (server.js, like the Firebase role sync), shares the mirror's
 * one-at-a-time queue with live uploads, and is recorded only when every
 * invoice synced, so a partial backfill is retried on the next start.
 */
export async function ensureSorAjioBackfill(pool) {
  try {
    const { rowCount } = await pool.query(
      `SELECT 1 FROM schema_version WHERE version = $1 LIMIT 1`,
      [SOR_AJIO_MIRROR_SCHEMA_VERSION],
    );
    if (rowCount) return;
    const result = await rebuildAjioSorLedger(pool);
    if (result.errors.length) {
      console.error(`[db] Schema ${SOR_AJIO_MIRROR_SCHEMA_VERSION} backfill had ${result.errors.length} error(s); retrying next start:`, result.errors.slice(0, 3));
      return;
    }
    await pool.query(
      `INSERT INTO schema_version (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
      [SOR_AJIO_MIRROR_SCHEMA_VERSION],
    );
    console.log(`[db] Schema ${SOR_AJIO_MIRROR_SCHEMA_VERSION} applied (${result.mirrored} AJIO invoice(s) mirrored).`);
  } catch (error) {
    console.error(`[db] Schema ${SOR_AJIO_MIRROR_SCHEMA_VERSION} failed; it will be retried on the next start:`, error.message);
  }
}

/**
 * Myntra payment rows settle as Forward or Reverse (plus NOD non-order
 * deductions). The reporting view splits a row's money between bank
 * settlement and refunded principal using that type, so it must be stored —
 * older imports only carry the sign of the invoice amount as a fallback.
 */
async function ensureMyntraOrderTypeSchema(pool) {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM schema_version WHERE version = $1 LIMIT 1`,
    [MYNTRA_ORDER_TYPE_SCHEMA_VERSION],
  );
  if (rowCount) return;

  await pool.query(`ALTER TABLE mp_invoices ADD COLUMN IF NOT EXISTS order_type TEXT`).catch(() => {});
  // Backfill: a Reverse row was stored with a negated invoice amount, and rows
  // that carry a Return ID are Reverse even when amounts were blank.
  await pool.query(`
    UPDATE mp_invoices
    SET order_type = CASE
      WHEN COALESCE(order_release_id, '') = '' THEN 'nod'
      WHEN COALESCE(return_id, '') <> '' OR invoice_amount < 0 THEN 'reverse'
      ELSE 'forward'
    END
    WHERE marketplace = 'myntra' AND order_type IS NULL
  `).catch(() => {});
  await pool.query(
    `INSERT INTO schema_version (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
    [MYNTRA_ORDER_TYPE_SCHEMA_VERSION],
  );
  console.log(`[db] Schema ${MYNTRA_ORDER_TYPE_SCHEMA_VERSION} applied.`);
}

/**
 * Myntra payment exports itemize each fee, but GST-inclusive. The reporting
 * model needs the GST-free components (commission ex-GST for the rate audit,
 * fixed fee, shipping, pick-pack, gateway, TCS) plus the GST charged on them.
 * Historical rows are backfilled from their bridged other_deductions figure;
 * re-importing a payment file refreshes them with exact components.
 */
async function ensureMyntraItemizedFeesSchema(pool) {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM schema_version WHERE version = $1 LIMIT 1`,
    [MYNTRA_ITEMIZED_FEES_SCHEMA_VERSION],
  );
  if (rowCount) return;

  const columns = [
    ['tcs_amount', 'NUMERIC(14,2)'],
    ['fixed_fee_amount', 'NUMERIC(14,2)'],
    ['shipping_fee_amount', 'NUMERIC(14,2)'],
    ['pick_pack_fee_amount', 'NUMERIC(14,2)'],
    ['gateway_fee_amount', 'NUMERIC(14,2)'],
    ['gst_on_mp_fees', 'NUMERIC(14,2)'],
  ];
  for (const [name, type] of columns) {
    await pool.query(`ALTER TABLE mp_invoices ADD COLUMN IF NOT EXISTS ${name} ${type}`).catch(() => {});
  }
  // The view reads these as COALESCE(..., 0) after this migration.
  await pool.query(
    `INSERT INTO schema_version (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
    [MYNTRA_ITEMIZED_FEES_SCHEMA_VERSION],
  );
  console.log(`[db] Schema ${MYNTRA_ITEMIZED_FEES_SCHEMA_VERSION} applied.`);
}

async function ensureMpLedgerIdempotencySchema(pool) {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM schema_version WHERE version = $1 LIMIT 1`,
    [MP_LEDGER_IDEMPOTENCY_SCHEMA_VERSION],
  );
  if (rowCount) return;

  await pool.query(`ALTER TABLE mp_ledger_entries ADD COLUMN IF NOT EXISTS notes TEXT`);
  await pool.query(`ALTER TABLE mp_ledger_entries ADD COLUMN IF NOT EXISTS source_fingerprint TEXT`);
  await pool.query(`ALTER TABLE mp_ledger_entries ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()`);
  // The application canonicalizes debit and credit with exactly two decimals;
  // use the same representation to make legacy rows idempotent on re-upload.
  await pool.query(`
    WITH candidates AS (
      SELECT id,
        md5(concat_ws(E'\\x1f',
          COALESCE(marketplace, ''),
          COALESCE(to_char(entry_date, 'YYYY-MM-DD'), ''),
          COALESCE(reference_number, ''),
          COALESCE(order_id, ''),
          COALESCE(entry_type, 'Other'),
          to_char(COALESCE(debit, 0), 'FM999999999999990.00'),
          to_char(COALESCE(credit, 0), 'FM999999999999990.00'),
          COALESCE(description, '')
        )) AS fingerprint,
        row_number() OVER (
          PARTITION BY md5(concat_ws(E'\\x1f',
            COALESCE(marketplace, ''),
            COALESCE(to_char(entry_date, 'YYYY-MM-DD'), ''),
            COALESCE(reference_number, ''),
            COALESCE(order_id, ''),
            COALESCE(entry_type, 'Other'),
            to_char(COALESCE(debit, 0), 'FM999999999999990.00'),
            to_char(COALESCE(credit, 0), 'FM999999999999990.00'),
            COALESCE(description, '')
          ))
          ORDER BY id
        ) AS occurrence
      FROM mp_ledger_entries
      WHERE source_fingerprint IS NULL
    )
    UPDATE mp_ledger_entries entry
       SET source_fingerprint = candidates.fingerprint
      FROM candidates
     WHERE entry.id = candidates.id
       AND candidates.occurrence = 1
  `);
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_mp_ledger_entries_source_fingerprint
    ON mp_ledger_entries (source_fingerprint)
    WHERE source_fingerprint IS NOT NULL
  `);
  await pool.query(
    `INSERT INTO schema_version (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
    [MP_LEDGER_IDEMPOTENCY_SCHEMA_VERSION],
  );
  console.log(`[db] Schema ${MP_LEDGER_IDEMPOTENCY_SCHEMA_VERSION} applied.`);
}

/**
 * A clear action removes imported business rows, but it must never erase the
 * evidence of which file was used or why an administrator removed it. These
 * fields keep the original upload record immutable while allowing the status
 * board to hide cleared data from its active-dataset view.
 */
async function ensureUploadAuditRetentionSchema(pool) {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM schema_version WHERE version = $1 LIMIT 1`,
    [UPLOAD_AUDIT_RETENTION_SCHEMA_VERSION],
  );
  if (rowCount) return;

  await pool.query(`ALTER TABLE upload_log ADD COLUMN IF NOT EXISTS data_cleared_at TIMESTAMPTZ`);
  await pool.query(`ALTER TABLE upload_log ADD COLUMN IF NOT EXISTS cleared_by TEXT`);
  await pool.query(`ALTER TABLE upload_log ADD COLUMN IF NOT EXISTS cleared_by_email TEXT`);
  await pool.query(`ALTER TABLE upload_log ADD COLUMN IF NOT EXISTS clear_reason TEXT`);
  await pool.query(`ALTER TABLE upload_log ADD COLUMN IF NOT EXISTS cleared_row_counts JSONB`);
  await pool.query(`CREATE INDEX IF NOT EXISTS IX_upload_log_cleared_history ON upload_log(data_cleared_at DESC, uploaded_at DESC)`);
  await pool.query(
    `INSERT INTO schema_version (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
    [UPLOAD_AUDIT_RETENTION_SCHEMA_VERSION],
  );
  console.log(`[db] Schema ${UPLOAD_AUDIT_RETENTION_SCHEMA_VERSION} applied.`);
}

/**
 * Adds the two-account Myntra import model without making every normal startup
 * repeat broad ALTER/INDEX work. Source rows are retained as JSONB for audit and
 * template changes, while the shared orders/returns tables receive normalized
 * fields for existing reports.
 */
async function ensureMyntraUploadSchema(pool) {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM schema_version WHERE version = $1 LIMIT 1`,
    [MYNTRA_UPLOAD_SCHEMA_VERSION],
  );
  if (rowCount) return;

  await pool.query(`ALTER TABLE returns ADD COLUMN IF NOT EXISTS seller_account TEXT NOT NULL DEFAULT 'default'`);

  // The initial schema used one global order-line key. Seller accounts are
  // independent import boundaries, so the real identity is marketplace +
  // account + line id. Existing data remains valid because it already had a
  // globally unique key.
  await pool.query(`ALTER TABLE orders DROP CONSTRAINT IF EXISTS uq_orders_item`);
  await pool.query(`ALTER TABLE orders DROP CONSTRAINT IF EXISTS "UQ_orders_item"`);
  await pool.query(`ALTER TABLE returns DROP CONSTRAINT IF EXISTS uq_return_order_item`);
  await pool.query(`ALTER TABLE returns DROP CONSTRAINT IF EXISTS "UQ_return_order_item"`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_market_account_item ON orders (marketplace, seller_account, order_item_id)`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_returns_market_account_item ON returns (marketplace, seller_account, order_item_id)`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS myntra_order_details (
      id                    BIGSERIAL PRIMARY KEY,
      marketplace           TEXT NOT NULL DEFAULT 'myntra',
      seller_account        TEXT NOT NULL,
      order_line_id         TEXT NOT NULL,
      order_release_id      TEXT,
      store_order_id        TEXT,
      seller_order_id       TEXT,
      order_id_fk           TEXT,
      po_type               TEXT,
      order_created_on      DATE,
      style_id              TEXT,
      seller_sku_code       TEXT,
      myntra_sku_code       TEXT,
      size                  TEXT,
      vendor_article_number TEXT,
      brand                 TEXT,
      style_name            TEXT,
      article_type          TEXT,
      order_status          TEXT,
      packet_id             TEXT,
      seller_packet_id      TEXT,
      courier_code          TEXT,
      tracking_number       TEXT,
      warehouse_id          TEXT,
      packed_on             DATE,
      fmpu_date             DATE,
      inscanned_on          DATE,
      shipped_on            DATE,
      delivered_on          DATE,
      cancelled_on          DATE,
      rto_creation_date     DATE,
      lost_date             DATE,
      return_creation_date  DATE,
      final_amount          NUMERIC(14,2) DEFAULT 0,
      total_mrp             NUMERIC(14,2) DEFAULT 0,
      discount              NUMERIC(14,2) DEFAULT 0,
      coupon_discount       NUMERIC(14,2) DEFAULT 0,
      shipping_charge       NUMERIC(14,2) DEFAULT 0,
      gift_charge           NUMERIC(14,2) DEFAULT 0,
      tax_recovery          NUMERIC(14,2) DEFAULT 0,
      seller_price          NUMERIC(14,2) DEFAULT 0,
      city                  TEXT,
      state                 TEXT,
      zipcode               TEXT,
      source_data           JSONB NOT NULL DEFAULT '{}'::jsonb,
      upload_batch          TEXT,
      created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT uq_myntra_order_detail UNIQUE (marketplace, seller_account, order_line_id)
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS myntra_return_details (
      id                      BIGSERIAL PRIMARY KEY,
      marketplace             TEXT NOT NULL DEFAULT 'myntra',
      seller_account          TEXT NOT NULL,
      order_line_id           TEXT NOT NULL,
      order_release_id        TEXT,
      order_group_id          TEXT,
      return_id               TEXT,
      model                   TEXT,
      seller_sku_code         TEXT,
      myntra_sku_code         TEXT,
      style_id                TEXT,
      sku_id                  TEXT,
      brand                   TEXT,
      order_created_date      DATE,
      order_delivered_date    DATE,
      return_created_date     DATE,
      refunded_date           DATE,
      order_rto_date          DATE,
      is_refunded             BOOLEAN,
      exchange_id             TEXT,
      seller_order_id         TEXT,
      return_type             TEXT,
      return_status           TEXT,
      return_state            TEXT,
      store_packet_id         TEXT,
      seller_packet_id        TEXT,
      quantity                INTEGER DEFAULT 1,
      return_mode             TEXT,
      return_reason           TEXT,
      forward_tracking_number TEXT,
      return_tracking_number  TEXT,
      master_bag_id           TEXT,
      lmdo_status             TEXT,
      lmdo_last_modified_on   DATE,
      gatepass_id             TEXT,
      gatepass_status         TEXT,
      gatepass_type           TEXT,
      gatepass_lastmodified   DATE,
      warehouse_id            TEXT,
      partner_warehouse_code  TEXT,
      source_data             JSONB NOT NULL DEFAULT '{}'::jsonb,
      upload_batch            TEXT,
      created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT uq_myntra_return_detail UNIQUE (marketplace, seller_account, order_line_id)
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS ix_orders_myntra_account_date ON orders (seller_account, order_date DESC) WHERE marketplace = 'myntra'`);
  await pool.query(`CREATE INDEX IF NOT EXISTS ix_returns_myntra_account_date ON returns (seller_account, return_requested_date DESC) WHERE marketplace = 'myntra'`);
  await pool.query(`CREATE INDEX IF NOT EXISTS ix_myntra_order_detail_account_date ON myntra_order_details (seller_account, order_created_on DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS ix_myntra_return_detail_account_date ON myntra_return_details (seller_account, return_created_date DESC)`);

  // Rebuild once after the returns account column is available. The view is
  // consumed by the dashboard and must carry the account with each return.
  // order_items_summary, which it drops, comes back at the end of applyVersionedSchema.
  await ensureOrderReturnsView(pool);
  await pool.query(
    `INSERT INTO schema_version (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
    [MYNTRA_UPLOAD_SCHEMA_VERSION],
  );
  console.log(`[db] Schema ${MYNTRA_UPLOAD_SCHEMA_VERSION} applied.`);
}

/**
 * Myntra's two files identify the seller in column A. Persist and constrain
 * that identifier so a UI account selection can never silently misclassify
 * VB data as EJ (or the other way around), even if an importer changes later.
 */
async function ensureMyntraSellerIdSchema(pool) {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM schema_version WHERE version = $1 LIMIT 1`,
    [MYNTRA_SELLER_ID_SCHEMA_VERSION],
  );
  if (rowCount) return;

  await pool.query(`ALTER TABLE myntra_order_details ADD COLUMN IF NOT EXISTS seller_id TEXT`);
  await pool.query(`ALTER TABLE myntra_return_details ADD COLUMN IF NOT EXISTS seller_id TEXT`);
  await pool.query(`
    UPDATE myntra_order_details
    SET seller_id = NULLIF(TRIM(source_data ->> 'seller id'), '')
    WHERE seller_id IS NULL
  `);
  await pool.query(`
    UPDATE myntra_return_details
    SET seller_id = NULLIF(TRIM(source_data ->> 'seller_id'), '')
    WHERE seller_id IS NULL
  `);

  // Existing legacy rows without a known seller ID are left untouched. The
  // importer itself rejects such a file, while these checks protect every new
  // EJ/VB detail row stored by SQL.
  await pool.query(`
    ALTER TABLE myntra_order_details
    ADD CONSTRAINT ck_myntra_order_account_seller_id
    CHECK (
      seller_account NOT IN ('myntra_ej', 'myntra_vb')
      OR (seller_account = 'myntra_ej' AND seller_id = '45833')
      OR (seller_account = 'myntra_vb' AND seller_id = '10708')
    ) NOT VALID
  `).catch(error => {
    if (error.code !== '42710') throw error;
  });
  await pool.query(`
    ALTER TABLE myntra_return_details
    ADD CONSTRAINT ck_myntra_return_account_seller_id
    CHECK (
      seller_account NOT IN ('myntra_ej', 'myntra_vb')
      OR (seller_account = 'myntra_ej' AND seller_id = '45833')
      OR (seller_account = 'myntra_vb' AND seller_id = '10708')
    ) NOT VALID
  `).catch(error => {
    if (error.code !== '42710') throw error;
  });
  await pool.query(`ALTER TABLE myntra_order_details VALIDATE CONSTRAINT ck_myntra_order_account_seller_id`);
  await pool.query(`ALTER TABLE myntra_return_details VALIDATE CONSTRAINT ck_myntra_return_account_seller_id`);
  await pool.query(`CREATE INDEX IF NOT EXISTS ix_myntra_order_detail_account_seller ON myntra_order_details (seller_account, seller_id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS ix_myntra_return_detail_account_seller ON myntra_return_details (seller_account, seller_id)`);
  await pool.query(
    `INSERT INTO schema_version (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
    [MYNTRA_SELLER_ID_SCHEMA_VERSION],
  );
  console.log(`[db] Schema ${MYNTRA_SELLER_ID_SCHEMA_VERSION} applied.`);
}

/**
 * Ensures Myntra RTO rows use order_rto_date as the effective return_created_date
 * when return_created_date was recorded as 1970/epoch placeholder in source reports.
 */
async function ensureMyntraRtoReturnDateFix(pool) {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM schema_version WHERE version = $1 LIMIT 1`,
    [MYNTRA_RTO_RETURN_DATE_SCHEMA_VERSION],
  );
  if (rowCount) return;

  console.log('[db] Applying Myntra RTO return date fix (order_rto_date -> return_created_date)...');

  // Fix myntra_return_details: update return_created_date to order_rto_date for RTOs where return_created_date was 1970/epoch
  await pool.query(`
    UPDATE myntra_return_details
    SET return_created_date = order_rto_date,
        updated_at = NOW()
    WHERE marketplace = 'myntra'
      AND (return_type = 'RTO' OR return_created_date <= DATE '1970-01-05')
      AND order_rto_date IS NOT NULL
      AND order_rto_date > DATE '1970-01-05'
  `);

  // Fix normalized returns table
  await pool.query(`
    UPDATE returns r
    SET return_requested_date = m.order_rto_date,
        return_date = m.order_rto_date
    FROM myntra_return_details m
    WHERE r.order_item_id = m.order_line_id
      AND r.marketplace = 'myntra'
      AND (r.return_type = 'RTO' OR r.return_requested_date <= DATE '1970-01-05' OR r.return_date <= DATE '1970-01-05')
      AND m.order_rto_date IS NOT NULL
      AND m.order_rto_date > DATE '1970-01-05'
  `);

  // Ensure orders status and return_type are aligned for RTOs
  await pool.query(`
    UPDATE orders o
    SET 
      return_type = 'RTO',
      orders_status = 'RTO'
    FROM returns r
    WHERE o.order_item_id = r.order_item_id
      AND r.marketplace = 'myntra'
      AND r.return_type = 'RTO'
  `);

  await pool.query(
    `INSERT INTO schema_version (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
    [MYNTRA_RTO_RETURN_DATE_SCHEMA_VERSION],
  );
  console.log(`[db] Schema ${MYNTRA_RTO_RETURN_DATE_SCHEMA_VERSION} applied.`);
}

/**
 * Ensures myntra_return_details has warehouse_id and partner_warehouse_code columns.
 * Backfills warehouse_id and partner_warehouse_code from source_data JSONB if present,
 * maintaining full backwards compatibility for historical and new reports alike.
 */
export async function ensureMyntraPartnerWarehouseSchema(pool) {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM schema_version WHERE version = $1 LIMIT 1`,
    [MYNTRA_PARTNER_WH_SCHEMA_VERSION],
  );
  if (rowCount) return;

  await pool.query(`ALTER TABLE myntra_return_details ADD COLUMN IF NOT EXISTS warehouse_id TEXT`);
  await pool.query(`ALTER TABLE myntra_return_details ADD COLUMN IF NOT EXISTS partner_warehouse_code TEXT`);
  await pool.query(`
    UPDATE myntra_return_details
    SET warehouse_id = COALESCE(
      NULLIF(TRIM(source_data ->> 'warehouse_id'), ''),
      NULLIF(TRIM(source_data ->> 'seller_warehouse_id'), '')
    )
    WHERE warehouse_id IS NULL AND source_data IS NOT NULL
  `);
  await pool.query(`
    UPDATE myntra_return_details
    SET partner_warehouse_code = NULLIF(TRIM(source_data ->> 'partner_warehouse_code'), '')
    WHERE partner_warehouse_code IS NULL AND source_data ? 'partner_warehouse_code'
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS ix_myntra_return_detail_wh ON myntra_return_details (warehouse_id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS ix_myntra_return_detail_partner_wh ON myntra_return_details (partner_warehouse_code)`);

  await pool.query(
    `INSERT INTO schema_version (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
    [MYNTRA_PARTNER_WH_SCHEMA_VERSION],
  );
  console.log(`[db] Schema ${MYNTRA_PARTNER_WH_SCHEMA_VERSION} applied.`);
}

/**
 * Ensures Myntra orders with blank tracking numbers are marked 'Delivered' in orders,
 * with return_type 'RTO', and have a matching RTO entry in returns table with
 * return_reason = 'Cancel before ship'.
 */
async function ensureMyntraBlankTrackingRtoFix(pool) {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM schema_version WHERE version = $1 LIMIT 1`,
    [MYNTRA_BLANK_TRACKING_RTO_SCHEMA_VERSION],
  );
  if (rowCount) return;

  console.log('[db] Applying Myntra blank tracking number RTO fix...');

  // 1. Update orders table for all Myntra orders with blank tracking numbers
  await pool.query(`
    UPDATE orders o
    SET 
      orders_status = 'Delivered',
      return_type = 'RTO'
    FROM myntra_order_details m
    WHERE o.marketplace = 'myntra'
      AND o.seller_account = m.seller_account
      AND o.order_item_id = m.order_line_id
      AND (m.tracking_number IS NULL OR TRIM(m.tracking_number) = '')
  `);

  // 2. Synthesize returns records for these blank-tracking orders
  await pool.query(`
    INSERT INTO returns (
      marketplace, seller_account, return_id, order_item_id, order_id,
      fulfilment_type, return_requested_date, return_approval_date, return_date,
      return_status, return_reason, return_sub_reason, return_type, return_result,
      sku, fsn, product_title, quantity
    )
    SELECT 
      'myntra',
      m.seller_account,
      'RTO-' || m.order_line_id,
      m.order_line_id,
      m.order_release_id,
      COALESCE(o.fulfilment_type, 'Non-FBM'),
      COALESCE(m.cancelled_on, m.order_created_on),
      COALESCE(m.cancelled_on, m.order_created_on),
      COALESCE(m.cancelled_on, m.order_created_on),
      'Delivered',
      'Cancel before ship',
      m.source_data ->> 'cancellation reason',
      'RTO',
      'Delivered',
      m.seller_sku_code,
      m.myntra_sku_code,
      m.style_name,
      1
    FROM myntra_order_details m
    LEFT JOIN orders o 
      ON o.marketplace = 'myntra'
     AND o.seller_account = m.seller_account
     AND o.order_item_id = m.order_line_id
    WHERE m.marketplace = 'myntra'
      AND (m.tracking_number IS NULL OR TRIM(m.tracking_number) = '')
    ON CONFLICT (marketplace, seller_account, order_item_id) DO UPDATE
    SET 
      return_reason = 'Cancel before ship',
      return_type = 'RTO',
      return_status = 'Delivered',
      return_requested_date = EXCLUDED.return_requested_date,
      return_date = EXCLUDED.return_date,
      uploaded_at = NOW()
  `);

  await pool.query(
    `INSERT INTO schema_version (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
    [MYNTRA_BLANK_TRACKING_RTO_SCHEMA_VERSION],
  );
  console.log(`[db] Schema ${MYNTRA_BLANK_TRACKING_RTO_SCHEMA_VERSION} applied.`);
}

/**
 * Ensures Myntra orders with blank tracking numbers are marked 'Cancelled' in orders,
 * with return_type 'Courier Return', and have a matching entry in returns table with
 * return_status = 'Cancelled' and return_reason = 'Cancel Before Dispached'.
 */
/**
 * One-time repair matching the Myntra orders-upload rule added with it: a
 * synthesized "Cancel Before Dispached" return (blank tracking number) is
 * removed once the stored order line has a tracking number, i.e. it shipped
 * after all. Before that rule such returns stayed counted as courier returns
 * forever. Only rows the blank-tracking rule synthesized are touched
 * (return_id RTO-<line>, with the current or the legacy backfill's reason);
 * a real return keeps its own id.
 */
export async function ensureMyntraShippedSyntheticReturnsCleanup(pool) {
  return runVersionedMigration(pool, MYNTRA_SHIPPED_SYNTHETIC_RETURNS_SCHEMA_VERSION, async client => {
    const { rowCount } = await client.query(`
      DELETE FROM returns r
      USING myntra_order_details d
      WHERE r.marketplace = 'myntra'
        AND r.return_id = 'RTO-' || r.order_item_id
        AND r.return_reason = ANY($1::text[])
        AND d.marketplace = 'myntra'
        AND d.seller_account = r.seller_account
        AND d.order_line_id = r.order_item_id
        AND NULLIF(BTRIM(d.tracking_number), '') IS NOT NULL
    `, [MYNTRA_SYNTHESIZED_RETURN_REASONS]);
    if (rowCount) console.log(`[db] Removed ${rowCount} synthesized Myntra returns for lines that later shipped.`);
  });
}

async function ensureMyntraBlankTrackingCancelledFix(pool) {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM schema_version WHERE version = $1 LIMIT 1`,
    [MYNTRA_BLANK_TRACKING_CANCELLED_SCHEMA_VERSION],
  );
  if (rowCount) return;

  console.log('[db] Applying Myntra blank tracking number Cancelled / Courier Return fix...');

  // 1. Update orders table for all Myntra orders with blank tracking numbers
  await pool.query(`
    UPDATE orders o
    SET 
      orders_status = 'Cancelled',
      return_type = 'Courier Return'
    FROM myntra_order_details m
    WHERE o.marketplace = 'myntra'
      AND o.seller_account = m.seller_account
      AND o.order_item_id = m.order_line_id
      AND (m.tracking_number IS NULL OR TRIM(m.tracking_number) = '')
  `);

  // 2. Synthesize or update returns records for these blank-tracking orders
  await pool.query(`
    INSERT INTO returns (
      marketplace, seller_account, return_id, order_item_id, order_id,
      fulfilment_type, return_requested_date, return_approval_date, return_date,
      return_status, return_reason, return_sub_reason, return_type, return_result,
      sku, fsn, product_title, quantity
    )
    SELECT 
      'myntra',
      m.seller_account,
      'RTO-' || m.order_line_id,
      m.order_line_id,
      m.order_release_id,
      COALESCE(o.fulfilment_type, 'Non-FBM'),
      COALESCE(m.cancelled_on, m.order_created_on),
      COALESCE(m.cancelled_on, m.order_created_on),
      COALESCE(m.cancelled_on, m.order_created_on),
      'Cancelled',
      'Cancel Before Dispached',
      COALESCE(m.source_data ->> 'cancellation reason', 'Cancel Before Dispached'),
      'Courier Return',
      'Cancelled',
      m.seller_sku_code,
      m.myntra_sku_code,
      m.style_name,
      1
    FROM myntra_order_details m
    LEFT JOIN orders o 
      ON o.marketplace = 'myntra'
     AND o.seller_account = m.seller_account
     AND o.order_item_id = m.order_line_id
    WHERE m.marketplace = 'myntra'
      AND (m.tracking_number IS NULL OR TRIM(m.tracking_number) = '')
    ON CONFLICT (marketplace, seller_account, order_item_id) DO UPDATE
    SET 
      return_reason = 'Cancel Before Dispached',
      return_type = 'Courier Return',
      return_status = 'Cancelled',
      return_result = 'Cancelled',
      return_requested_date = EXCLUDED.return_requested_date,
      return_date = EXCLUDED.return_date,
      uploaded_at = NOW()
  `);

  await pool.query(
    `INSERT INTO schema_version (version, applied_at) VALUES ($1, NOW()) ON CONFLICT (version) DO NOTHING`,
    [MYNTRA_BLANK_TRACKING_CANCELLED_SCHEMA_VERSION],
  );
  console.log(`[db] Schema ${MYNTRA_BLANK_TRACKING_CANCELLED_SCHEMA_VERSION} applied.`);
}

async function ensureMyntraEjRateCardsSeed(pool) {
  const { rows } = await pool.query(
    `SELECT 1 FROM schema_version WHERE version = $1`,
    [MYNTRA_EJ_RATE_CARDS_SCHEMA_VERSION],
  );
  if (rows.length > 0) return;

  console.log(`[db] Applying migration ${MYNTRA_EJ_RATE_CARDS_SCHEMA_VERSION}: Seeding Myntra EJ default rate cards...`);

  await pool.query(`
    INSERT INTO rc_pick_pack (category, start_date, end_date, price_min, price_max, rate, marketplace, fulfilment_type, seller_account)
    SELECT category, start_date, end_date, price_min, price_max, rate, marketplace, fulfilment_type, 'myntra_ej'
    FROM rc_pick_pack
    WHERE marketplace = 'myntra' AND seller_account = 'myntra_vb'
      AND NOT EXISTS (
        SELECT 1 FROM rc_pick_pack WHERE marketplace = 'myntra' AND seller_account = 'myntra_ej'
      );

    INSERT INTO rc_reverse_shipping (category, start_date, end_date, price_min, price_max, weight_slab, local_fee, zonal_fee, national_fee, marketplace, seller_account)
    SELECT category, start_date, end_date, price_min, price_max, weight_slab, local_fee, zonal_fee, national_fee, marketplace, 'myntra_ej'
    FROM rc_reverse_shipping
    WHERE marketplace = 'myntra' AND seller_account = 'myntra_vb'
      AND NOT EXISTS (
        SELECT 1 FROM rc_reverse_shipping WHERE marketplace = 'myntra' AND seller_account = 'myntra_ej'
      );
  `);

  await pool.query(
    `INSERT INTO schema_version (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
    [MYNTRA_EJ_RATE_CARDS_SCHEMA_VERSION],
  );
  console.log(`[db] Schema ${MYNTRA_EJ_RATE_CARDS_SCHEMA_VERSION} applied.`);
}

/**
 * Configures role-level TCP keepalive and idle session timeout on the PostgreSQL server.
 *
 * Role settings persist in PostgreSQL, so this runs once per schema version
 * rather than on every boot. It deliberately does NOT terminate "idle" sessions:
 * an idle session of the same role is usually a healthy pooled connection of
 * another running API instance (the previous container during a deploy, or a
 * developer backend pointed at this database), and killing it forces that
 * instance to rebuild its whole pool. PostgreSQL already reaps sessions whose
 * client died via the TCP keepalives configured here.
 */
async function ensureDbConnectionOptimization(pool) {
  try {
    const { rowCount } = await pool.query(
      `SELECT 1 FROM schema_version WHERE version = $1 LIMIT 1`,
      [DB_CONNECTION_OPTIMIZATION_SCHEMA_VERSION],
    );
    if (rowCount) return;

    // Role-level keepalive and idle session policy:
    // Ensures PostgreSQL proactively pings every 30s to prevent NAT firewall drops,
    // explicitly disables idle_session_timeout so pooled connections are NEVER killed by the server,
    // and terminates sessions only if stuck in an uncommitted transaction for > 3 minutes.
    await pool.query('ALTER ROLE CURRENT_USER SET tcp_keepalives_idle = 30;').catch(() => {});
    await pool.query('ALTER ROLE CURRENT_USER SET tcp_keepalives_interval = 5;').catch(() => {});
    await pool.query('ALTER ROLE CURRENT_USER SET tcp_keepalives_count = 5;').catch(() => {});
    await pool.query('ALTER ROLE CURRENT_USER SET idle_session_timeout = 0;').catch(() => {});
    await pool.query("ALTER ROLE CURRENT_USER SET idle_in_transaction_session_timeout = '180s';").catch(() => {});

    await pool.query(
      `INSERT INTO schema_version (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
      [DB_CONNECTION_OPTIMIZATION_SCHEMA_VERSION],
    ).catch(() => {});
    console.log(`[db] Server-side TCP keepalives and idle session timeout policy confirmed.`);
  } catch (err) {
    console.warn(`[db] Non-critical: Could not apply server connection optimization:`, err.message);
  }
}

/**
 * Single-column lookup indexes the per-order paths need. The only orders index
 * containing order_item_id is (marketplace, seller_account, order_item_id), so
 * an order-detail or search lookup by order_item_id scanned all orders
 * (~40 ms on production); mp_invoices and sku_master had the same gap for
 * order_line_id and listing_sku (~100 ms per Myntra line lookup).
 *
 * CONCURRENTLY keeps reads and writes running during the build (it cannot run
 * in a transaction; pool.query is autocommit). A build interrupted part-way
 * leaves an INVALID index that IF NOT EXISTS would then skip, so those are
 * dropped and rebuilt first.
 */
const LOOKUP_INDEXES = [
  ['ix_orders_order_item_id', 'orders (order_item_id)'],
  ['ix_mp_invoices_order_line_id', 'mp_invoices (order_line_id) WHERE order_line_id IS NOT NULL'],
  ['ix_sku_master_listing_sku', 'sku_master (listing_sku)'],
  // The orders list's sort order: page ids come from the index instead of sorting every order.
  ['ix_orders_list_sort', 'orders (order_date DESC NULLS LAST, order_item_id, id)'],
  // Order search reads the Flipkart ledger by order id (it had no index: a full scan per search).
  ['ix_fko_order_id', 'fk_settlement_orders (order_id)'],
  // The returns list shows the newest first: with this it matches orders for the first page only, not for every return.
  ['ix_returns_list_sort', 'returns (return_requested_date DESC NULLS LAST)'],
  // The statements' account-level lines (services/statementCash.js): the few that belong to no order.
  ['ix_amz_lines_non_order_date', "amazon_settlement_lines (posted_date) WHERE (order_id ~ '^\\d{3}-\\d{7}-\\d{7}$') IS NOT TRUE"],
];

/**
 * Indexes that another index on the same table already covers (same leading
 * column(s)); each one only slowed every insert into a busy write table:
 *  - amazon_settlement_lines(settlement_id)  ⊂ (settlement_id, posted_date DESC)
 *  - amazon_settlement_lines(order_id)       ⊂ (order_id, sku)
 *  - returns(order_item_id) partial copy     = IX_returns_item (order_item_id)
 *  - returns(order_id)                       ⊂ (order_id, sku)
 *  - sor_invoice_line(invoice_id)            ⊂ (invoice_id) INCLUDE (...) cover index
 * Their CREATE statements were removed from startup. Each table is its own
 * versioned migration (one transaction, 5 s lock_timeout), so a lock wait on
 * one table never extends the exclusive lock already taken on another. An
 * index is dropped only when its replacement exists and is valid (checked
 * inside the migration); otherwise the migration stays pending and retries on
 * the next start, keeping the old index as the access path meanwhile.
 */
const REDUNDANT_INDEX_CLEANUPS = [
  {
    version: '2026.11.redundant-indexes-amazon-1',
    drops: [
      ['ix_amzn_lines_settlement', 'ix_amzn_lines_settle_date'],
      ['ix_amzn_lines_order_id', 'ix_amzn_lines_order_sku'],
    ],
  },
  {
    version: '2026.11.redundant-indexes-returns-1',
    drops: [
      ['ix_returns_order_item_id', 'ix_returns_item'],
      ['ix_returns_order_id', 'ix_returns_order_sku'],
    ],
  },
  {
    version: '2026.11.redundant-indexes-sor-1',
    drops: [['ix_sor_invoice_line_invoice', 'ix_sor_invoice_line_invoice_cover']],
  },
];

export const REDUNDANT_INDEX_CLEANUP_VERSIONS = REDUNDANT_INDEX_CLEANUPS.map(cleanup => cleanup.version);

export async function ensureRedundantIndexCleanup(pool) {
  const results = [];
  for (const { version, drops } of REDUNDANT_INDEX_CLEANUPS) {
    results.push(await runVersionedMigration(pool, version, async client => {
      for (const [index, replacement] of drops) {
        const { rows } = await client.query(`
          SELECT i.indisvalid AS valid
          FROM pg_class c
          JOIN pg_index i ON i.indexrelid = c.oid
          WHERE c.relname = $1 AND c.relnamespace = current_schema()::regnamespace
        `, [replacement]);
        if (!rows[0]?.valid) {
          throw new Error(`${replacement} is missing or invalid; keeping ${index}`);
        }
        await client.query(`DROP INDEX IF EXISTS ${index}`);
      }
    }));
  }
  return results.every(Boolean);
}

/**
 * Optional, performance-only index builds (lookup + search trigram indexes).
 * CREATE INDEX CONCURRENTLY waits for every older transaction that touched the
 * table, on a client without a statement timeout, so awaiting it inside
 * initDb could hold every /api route at 503 behind one long upload. They run
 * in the background after the required schema, with one owner per database
 * (session advisory lock); a failed build stays pending (no version row, an
 * INVALID index is dropped and rebuilt) and retries on the next start.
 */
const INDEX_BUILD_LOCK_KEY = 7_140_231_119;
let backgroundIndexBuild = null;

export function scheduleBackgroundIndexBuilds(pool) {
  if (backgroundIndexBuild) return backgroundIndexBuild;
  backgroundIndexBuild = (async () => {
    let owner;
    try {
      owner = await pool.connect();
      const { rows } = await owner.query('SELECT pg_try_advisory_lock($1) AS locked', [INDEX_BUILD_LOCK_KEY]);
      if (!rows?.[0]?.locked) return;
      try {
        await ensureLookupIndexes(pool);
        await ensureSearchTrigramIndexes(pool);
        // After the step above, which creates pg_trgm when it can.
        await ensureMarketplaceAnalysisSearchIndex(pool);
      } finally {
        await owner.query('SELECT pg_advisory_unlock($1)', [INDEX_BUILD_LOCK_KEY]).catch(() => {});
      }
    } catch (error) {
      console.warn('[db] Non-critical: background index builds failed:', error.message);
    } finally {
      owner?.release?.();
      backgroundIndexBuild = null;
    }
  })();
  return backgroundIndexBuild;
}

/** Worker / rate-card job routes answer 503 while their schema is pending. */
function recordRateCardWorkerReadiness(ready) {
  setFeatureReadiness('rate-card-worker', ready !== false,
    'Rate-card worker features are unavailable until a pending database migration applies; it is retried on the next start.');
}

/**
 * Trigram indexes for the order search's substring fallback (GET
 * /api/search-order), which otherwise scans every order. Needs the pg_trgm
 * extension (trusted since PostgreSQL 13, so the database owner can create
 * it); when it cannot be created the search keeps working as a scan and this
 * is retried on the next start. GIN indexes buffer inserts in their pending
 * list, so order uploads pay little for them. Built CONCURRENTLY on a
 * dedicated client (no statement timeout) like the lookup indexes.
 */
const SEARCH_TRGM_INDEXES = [
  ['ix_orders_order_id_trgm', 'orders USING gin (order_id gin_trgm_ops)'],
  ['ix_orders_order_item_id_trgm', 'orders USING gin (order_item_id gin_trgm_ops)'],
];

export async function ensureSearchTrigramIndexes(pool) {
  try {
    const { rowCount } = await pool.query(
      `SELECT 1 FROM schema_version WHERE version = $1 LIMIT 1`,
      [SEARCH_TRGM_SCHEMA_VERSION],
    );
    if (rowCount) return true;
    try {
      await pool.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
    } catch (error) {
      console.warn('[db] Non-critical: pg_trgm is unavailable; order search substring fallback stays a scan:', error.message);
      return false;
    }
    for (const [name, definition] of SEARCH_TRGM_INDEXES) {
      const { rows } = await pool.query(`
        SELECT i.indisvalid AS valid
        FROM pg_class c
        JOIN pg_index i ON i.indexrelid = c.oid
        WHERE c.relname = $1 AND c.relnamespace = current_schema()::regnamespace
      `, [name]);
      if (rows[0]?.valid) continue;
      const builder = await pool.connect();
      try {
        if (rows.length) await builder.query(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
        console.log(`[db] Building search index ${name}…`);
        await builder.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ON ${definition}`);
      } finally {
        builder.release();
      }
    }
    await pool.query(
      `INSERT INTO schema_version (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
      [SEARCH_TRGM_SCHEMA_VERSION],
    );
    console.log(`[db] Schema ${SEARCH_TRGM_SCHEMA_VERSION} applied.`);
    return true;
  } catch (error) {
    console.warn('[db] Non-critical: search index build failed:', error.message);
    return false;
  }
}

async function ensureLookupIndexes(pool) {
  try {
    const { rowCount } = await pool.query(
      `SELECT 1 FROM schema_version WHERE version = $1 LIMIT 1`,
      [LOOKUP_INDEXES_SCHEMA_VERSION],
    );
    if (rowCount) return;

    for (const [name, definition] of LOOKUP_INDEXES) {
      const { rows } = await pool.query(`
        SELECT i.indisvalid AS valid
        FROM pg_class c
        JOIN pg_index i ON i.indexrelid = c.oid
        WHERE c.relname = $1 AND c.relnamespace = current_schema()::regnamespace
      `, [name]);
      if (rows[0]?.valid) continue;
      // Build on a dedicated autocommit client: pool.query carries the 45 s
      // read statement_timeout, which cancels a large build part-way and
      // leaves an INVALID index that is dropped and rebuilt (and cancelled
      // again) on every boot. Transaction clients have no statement timeout.
      const builder = await pool.connect();
      try {
        if (rows.length) await builder.query(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
        console.log(`[db] Building lookup index ${name}…`);
        await builder.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ON ${definition}`);
      } finally {
        builder.release();
      }
    }

    await pool.query(
      `INSERT INTO schema_version (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
      [LOOKUP_INDEXES_SCHEMA_VERSION],
    );
    console.log(`[db] Schema ${LOOKUP_INDEXES_SCHEMA_VERSION} applied.`);
  } catch (err) {
    // Performance-only: never block startup. The version row is not written,
    // so the next boot retries.
    console.warn('[db] Non-critical: lookup index build failed:', err.message);
  }
}

/**
 * Marketplace Credentials & Brandfetch Configuration Schema
 * 
 * Expands `marketplace_accounts` to store encrypted login credentials (AES-256-GCM),
 * seller IDs, official seller portal URLs, and Brandfetch high-resolution logos.
 * Enforces the strict dual-account invariant for Myntra:
 *   - myntra_vb: Seller ID 10708
 *   - myntra_ej: Seller ID 45833
 */
export async function ensureMarketplaceCredentialsSchema(db) {
  try {
    const { rowCount } = await db.query(
      `SELECT 1 FROM schema_version WHERE version = $1 LIMIT 1`,
      [MARKETPLACE_CREDENTIALS_SCHEMA_VERSION],
    );
    if (!rowCount) {
      await db.query(`ALTER TABLE marketplace_accounts ADD COLUMN IF NOT EXISTS seller_id TEXT`);
      await db.query(`ALTER TABLE marketplace_accounts ADD COLUMN IF NOT EXISTS login_id TEXT`);
      await db.query(`ALTER TABLE marketplace_accounts ADD COLUMN IF NOT EXISTS password_encrypted TEXT`);
      await db.query(`ALTER TABLE marketplace_accounts ADD COLUMN IF NOT EXISTS portal_url TEXT`);
      await db.query(`ALTER TABLE marketplace_accounts ADD COLUMN IF NOT EXISTS logo_url TEXT`);
      await db.query(`ALTER TABLE marketplace_accounts ADD COLUMN IF NOT EXISTS auth_type TEXT DEFAULT 'password'`);
      await db.query(`ALTER TABLE marketplace_accounts ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb`);
      await db.query(`ALTER TABLE marketplace_accounts ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()`);
      await db.query(`ALTER TABLE marketplace_accounts ADD COLUMN IF NOT EXISTS updated_by TEXT`);
      await db.query(`CREATE INDEX IF NOT EXISTS IX_marketplace_accounts_active ON marketplace_accounts(marketplace, is_active)`);

      const SEED_ACCOUNTS = [
        {
          marketplace: 'amazon',
          account_id: 'default',
          display_name: 'Amazon IN',
          seller_id: null,
          portal_url: 'https://sellercentral.amazon.in/',
          logo_url: 'https://cdn.brandfetch.io/idomDO5Jzv/w/128/h/128/fallback/lettermark/icon.webp?c=1ax1793177472711idZyD0yYjDdIjVoG73',
        },
        {
          marketplace: 'flipkart',
          account_id: 'default',
          display_name: 'Flipkart',
          seller_id: null,
          portal_url: 'https://seller.flipkart.com/',
          logo_url: 'https://cdn.brandfetch.io/idWdImNSUt/w/128/h/128/fallback/lettermark/icon.webp?c=1ax1793177459816idZyD0yYjDWqQ88x6B',
        },
        {
          marketplace: 'myntra',
          account_id: 'myntra_vb',
          display_name: 'Myntra (VB)',
          seller_id: '10708',
          portal_url: 'https://partners.myntra.com/',
          logo_url: 'https://cdn.brandfetch.io/idDW82Qwj2/w/128/h/128/fallback/lettermark/icon.webp?c=1ax1793177484037idZyD0yYjDtAenWdeL',
        },
        {
          marketplace: 'myntra',
          account_id: 'myntra_ej',
          display_name: 'Myntra (EJ)',
          seller_id: '45833',
          portal_url: 'https://partners.myntra.com/',
          logo_url: 'https://cdn.brandfetch.io/idDW82Qwj2/w/128/h/128/fallback/lettermark/icon.webp?c=1ax1793177484037idZyD0yYjDtAenWdeL',
        },
        {
          marketplace: 'ajio',
          account_id: 'default',
          display_name: 'Reliance Retail (AJIO)',
          seller_id: null,
          portal_url: 'https://supplier.ajio.com/',
          logo_url: 'https://cdn.brandfetch.io/idr5xgDFc2/w/128/h/128/fallback/lettermark/icon.webp?c=1ax1793177490710idZyD0yYjDeHmQHVu1',
        },
        {
          marketplace: 'meesho',
          account_id: 'default',
          display_name: 'Meesho',
          seller_id: null,
          portal_url: 'https://supplier.meesho.com/',
          logo_url: 'https://cdn.brandfetch.io/idyeTDctmi/w/128/h/128/fallback/lettermark/icon.webp?c=1ax1793177498057idZyD0yYjDdWnJrl50',
        },
        {
          marketplace: 'cocoblu',
          account_id: 'default',
          display_name: 'Cocoblu Retails',
          seller_id: null,
          portal_url: 'https://cocoblu.biz/',
          logo_url: 'https://cdn.brandfetch.io/iduQ6iAglk/w/128/h/128/fallback/lettermark/icon.webp?c=1ax1793177520125idZyD0yYjDnFplzDd_',
        },
        {
          marketplace: 'shopify',
          account_id: 'default',
          display_name: 'Shopify',
          seller_id: null,
          portal_url: 'https://admin.shopify.com/',
          logo_url: 'https://cdn.brandfetch.io/idAgPm7IvG/w/128/h/128/fallback/lettermark/icon.webp?c=1ax1793177511905idZyD0yYjDkUgFPWU1',
        },
      ];

      for (const acc of SEED_ACCOUNTS) {
        await db.query(
          `INSERT INTO marketplace_accounts (marketplace, account_id, display_name, seller_id, portal_url, logo_url, is_active)
           VALUES ($1, $2, $3, $4, $5, $6, true)
           ON CONFLICT (marketplace, account_id)
           DO UPDATE SET
             display_name = COALESCE(marketplace_accounts.display_name, EXCLUDED.display_name),
             seller_id = COALESCE(marketplace_accounts.seller_id, EXCLUDED.seller_id),
             portal_url = COALESCE(marketplace_accounts.portal_url, EXCLUDED.portal_url),
             logo_url = COALESCE(marketplace_accounts.logo_url, EXCLUDED.logo_url),
             is_active = true`,
          [acc.marketplace, acc.account_id, acc.display_name, acc.seller_id, acc.portal_url, acc.logo_url]
        );
      }

      // Ensure legacy myntra default account is inactive to maintain strict VB & EJ separation
      await db.query(`
        UPDATE marketplace_accounts
        SET is_active = false
        WHERE marketplace = 'myntra' AND account_id = 'default'
      `);

      await db.query(
        `INSERT INTO schema_version (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
        [MARKETPLACE_CREDENTIALS_SCHEMA_VERSION],
      );
      console.log(`[db] Schema ${MARKETPLACE_CREDENTIALS_SCHEMA_VERSION} applied.`);
    }

    // Always run re-encryption migration independently of DDL schema versioning,
    // ensuring already-versioned databases also upgrade credentials on startup or key rotation.
    await reencryptMarketplaceCredentials(db);
    console.log(`[db] Schema ${MARKETPLACE_CREDENTIALS_SCHEMA_VERSION} applied.`);
  } catch (err) {
    console.warn('[db] ensureMarketplaceCredentialsSchema failed:', err.message);
  }
}

/**
 * Rate Card Worker & Distributed Job Execution Schema.
 * Sets up workers registry, central worker_jobs queue, lease tracking indexes,
 * and fixes unique period constraints on rc_* tables.
 */
// Amazon SP-API sync tables (versioned, no CURRENT_SCHEMA_VERSION bump). Runs on
// both startup paths; a failure leaves the sync disabled, never the app down.
export async function ensureAmazonSpApiSchema(pool) {
  const result = await runAmazonSpApiMigration(pool, runVersionedMigration);
  if (result === false) console.error('[db] 2026.12.amazon-spapi-1 is pending; the Amazon SP-API sync stays unavailable until it applies on a later start.');
  setFeatureReadiness('amazon-sync', result !== false, 'Amazon SP-API sync tables are being prepared; try again after the next start.');
  // A data fix that is independent of the sync tables: a failure is logged and retried on the next start, it never disables the sync.
  await runAmazonReturnsDateMigration(pool, runVersionedMigration);
  await runAmazonOrderItemIdentityMigration(pool, runVersionedMigration);
  await runAmazonRateCardMigration(pool, runVersionedMigration);
  await runAmazonFeeWaiverMigration(pool, runVersionedMigration);
  return result !== false;
}

// OMSGuru catalogue and sync run log. The partial unique index allows one running row, so two runs can never overlap.
export async function ensureOmsguruSchema(pool) {
  const ready = await runVersionedMigration(pool, OMSGURU_SCHEMA_VERSION, async client => {
    await client.query(`CREATE TABLE IF NOT EXISTS omsguru_sync_runs (
      id             SERIAL PRIMARY KEY,
      trigger        TEXT NOT NULL,
      mode           TEXT NOT NULL DEFAULT 'new' CHECK (mode IN ('new', 'full')),
      status         TEXT NOT NULL CHECK (status IN ('running', 'ok', 'error')),
      started_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      heartbeat_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      finished_at    TIMESTAMPTZ,
      summary        JSONB,
      needs_category JSONB,
      conflicts      JSONB,
      error_msg      TEXT
    )`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS omsguru_sync_runs_one_running ON omsguru_sync_runs (status) WHERE status = 'running'`);
    await client.query(`CREATE TABLE IF NOT EXISTS omsguru_skus (
      oms_sku_id BIGINT PRIMARY KEY,
      sku_code   TEXT NOT NULL,
      name       TEXT,
      size       TEXT
    )`);
    // One row per channel listing, as OMSGuru holds it. row_id is OMSGuru's record id, the cursor of the next run.
    await client.query(`CREATE TABLE IF NOT EXISTS omsguru_listings (
      row_id        BIGINT PRIMARY KEY,
      channel_id    BIGINT NOT NULL,
      channel_name  TEXT NOT NULL,
      account_name  TEXT NOT NULL,
      marketplace   TEXT NOT NULL,
      listing_id    TEXT NOT NULL,
      seller_sku    TEXT NOT NULL,
      oms_sku_id    BIGINT,
      title         TEXT,
      retail_price  NUMERIC(14,2),
      image_url     TEXT,
      first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await client.query('CREATE INDEX IF NOT EXISTS omsguru_listings_channel ON omsguru_listings (channel_id, row_id)');
    await client.query('CREATE INDEX IF NOT EXISTS omsguru_listings_sku ON omsguru_listings (marketplace, seller_sku)');
  });
  setFeatureReadiness('omsguru-sync', ready, 'The OMSGuru sync table is being prepared; try again after the next start.');
  return ready;
}

async function ensureApiKeysSchema(pool) {
  const ready = await runVersionedMigration(pool, API_KEYS_SCHEMA_VERSION, applyApiKeysSchema)
    && await runVersionedMigration(pool, API_KEY_LIMITS_SCHEMA_VERSION, applyApiKeyLimitsSchema);
  setFeatureReadiness('api-keys', ready, 'API keys are being prepared; try again after the next start.');
}

/** One-time rollup backfill, started once the API is ready. A failure is logged and retried on the next start. */
export async function finishAmazonRefundFeeBackfill(pool) {
  if (await runAmazonRefundFeeBackfill(pool, runVersionedMigration)) invalidateAmazonReconciliationCache();
}

/**
 * Recompute the settlement totals once, with Amazon and Myntra fee reversals netted. It reads the whole ledger, so
 * it runs after the API is ready, never inside initDb; a failure is retried on the next start.
 */
export async function finishReversalNettingRebuild(pool) {
  await runVersionedMigration(pool, REVERSAL_NETTING_SCHEMA_VERSION, async client => {
    await client.query('SET LOCAL statement_timeout = 0');
    await refreshOrderSettlementTotals(client);
  }, { lockTimeout: '60s' });
}

export async function ensureRateCardWorkerSchema(pool) {
  const mig1 = await runVersionedMigration(pool, RATE_CARD_WORKER_SCHEMA_VERSION, async client => {
    // 1. Workers registry table
    await client.query(`
      CREATE TABLE IF NOT EXISTS workers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        version TEXT NOT NULL,
        platform TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'online',
        last_heartbeat TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        capabilities JSONB NOT NULL DEFAULT '[]'::jsonb,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS worker_jobs (
        id BIGSERIAL PRIMARY KEY,
        idempotency_key TEXT UNIQUE,
        marketplace TEXT NOT NULL,
        seller_account TEXT NOT NULL DEFAULT 'default',
        job_type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        priority INT NOT NULL DEFAULT 0,
        lease_worker_id TEXT REFERENCES workers(id) ON DELETE SET NULL,
        lease_expires_at TIMESTAMPTZ,
        progress_pct INT NOT NULL DEFAULT 0,
        progress_message TEXT,
        attempts INT NOT NULL DEFAULT 0,
        max_attempts INT NOT NULL DEFAULT 3,
        parameters JSONB NOT NULL DEFAULT '{}'::jsonb,
        results JSONB,
        diff_summary JSONB,
        error_code TEXT,
        error_message TEXT,
        created_by TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        completed_at TIMESTAMPTZ
      );

      CREATE INDEX IF NOT EXISTS ix_worker_jobs_claim 
        ON worker_jobs (status, priority DESC, created_at ASC) 
        WHERE status = 'queued';

      CREATE INDEX IF NOT EXISTS ix_worker_jobs_lease 
        ON worker_jobs (lease_worker_id, lease_expires_at) 
        WHERE status IN ('claimed', 'running');

      CREATE INDEX IF NOT EXISTS ix_worker_jobs_lookup 
        ON worker_jobs (marketplace, seller_account, status, created_at DESC);

      CREATE INDEX IF NOT EXISTS ix_workers_heartbeat 
        ON workers (status, last_heartbeat DESC);

      CREATE UNIQUE INDEX IF NOT EXISTS rc_fixed_fee_uniq_period 
        ON rc_fixed_fee (marketplace, seller_account, category, COALESCE(fulfilment_type, ''), start_date, COALESCE(end_date, '9999-12-31'::date), price_min, price_max);

      CREATE UNIQUE INDEX IF NOT EXISTS rc_collection_fee_uniq_period 
        ON rc_collection_fee (marketplace, seller_account, category, COALESCE(fulfilment_type, ''), start_date, COALESCE(end_date, '9999-12-31'::date), price_min, price_max);

      CREATE UNIQUE INDEX IF NOT EXISTS rc_pick_pack_uniq_period 
        ON rc_pick_pack (marketplace, seller_account, category, COALESCE(fulfilment_type, ''), start_date, COALESCE(end_date, '9999-12-31'::date), price_min, price_max);
    `);
  }, { lockTimeout: '5s' });

  // A failed rate-card migration (a 5 s lock timeout against tables the
  // desktop worker is writing, or duplicate periods on a restored database)
  // used to throw here and keep EVERY /api route at 503, retrying every 5 s.
  // runVersionedMigration already rolled it back and retries it on the next
  // start (like the SOR migrations); only the rate-card worker features wait.
  if (mig1 === false) {
    console.error(`[db] ${RATE_CARD_WORKER_SCHEMA_VERSION} is pending; rate-card worker features stay unavailable until it applies on a later start.`);
  }

  const mig2 = await runVersionedMigration(pool, '2026.10.ratecard-worker-jobs-2', async (tx) => {
    await tx.query(`
      -- Clean up pre-existing duplicate active rows keeping the newest ID before creating unique indexes
      DELETE FROM rc_fixed_fee a USING rc_fixed_fee b
      WHERE a.id < b.id
        AND a.marketplace = b.marketplace
        AND a.seller_account = b.seller_account
        AND a.category = b.category
        AND COALESCE(a.fulfilment_type, '') = COALESCE(b.fulfilment_type, '')
        AND a.start_date = b.start_date
        AND a.price_min = b.price_min
        AND a.price_max = b.price_max
        AND a.end_date IS NULL AND b.end_date IS NULL;

      CREATE UNIQUE INDEX IF NOT EXISTS rc_fixed_fee_uniq_active 
        ON rc_fixed_fee (marketplace, seller_account, category, COALESCE(fulfilment_type, ''), start_date, price_min, price_max) 
        WHERE end_date IS NULL;

      DELETE FROM rc_collection_fee a USING rc_collection_fee b
      WHERE a.id < b.id
        AND a.marketplace = b.marketplace
        AND a.seller_account = b.seller_account
        AND a.category = b.category
        AND COALESCE(a.fulfilment_type, '') = COALESCE(b.fulfilment_type, '')
        AND a.start_date = b.start_date
        AND a.price_min = b.price_min
        AND a.price_max = b.price_max
        AND a.end_date IS NULL AND b.end_date IS NULL;

      CREATE UNIQUE INDEX IF NOT EXISTS rc_collection_fee_uniq_active 
        ON rc_collection_fee (marketplace, seller_account, category, COALESCE(fulfilment_type, ''), start_date, price_min, price_max) 
        WHERE end_date IS NULL;

      DELETE FROM rc_commission a USING rc_commission b
      WHERE a.id < b.id
        AND a.marketplace = b.marketplace
        AND a.seller_account = b.seller_account
        AND a.category = b.category
        AND COALESCE(a.brand_name, '') = COALESCE(b.brand_name, '')
        AND a.start_date = b.start_date
        AND a.price_min = b.price_min
        AND a.price_max = b.price_max
        AND a.end_date IS NULL AND b.end_date IS NULL;

      CREATE UNIQUE INDEX IF NOT EXISTS rc_commission_uniq_active 
        ON rc_commission (marketplace, seller_account, category, COALESCE(brand_name, ''), start_date, price_min, price_max) 
        WHERE end_date IS NULL;

      DELETE FROM rc_pick_pack a USING rc_pick_pack b
      WHERE a.id < b.id
        AND a.marketplace = b.marketplace
        AND a.seller_account = b.seller_account
        AND a.category = b.category
        AND COALESCE(a.fulfilment_type, '') = COALESCE(b.fulfilment_type, '')
        AND a.start_date = b.start_date
        AND a.price_min = b.price_min
        AND a.price_max = b.price_max
        AND a.end_date IS NULL AND b.end_date IS NULL;

      CREATE UNIQUE INDEX IF NOT EXISTS rc_pick_pack_uniq_active 
        ON rc_pick_pack (marketplace, seller_account, category, COALESCE(fulfilment_type, ''), start_date, price_min, price_max) 
        WHERE end_date IS NULL;
    `);
  }, { lockTimeout: '5s' });

  // Dimensional columns + portal-active indexes required by the publish
  // readiness gate (rateCardPublisher.js). Runs after the jobs-1/jobs-2
  // migrations above; each versioned unit is independent and idempotent.
  const mig3 = await runRateCardDimensionalMigration(pool, runVersionedMigration);
  if (mig3 === false) {
    console.error('[db] 2026.10.ratecard-worker-jobs-3 is pending; rate-card publishing stays unavailable until it applies on a later start.');
  }
  const migIdentityKeys = await runRateCardIdentityKeyMigration(pool, runVersionedMigration);
  if (migIdentityKeys === false) {
    console.error('[db] 2026.12.rc-identity-keys-1 is pending; rate-card publishing stays unavailable until it applies on a later start.');
  }
  const migShopsyLegacy = await runRateCardShopsyLegacyMigration(pool, runVersionedMigration);
  if (migShopsyLegacy === false) {
    // The channel migration moves flipkart-keyed Shopsy rows to 'shopsy'; running it
    // before the legacy close would hide the rows the legacy migration still has to
    // close (overlapping identities then block publication). It runs on a later start.
    console.error('[db] 2026.12.rc-shopsy-legacy-1 is pending; Shopsy rows still keyed under flipkart stay open until it applies on a later start.');
  } else {
    const migShopsyChannel = await runShopsyChannelMigration(pool, runVersionedMigration);
    if (migShopsyChannel === false) {
      console.error('[db] 2026.12.shopsy-channel-1 is pending; Shopsy rates stay under flipkart until it applies on a later start.');
    }
  }

  const mig4 = await runVersionedMigration(pool, '2026.11.ratecard-extractions-1', async (tx) => {
    await tx.query(`
      CREATE TABLE IF NOT EXISTS rate_card_extractions (
        id                  BIGSERIAL PRIMARY KEY,
        marketplace         TEXT NOT NULL DEFAULT 'flipkart',
        seller_account      TEXT NOT NULL DEFAULT 'default',
        extraction_date     DATE NOT NULL,
        extracted_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        status              TEXT NOT NULL DEFAULT 'staged',
        source              TEXT NOT NULL DEFAULT 'desktop_worker',
        rate_cards          JSONB NOT NULL DEFAULT '[]'::jsonb,
        parameters_summary  JSONB NOT NULL DEFAULT '{}'::jsonb,
        dual_comparison     JSONB NOT NULL DEFAULT '{}'::jsonb,
        anomalies           JSONB NOT NULL DEFAULT '[]'::jsonb,
        version_id          BIGINT,
        error_message       TEXT,
        created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT ck_rate_card_extraction_status CHECK (status IN ('staged','validated','anomalies_detected','published','failed','incomplete'))
      );

      CREATE INDEX IF NOT EXISTS ix_rate_card_extractions_mp_acc_date 
        ON rate_card_extractions(marketplace, seller_account, extraction_date DESC, id DESC);
    `);
  }, { lockTimeout: '5s' });
  if (mig4 === false) {
    console.error('[db] 2026.11.ratecard-extractions-1 is pending; rate-card extraction history stays unavailable until it applies on a later start.');
  }

  if (mig2 === false) {
    console.error('[db] 2026.10.ratecard-worker-jobs-2 is pending; it will be retried on the next start.');
  }

  const mig5 = await runRateCardMonitoringMigration(pool, runVersionedMigration);
  if (mig5 === false) {
    console.error('[db] 2026.12.ratecard-monitoring-1 is pending; alert dedupe/retry and extraction idempotency stay unavailable until it applies on a later start.');
  }

  const mig6 = await runFeeSignalsMigration(pool, runVersionedMigration);
  if (mig6 === false) {
    console.error('[db] 2026.12.fee-signals-1 is pending; new-fee signals are not recorded until it applies on a later start.');
  }

  // Its own readiness: a pending agent migration must not take the worker routes down.
  setFeatureReadiness('desktop-agent', (await runDesktopAgentMigration(pool, runVersionedMigration)) !== false,
    'Desktop agent monitoring is being set up (a database migration is pending); it is retried on the next start.');

  return mig1 !== false && mig2 !== false && mig3 !== false && mig4 !== false && mig5 !== false && mig6 !== false;
}

/**
 * Replace a startup-owned view only when its definition changed. DROP VIEW
 * and CREATE OR REPLACE VIEW take an ACCESS EXCLUSIVE lock on the view, which
 * queues every dashboard query behind any report already reading it; on a
 * normal restart the definition is unchanged and no lock is taken at all.
 *
 * The candidate is compiled as a session-private temp view so PostgreSQL's own
 * pg_get_viewdef() normalizes both sides. `replaceSql` is sent as one
 * multi-statement query, which PostgreSQL runs as a single implicit
 * transaction: readers never see the view missing, and a failed CREATE keeps
 * the previous definition. Returns whether the view was replaced.
 */
export async function replaceViewIfChanged(db, name, selectSql, replaceSql) {
  const probe = `${name}_definition_probe`;
  let unchanged = false;
  try {
    await db.query(`DROP VIEW IF EXISTS pg_temp.${probe}; CREATE TEMP VIEW ${probe} AS ${selectSql}`);
    const { rows } = await db.query(
      `SELECT pg_get_viewdef(to_regclass($1)) = pg_get_viewdef(to_regclass($2)) AS unchanged`,
      [name, `pg_temp.${probe}`],
    );
    unchanged = rows[0]?.unchanged === true;
  } catch {
    // A definition that cannot compile yet: the replacement below reports it.
  } finally {
    await db.query(`DROP VIEW IF EXISTS pg_temp.${probe}`).catch(() => {});
  }
  if (unchanged) return false;
  await db.query(replaceSql);
  return true;
}

/**
 * Bridges physical Amazon return rows to one reporting row per order item.
 * Every LPN/RMA event remains intact in `returns`; this view deliberately
 * selects the newest event only so joins cannot multiply order revenue.
 */
async function ensureOrderReturnsView(pool) {
  const select = `
      SELECT 
          id, return_id, order_item_id, fulfilment_type, return_requested_date, 
          return_approval_date, return_status, return_reason, return_sub_reason, 
          return_type, return_result, return_expectation, reverse_logistics_tracking_id, 
          sku, fsn, product_title, quantity, return_completion_type, primary_pv_output, 
          detailed_pv_output, final_condition, return_cancellation_reason, marketplace, seller_account,
          uploaded_at, return_date, is_received, received_date, fnsku, order_id, 
          composite_key, shipment_id, carrier, forward_tracking_id, days_in_transit, 
          days_since_return_complete, returned_with_otp, customer_comment, 
          license_plate_number, rma_id, disposition, warehouse_id, return_date_time, 
          units, asin, tech_visit_sla, tech_visit_by_date, tech_visit_completion_datetime, 
          tech_visit_completion_breach, return_completion_sla, return_complete_by_date, 
          return_completion_date, return_completion_breach, return_cancellation_date
      FROM returns
      WHERE marketplace != 'amazon'
      UNION ALL
      SELECT * FROM (
        SELECT DISTINCT ON (o.order_item_id)
            r.id, r.return_id, o.order_item_id as mapped_order_item_id, r.fulfilment_type, r.return_requested_date, 
            r.return_approval_date, r.return_status, r.return_reason, r.return_sub_reason, 
            r.return_type, r.return_result, r.return_expectation, r.reverse_logistics_tracking_id, 
            r.sku, r.fsn, r.product_title, 
            SUM(r.quantity) OVER (PARTITION BY o.order_item_id)::int AS quantity, 
            r.return_completion_type, r.primary_pv_output, 
            r.detailed_pv_output, r.final_condition, r.return_cancellation_reason, r.marketplace, o.seller_account,
            r.uploaded_at, r.return_date, r.is_received, r.received_date, r.fnsku, r.order_id, 
            r.composite_key, r.shipment_id, r.carrier, r.forward_tracking_id, r.days_in_transit, 
            r.days_since_return_complete, r.returned_with_otp, r.customer_comment, 
            r.license_plate_number, r.rma_id, r.disposition, r.warehouse_id, r.return_date_time, 
            r.units, r.asin, r.tech_visit_sla, r.tech_visit_by_date, r.tech_visit_completion_datetime, 
            r.tech_visit_completion_breach, r.return_completion_sla, r.return_complete_by_date, 
            r.return_completion_date, r.return_completion_breach, r.return_cancellation_date
        FROM returns r
        JOIN orders o ON o.order_id = r.order_id AND o.sku = r.sku AND o.marketplace = 'amazon'
        WHERE r.marketplace = 'amazon'
        ORDER BY o.order_item_id, ${latestAmazonReturnSql('r')}
      ) amazon_returns`;
  // Replaced in place when only the query changed. When the columns did, both views are dropped first
  // (order_items_summary selects from this one and is recreated at the end of applyVersionedSchema).
  const create = `CREATE OR REPLACE VIEW order_returns AS${select};`;
  try {
    const replaced = await replaceViewIfChanged(pool, 'order_returns', select, create)
      .catch(error => {
        // 42P16: the columns differ. Anything else (a lock timeout) keeps the current view and is retried next start.
        if (error.code !== '42P16') throw error;
        return replaceViewIfChanged(pool, 'order_returns', select,
          `DROP VIEW IF EXISTS order_items_summary; DROP VIEW IF EXISTS order_returns; ${create}`);
      });
    console.log(replaced ? '[db] order_returns view ensured' : '[db] order_returns view unchanged');
  } catch (e) {
    console.warn('[db] order_returns view:', e.message);
  }
}

/** Keep unified_settlements in sync on every boot so mp_other_fee etc. cannot drift. */
async function ensureUnifiedSettlementsView(pool) {
  const select = `
SELECT
    neft_id, neft_type, payment_date,
    COALESCE(bank_settlement, 0) AS bank_settlement,
    input_gst_tcs, income_tax_credits, order_id, order_item_id,
    COALESCE(sale_amount, 0) AS sale_amount,
    COALESCE(total_offer_amount, 0) AS total_offer_amount,
    COALESCE(my_share, 0) AS my_share,
    COALESCE(customer_addons, 0) AS customer_addons,
    COALESCE(marketplace_fee, 0) AS marketplace_fee,
    COALESCE(taxes, 0) AS taxes,
    COALESCE(offer_adjustments, 0) AS offer_adjustments,
    COALESCE(protection_fund, 0) AS protection_fund,
    COALESCE(refund, 0) AS refund,
    tier, commission_rate,
    COALESCE(commission, 0) AS commission,
    COALESCE(fixed_fee, 0) AS fixed_fee,
    COALESCE(collection_fee, 0) AS collection_fee,
    COALESCE(pick_pack_fee, 0) AS pick_pack_fee,
    COALESCE(shipping_fee, 0) AS shipping_fee,
    COALESCE(reverse_shipping, 0) AS reverse_shipping,
    COALESCE(no_cost_emi_fee, 0) AS no_cost_emi_fee,
    installation_fee, tech_visit_fee, uninstallation_fee,
    COALESCE(customer_addon_recovery, 0) AS customer_addon_recovery,
    COALESCE(franchise_fee, 0) AS franchise_fee,
    COALESCE(shopsy_marketing_fee, 0) AS shopsy_marketing_fee,
    COALESCE(cancellation_fee, 0) AS cancellation_fee,
    COALESCE(tcs, 0) AS tcs,
    COALESCE(tds, 0) AS tds,
    COALESCE(gst_on_mp_fees, 0) AS gst_on_mp_fees,
    0::numeric AS mp_other_fee,
    offer_amount_discount_mp, item_gst_rate, discount_mp_fees, gst_on_discount,
    total_discount_mp_fee, offer_adjustment_detail, dead_weight, dimensions,
    volumetric_weight, chargeable_weight_source, chargeable_weight_type,
    chargeable_weight_slab, shipping_zone, order_date, dispatch_date,
    fulfilment_type, seller_sku, quantity, product_sub_category, additional_info,
    return_type, shopsy_order, item_return_status, invoice_id, invoice_date,
    'flipkart'::text AS marketplace, uploaded_at,
    spf_received, spf_received_date, spf_received_amount, spf_received_neft_id,
    -- Appended last (CREATE OR REPLACE VIEW may only add trailing columns).
    -- Myntra's two accounts share marketplace = 'myntra'; reports filtering
    -- on myntra_vb / myntra_ej need this to find their rows at all.
    'default'::text AS seller_account
FROM fk_settlement_orders
UNION ALL
${amazonReportingRollupUnifiedSelect()}
UNION ALL
${myntraInvoicesUnifiedSelect()}
UNION ALL
${meeshoSettlementUnifiedSelect()}
`;
  try {
    const replaced = await replaceViewIfChanged(pool, 'unified_settlements', select, `CREATE OR REPLACE VIEW unified_settlements AS${select}`);
    console.log(replaced ? '[db] unified_settlements view ensured (with mp_other_fee)' : '[db] unified_settlements view unchanged');
  } catch (e) {
    console.warn('[db] unified_settlements view:', e.message);
  }
}

/**
 * Unified order_items_summary view — one row per order item with its full
 * lifecycle: order metadata, return status, settlement totals, COGS, and
 * VB Export master SKU/category mapping. Mirrors the OMS Guru "one row =
 * full order lifecycle" model using our own existing identifiers.
 */
async function ensureOrderItemsSummaryView(pool) {
  const select = `
SELECT
  o.order_id,
  o.order_item_id,
  o.marketplace,
  COALESCE(o.seller_account, 'default') AS seller_account,
  o.order_date,
  o.orders_status,
  o.return_type,
  o.fulfilment_type,
  o.selling_channel,
  o.sku,
  o.fsn,
  o.qty,
  o.final_invoice_amount,
  o.delivery_state,
  o.shipping_zone,
  -- VB Export master mapping
  o.vb_export_sku,
  o.vb_export_category,
  COALESCE(vsm.category, sm_all.category, sm_mp.category, NULLIF(o.vb_export_category, ''), NULLIF(o.category, ''), 'Uncategorized') AS canonical_category,
  -- Same COGS resolution as Profit & Loss (COGS_UNIT_SQL + COGS_JOINS).
  ${COGS_UNIT_SQL} AS cogs_per_unit,
  ${COGS_TOTAL_SQL} AS cogs_total,
  -- Master tables store the slab as NUMERIC, orders as TEXT. Mixing them in
  -- one COALESCE is a type error that made this CREATE fail on every boot.
  COALESCE(vsm.weight_slab::text, sm_all.weight_slab::text, sm_mp.weight_slab::text, NULLIF(o.weight_slab, '')) AS weight_slab,
  -- Return data (via order_returns view which normalizes Amazon returns)
  ret.return_id,
  ret.return_status,
  ret.return_reason,
  ret.return_sub_reason,
  ret.return_type AS return_type_detail,
  ret.return_date,
  ret.quantity AS return_quantity,
  ret.is_received AS return_received,
  ret.received_date AS return_received_date,
  -- Settlement totals
  s.net_bank,
  s.refund_amount,
  s.payment_date AS settlement_date,
  s.commission,
  s.fixed_fee,
  s.collection_fee,
  s.pick_pack_fee,
  s.shipping_fee,
  s.reverse_shipping,
  s.franchise_fee,
  s.tcs,
  s.tds,
  s.gst_on_mp_fees,
  -- Same definition as Profit & Loss gross profit: Net Bank Receipt
  -- (NET_CASH_SQL: refunds deducted for Myntra only) - COGS. Bank received is
  -- already net of marketplace fees, so fees are not subtracted again.
  ${NET_CASH_SQL} - ${COGS_TOTAL_SQL} AS net_profit,
  o.uploaded_at
FROM orders o
LEFT JOIN order_returns ret ON ${sameOrderSql('ret')}
LEFT JOIN ${ORDER_SETTLEMENT_TOTALS_TABLE} s ON ${orderTotalsSql('s')}
${COGS_JOINS}`;
  // DROP first: CREATE OR REPLACE cannot change a column's type (weight_slab
  // once did). Both statements go in one query, i.e. one transaction, so the
  // view never disappears for readers and a failed CREATE keeps the old one.
  const sql = `DROP VIEW IF EXISTS order_items_summary;
CREATE OR REPLACE VIEW order_items_summary AS${select}`;
  try {
    const replaced = await replaceViewIfChanged(pool, 'order_items_summary', select, sql);
    console.log(replaced ? '[db] order_items_summary view ensured' : '[db] order_items_summary view unchanged');
  } catch (e) {
    console.warn('[db] order_items_summary view:', e.message);
  }
}
