/**
 * Meesho native import schema (`2026.12.meesho-native-1`).
 *
 * Tables, keys and purpose: docs/MEESHO_RECONCILIATION.md section 2. Additive,
 * idempotent and self-versioned (no CURRENT_SCHEMA_VERSION bump); applied by
 * `ensureMeeshoSchema()` in ./initDb.js on both startup paths and, inside an
 * isolated schema, by `ensureMeeshoSchemaOn()` in tests.
 *
 * Rules the DDL enforces: money is NUMERIC(20,8) signed as exported and
 * percentages NUMERIC(12,6); a NULL money cell means "absent" and is never
 * the same as 0; every natural-key column is NOT NULL, because a NULL in a
 * UNIQUE key silently stops the key from de-duplicating a re-upload.
 */
export const MEESHO_SCHEMA_VERSION = '2026.12.meesho-native-1';
// upload_log.id is wider than INT on the live database; storing that id in an INT column fails the job after a successful import.
export const MEESHO_UPLOAD_LOG_ID_VERSION = '2026.12.meesho-upload-log-id-1';

const MONEY = 'NUMERIC(20,8)';
const PCT = 'NUMERIC(12,6)';

// Payment fee / adjustment fields (sheet columns R..AN minus the two percentages), in sheet order.
// Shared by the posting table and its per-suborder signed sums so the two cannot drift.
export const MEESHO_PAYMENT_AMOUNT_COLUMNS = Object.freeze([
  'revenue_fixed_fee', 'revenue_warehousing_fee', 'return_premium', 'return_premium_reversal',
  'commission_fee', 'gold_platform_fee', 'mall_platform_fee',
  'deduction_fixed_fee', 'deduction_warehousing_fee', 'return_shipping_charge',
  'gst_compensation_prp_shipping', 'shipping_charge',
  'other_support_service_charge', 'waiver', 'net_other_support_service_charge',
  'gst_on_net_support_service_charge', 'tcs', 'tds', 'compensation', 'claims', 'recovery',
]);
const amountColumns = MEESHO_PAYMENT_AMOUNT_COLUMNS.map(name => `${name} ${MONEY}`).join(',\n        ');

// Audit tail shared by every table that stores source rows.
const SOURCE_TAIL = `
        row_fingerprint TEXT NOT NULL,
        revision        INT NOT NULL DEFAULT 0,
        source_job      UUID,
        source_row      INT,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()`;

const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS meesho_suborders (
        seller_account  TEXT NOT NULL DEFAULT 'default',
        suborder_no     TEXT NOT NULL,
        parent_order_id TEXT,
        has_order       BOOLEAN NOT NULL DEFAULT false,
        has_return      BOOLEAN NOT NULL DEFAULT false,
        has_payment     BOOLEAN NOT NULL DEFAULT false,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (seller_account, suborder_no),
        CONSTRAINT ck_meesho_suborders_ids CHECK (btrim(seller_account) <> '' AND btrim(suborder_no) <> '')
      )`,
  `CREATE INDEX IF NOT EXISTS ix_meesho_suborders_parent ON meesho_suborders (seller_account, parent_order_id)`,

  `CREATE TABLE IF NOT EXISTS meesho_import_jobs (
        job_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        seller_account TEXT NOT NULL DEFAULT 'default',
        dataset        TEXT NOT NULL,
        file_name      TEXT,
        file_size      BIGINT,
        file_sha256    TEXT NOT NULL,
        parser_version TEXT,
        uploaded_by    TEXT,
        options        JSONB NOT NULL DEFAULT '{}'::jsonb,
        status         TEXT NOT NULL DEFAULT 'queued',
        stage          TEXT DEFAULT 'queued',
        sheet          TEXT,
        rows_done      BIGINT NOT NULL DEFAULT 0,
        rows_total     BIGINT,
        percent        INT NOT NULL DEFAULT 0,
        message        TEXT,
        sheets         JSONB DEFAULT '{}'::jsonb,
        result         JSONB,
        warnings       JSONB DEFAULT '[]'::jsonb,
        period_start   DATE,
        period_end     DATE,
        upload_log_id  BIGINT,
        attempts       INT NOT NULL DEFAULT 0,
        duplicate_of   UUID REFERENCES meesho_import_jobs (job_id) ON DELETE SET NULL,
        created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        started_at     TIMESTAMPTZ,
        finished_at    TIMESTAMPTZ,
        heartbeat_at   TIMESTAMPTZ,
        CONSTRAINT ck_meesho_import_jobs_dataset CHECK (dataset IN ('orders','returns','payment')),
        CONSTRAINT ck_meesho_import_jobs_status CHECK (status IN ('queued','processing','done','partial','failed','interrupted')),
        CONSTRAINT ck_meesho_import_jobs_percent CHECK (percent BETWEEN 0 AND 100)
      )`,
  // One live job per (account, dataset, file): the second identical upload is refused, a finished one may be re-run.
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_meesho_import_jobs_active
        ON meesho_import_jobs (seller_account, dataset, file_sha256) WHERE status IN ('queued','processing')`,
  `CREATE INDEX IF NOT EXISTS ix_meesho_import_jobs_recent
        ON meesho_import_jobs (seller_account, dataset, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS meesho_import_files (
        job_id     UUID PRIMARY KEY REFERENCES meesho_import_jobs (job_id) ON DELETE CASCADE,
        content    BYTEA NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        expires_at TIMESTAMPTZ
      )`,

  `CREATE TABLE IF NOT EXISTS meesho_import_rejects (
        id         BIGSERIAL PRIMARY KEY,
        job_id     UUID NOT NULL REFERENCES meesho_import_jobs (job_id) ON DELETE CASCADE,
        sheet      TEXT,
        row_no     INT,
        kind       TEXT NOT NULL,
        reason     TEXT,
        raw        JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        expires_at TIMESTAMPTZ,
        CONSTRAINT ck_meesho_import_rejects_kind CHECK (kind IN ('rejected','conflict','quarantine'))
      )`,
  `CREATE INDEX IF NOT EXISTS ix_meesho_import_rejects_job ON meesho_import_rejects (job_id)`,

  `CREATE TABLE IF NOT EXISTS meesho_order_events (
        id                BIGSERIAL PRIMARY KEY,
        seller_account    TEXT NOT NULL DEFAULT 'default',
        suborder_no       TEXT NOT NULL,
        event_key         TEXT NOT NULL,
        credit_status_raw TEXT,
        credit_status     TEXT,
        event_date        DATE NOT NULL,
        catalog_id        TEXT,
        order_source_raw  TEXT,
        is_ad_order       BOOLEAN,
        state_raw         TEXT,
        product_name      TEXT,
        sku               TEXT,
        size              TEXT,
        quantity          INT CHECK (quantity > 0),
        listed_price      ${MONEY},
        discounted_price  ${MONEY},
        packet_id         TEXT,${SOURCE_TAIL},
        CONSTRAINT ux_meesho_order_events_key UNIQUE (seller_account, suborder_no, event_key),
        CONSTRAINT fk_meesho_order_events_suborder FOREIGN KEY (seller_account, suborder_no)
          REFERENCES meesho_suborders (seller_account, suborder_no) ON DELETE CASCADE
      )`,
  // (seller_account, suborder_no) lookups are served by the leading columns of ux_meesho_order_events_key.
  `CREATE INDEX IF NOT EXISTS ix_meesho_order_events_date ON meesho_order_events (seller_account, event_date)`,
  `CREATE INDEX IF NOT EXISTS ix_meesho_order_events_sku ON meesho_order_events (seller_account, sku)`,

  `CREATE TABLE IF NOT EXISTS meesho_return_events (
        id                     BIGSERIAL PRIMARY KEY,
        seller_account         TEXT NOT NULL DEFAULT 'default',
        suborder_no            TEXT NOT NULL,
        return_event_id        TEXT NOT NULL,
        source_serial          INT,
        product_title          TEXT,
        sku                    TEXT,
        variation              TEXT,
        meesho_pid             TEXT,
        category_raw           TEXT,
        returned_qty           INT CHECK (returned_qty > 0),
        order_number_raw       TEXT,
        order_number_cell_type TEXT,
        dispatch_date          DATE,
        return_created_date    DATE NOT NULL,
        return_type_raw        TEXT,
        return_type            TEXT,
        subtype_raw            TEXT,
        subtype                TEXT,
        expected_delivery_date DATE,
        courier                TEXT,
        awb_raw                TEXT,
        awb_cell_type          TEXT,
        awb_display            TEXT,
        tracking_url           TEXT,
        awb_link_candidate     TEXT,
        awb_confidence         TEXT,
        status_raw             TEXT,
        status                 TEXT,
        attempt_raw            TEXT,
        attempt                INT,
        return_price_type      TEXT,
        return_reason          TEXT,
        return_sub_reason      TEXT,${SOURCE_TAIL},
        CONSTRAINT ux_meesho_return_events_key UNIQUE (seller_account, suborder_no, return_event_id),
        CONSTRAINT ck_meesho_return_events_awb_confidence
          CHECK (awb_confidence IN ('exact','link_mismatch','imprecise_numeric','missing')),
        CONSTRAINT fk_meesho_return_events_suborder FOREIGN KEY (seller_account, suborder_no)
          REFERENCES meesho_suborders (seller_account, suborder_no) ON DELETE CASCADE
      )`,
  `CREATE INDEX IF NOT EXISTS ix_meesho_return_events_date ON meesho_return_events (seller_account, return_created_date)`,
  `CREATE INDEX IF NOT EXISTS ix_meesho_return_events_awb ON meesho_return_events (awb_raw)`,

  `CREATE TABLE IF NOT EXISTS meesho_transactions (
        seller_account TEXT NOT NULL DEFAULT 'default',
        transaction_id TEXT NOT NULL,
        payment_date   DATE NOT NULL,
        first_job      UUID,
        created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (seller_account, transaction_id),
        CONSTRAINT ux_meesho_transactions_date UNIQUE (seller_account, transaction_id, payment_date)
      )`,
  `CREATE INDEX IF NOT EXISTS ix_meesho_transactions_date ON meesho_transactions (seller_account, payment_date)`,

  // Field names follow docs/MEESHO_RECONCILIATION.md section 3 (sheet columns A..AQ); the duplicate sheet headers
  // ("Fixed Fee", "Warehousing fee") are told apart by group: revenue_* (R, S) vs deduction_* (Z, AA).
  `CREATE TABLE IF NOT EXISTS meesho_payment_postings (
        id                      BIGSERIAL PRIMARY KEY,
        seller_account          TEXT NOT NULL DEFAULT 'default',
        transaction_id          TEXT NOT NULL,
        suborder_no             TEXT NOT NULL,
        payment_date            DATE NOT NULL,
        order_datetime          TIMESTAMP,
        dispatch_date           DATE,
        product_name            TEXT,
        supplier_sku            TEXT,
        catalog_id              TEXT,
        order_source            TEXT,
        live_order_status       TEXT,
        product_gst_pct         ${PCT},
        listing_price_incl_tax  ${MONEY},
        quantity                INT,
        final_settlement_amount ${MONEY} NOT NULL,
        price_type              TEXT,
        sale_amount             ${MONEY},
        sale_return_amount      ${MONEY},
        commission_pct          ${PCT},
        tds_rate_pct            ${PCT},
        ${amountColumns},
        compensation_reason     TEXT,
        claims_reason           TEXT,
        recovery_reason         TEXT,
        calculated_settlement   ${MONEY},
        settlement_residual     ${MONEY},
        formula_version         TEXT,${SOURCE_TAIL},
        CONSTRAINT ux_meesho_payment_postings_key UNIQUE (seller_account, transaction_id, suborder_no),
        -- Carrying payment_date in the key makes a transaction's single payment date a database guarantee.
        CONSTRAINT fk_meesho_payment_postings_transaction FOREIGN KEY (seller_account, transaction_id, payment_date)
          REFERENCES meesho_transactions (seller_account, transaction_id, payment_date),
        CONSTRAINT fk_meesho_payment_postings_suborder FOREIGN KEY (seller_account, suborder_no)
          REFERENCES meesho_suborders (seller_account, suborder_no)
      )`,
  // (seller_account, transaction_id) lookups are served by the leading columns of ux_meesho_payment_postings_key.
  `CREATE INDEX IF NOT EXISTS ix_meesho_payment_postings_suborder ON meesho_payment_postings (seller_account, suborder_no)`,
  `CREATE INDEX IF NOT EXISTS ix_meesho_payment_postings_date ON meesho_payment_postings (seller_account, payment_date)`,
  `CREATE INDEX IF NOT EXISTS ix_meesho_payment_postings_sku ON meesho_payment_postings (seller_account, supplier_sku)`,

  `CREATE TABLE IF NOT EXISTS meesho_ads_cost (
        id                        BIGSERIAL PRIMARY KEY,
        seller_account            TEXT NOT NULL DEFAULT 'default',
        deduction_duration        TEXT NOT NULL,
        deduction_date            DATE NOT NULL,
        campaign_id               TEXT NOT NULL,
        duration_start            DATE,
        duration_end              DATE,
        ad_cost                   ${MONEY},
        credits_waivers_discounts ${MONEY},
        net_ad_cost               ${MONEY},
        gst                       ${MONEY},
        total_ads_cost            ${MONEY},${SOURCE_TAIL},
        CONSTRAINT ux_meesho_ads_cost_key UNIQUE (seller_account, deduction_duration, deduction_date, campaign_id)
      )`,

  `CREATE TABLE IF NOT EXISTS meesho_referral_payments (
        id                 BIGSERIAL PRIMARY KEY,
        seller_account     TEXT NOT NULL DEFAULT 'default',
        reward_id          TEXT NOT NULL,
        payment_date       DATE NOT NULL,
        store_name         TEXT,
        reason             TEXT,
        net_referral_amount ${MONEY},
        taxes_raw          TEXT,
        taxes              ${MONEY},${SOURCE_TAIL},
        CONSTRAINT ux_meesho_referral_payments_key UNIQUE (seller_account, reward_id, payment_date)
      )`,

  `CREATE TABLE IF NOT EXISTS meesho_compensation_recovery (
        id              BIGSERIAL PRIMARY KEY,
        seller_account  TEXT NOT NULL DEFAULT 'default',
        entry_date      DATE NOT NULL,
        program_name    TEXT NOT NULL,
        reason          TEXT,
        reason_hash     TEXT NOT NULL,
        amount_incl_gst ${MONEY},${SOURCE_TAIL},
        CONSTRAINT ux_meesho_compensation_recovery_key UNIQUE (seller_account, entry_date, program_name, reason_hash)
      )`,

  // Previous versions of a revised row: replay detection (a stale re-upload must not restore old values) + audit.
  `CREATE TABLE IF NOT EXISTS meesho_source_revisions (
        seller_account TEXT NOT NULL,
        entity         TEXT NOT NULL,
        entity_key     TEXT NOT NULL,
        fingerprint    TEXT NOT NULL,
        previous       JSONB,
        job_id         UUID,
        seen_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (seller_account, entity, entity_key, fingerprint)
      )`,

  // Read model, one row per suborder identity: order / return / payment facts aggregated independently, then joined.
  `CREATE TABLE IF NOT EXISTS meesho_suborder_rollup (
        seller_account            TEXT NOT NULL,
        suborder_no               TEXT NOT NULL,
        parent_order_id           TEXT,
        has_order                 BOOLEAN NOT NULL DEFAULT false,
        has_return                BOOLEAN NOT NULL DEFAULT false,
        has_payment               BOOLEAN NOT NULL DEFAULT false,
        order_event_count         INT NOT NULL DEFAULT 0,
        first_order_date          DATE,
        latest_event_date         DATE,
        latest_status             TEXT,
        status_conflict           BOOLEAN NOT NULL DEFAULT false,
        lifecycle_status          TEXT,
        original_qty              INT,
        original_size             TEXT,
        latest_size               TEXT,
        sku                       TEXT,
        product_name              TEXT,
        catalog_id                TEXT,
        state                     TEXT,
        is_ad_order               BOOLEAN,
        original_packet_id        TEXT,
        latest_packet_id          TEXT,
        original_listed_price     ${MONEY},
        original_discounted_price ${MONEY},
        supplier_order_value      ${MONEY},
        price_fallback            BOOLEAN NOT NULL DEFAULT false,
        order_ambiguous           BOOLEAN NOT NULL DEFAULT false,
        return_event_count        INT NOT NULL DEFAULT 0,
        customer_return_events    INT NOT NULL DEFAULT 0,
        rto_events                INT NOT NULL DEFAULT 0,
        first_return_date         DATE,
        latest_return_date        DATE,
        return_event_qty          INT,
        returned_units            INT,
        return_types              TEXT,
        return_subtypes           TEXT,
        latest_return_status      TEXT,
        posting_count             INT NOT NULL DEFAULT 0,
        transaction_count         INT NOT NULL DEFAULT 0,
        first_payment_date        DATE,
        last_payment_date         DATE,
        latest_live_status        TEXT,
        gross_credited_sale       ${MONEY},
        signed_return_sale        ${MONEY},
        net_credited_sale         ${MONEY},
        final_settlement          ${MONEY},
        calculated_settlement     ${MONEY},
        settlement_residual       ${MONEY},
        residual_postings         INT NOT NULL DEFAULT 0,
        ${amountColumns},
        settlement_class          TEXT NOT NULL DEFAULT 'none',
        linkage_status            TEXT,
        updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (seller_account, suborder_no),
        CONSTRAINT ck_meesho_suborder_rollup_class CHECK (settlement_class IN ('none','positive','negative','zero')),
        CONSTRAINT fk_meesho_suborder_rollup_suborder FOREIGN KEY (seller_account, suborder_no)
          REFERENCES meesho_suborders (seller_account, suborder_no) ON DELETE CASCADE
      )`,
  `CREATE INDEX IF NOT EXISTS ix_meesho_rollup_first_order ON meesho_suborder_rollup (seller_account, first_order_date)`,
  `CREATE INDEX IF NOT EXISTS ix_meesho_rollup_last_payment ON meesho_suborder_rollup (seller_account, last_payment_date)`,
  `CREATE INDEX IF NOT EXISTS ix_meesho_rollup_parent ON meesho_suborder_rollup (seller_account, parent_order_id)`,
  `CREATE INDEX IF NOT EXISTS ix_meesho_rollup_sku ON meesho_suborder_rollup (seller_account, sku)`,
  `CREATE INDEX IF NOT EXISTS ix_meesho_rollup_class ON meesho_suborder_rollup (seller_account, settlement_class)`,
];

/** Create every Meesho table and index on `client` (one connection, usually inside a transaction). */
export async function ensureMeeshoSchemaOn(client) {
  // gen_random_uuid() is core from PostgreSQL 13; older servers get it from pgcrypto.
  await client.query(`
    DO $$
    BEGIN
      IF to_regproc('gen_random_uuid') IS NULL THEN CREATE EXTENSION IF NOT EXISTS pgcrypto; END IF;
    END $$`);
  for (const statement of STATEMENTS) await client.query(statement);
}

/** Widen every column that stores upload_log.id so a finished Meesho job can record the audit row. */
export async function widenUploadLogIds(client) {
  await client.query(`
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'upload_log' AND column_name = 'id' AND data_type <> 'bigint'
      ) THEN
        ALTER TABLE upload_log ALTER COLUMN id TYPE BIGINT;
      END IF;
      IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'S' AND c.relname = 'upload_log_id_seq' AND n.nspname = current_schema()) THEN
        ALTER SEQUENCE upload_log_id_seq AS BIGINT;
      END IF;
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'upload_skipped_rows' AND column_name = 'upload_log_id' AND data_type <> 'bigint'
      ) THEN
        ALTER TABLE upload_skipped_rows ALTER COLUMN upload_log_id TYPE BIGINT;
      END IF;
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'meesho_import_jobs' AND column_name = 'upload_log_id' AND data_type <> 'bigint'
      ) THEN
        ALTER TABLE meesho_import_jobs ALTER COLUMN upload_log_id TYPE BIGINT;
      END IF;
    END $$`);
}
