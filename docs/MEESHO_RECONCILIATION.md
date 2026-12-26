# Meesho sales, returns and payment reconciliation

Owner doc for the native Meesho pipeline (three exports: Order, Return, Payment workbook).
Uploads stay on Data & Setup → Uploads; the reconciliation view is Reconciliation → Payment Check → Meesho.

## 1. Identity and scoping

- `marketplace = 'meesho'`, `seller_account` (validated against `marketplace_accounts`, today `default`), and the
  **full text** `Sub Order No` (`<digits>_<n>`) form the key of everything. Never `Number()` an ID.
- `Sub Order No` = Return `Suborder Number` = Payment `Sub Order No` = `order_item_id`. Parent `order_id` is the prefix
  before `_` (grouping only, never a join key). The return file's `Order Number` is a rounded float: stored raw, never joined.
- A numeric suborder cell larger than 2^53 or non-integer is quarantined (`meesho_import_rejects`), never repaired.
- A suborder can exist (`meesho_suborders`) before any order row arrives; payment-first / return-first uploads link later.
  No fake `orders` rows are created from returns or payments.

## 2. Tables (migration `2026.12.meesho-native-1`, then `2026.12.meesho-upload-log-id-1`, `runVersionedMigration`, no `CURRENT_SCHEMA_VERSION` bump)

Money: `NUMERIC(20,8)` signed as exported; percentages `NUMERIC(12,6)`; ids TEXT; dates DATE; order/payment timestamps
`TIMESTAMP` (IST wall clock as exported, no zone shift).

| Table | Key | Purpose |
|---|---|---|
| `meesho_suborders` | (seller_account, suborder_no) | identity + `has_order/has_return/has_payment`, `parent_order_id` |
| `meesho_import_jobs` | `job_id` UUID | persisted job + progress; unique active (account, dataset, sha256) |
| `meesho_import_files` | `job_id` | private BYTEA copy of the upload until done (retry/restart), `expires_at` |
| `meesho_import_rejects` | id | rejected / conflict / quarantined source rows (raw JSON, physical row) with `expires_at` |
| `meesho_order_events` | (account, suborder, `event_key`) | one row per distinct order event |
| `meesho_return_events` | (account, suborder, `return_event_id`) | one row per distinct return event |
| `meesho_transactions` | (account, transaction_id) | remittance group, validated single payment date |
| `meesho_payment_postings` | (account, transaction_id, suborder_no) | one row per Order Payments line, all 43 fields |
| `meesho_ads_cost` | (account, deduction_duration, deduction_date, campaign_id) | Ads Cost |
| `meesho_referral_payments` | (account, reward_id, payment_date) | Referral Payments |
| `meesho_compensation_recovery` | (account, entry_date, program_name, reason_hash) | platform-level lines, no suborder |
| `meesho_source_revisions` | (account, entity, entity_key, fingerprint) | previous versions of a revised row (replay detection + audit) |
| `meesho_suborder_rollup` | (account, suborder_no) | one row per identity: order / return / payment facts aggregated independently |

`meesho_settlement_items` (legacy, no account, 14 limited columns) is untouched. In `unified_settlements` a legacy row
is hidden once a new posting exists for the same (`settlement_id`, `order_item_id`) on the default account; otherwise it
stays (known incomplete fee detail, never read as zero fees).

### Event keys
- Order event: `event_key = sha1(suborder|credit_status_norm|order_date|packet_id_or_empty)`.
- Return event: `return_event_id = 'mre_' + sha1(suborder|return_created_date|type_norm|subtype_norm)`.
- Posting: natural key (account, transaction_id, suborder_no). Payment date must be identical for every row of a transaction
  (file and DB); a mismatching row is rejected with reason `transaction_date_mismatch`.

### Row outcome (per input row, counted once)
`inserted | updated | unchanged | duplicate | rejected | conflict` (+ `stale` = replay of a previously superseded version,
counted inside `unchanged`). `physical data rows = inserted + updated + unchanged + duplicate + rejected + conflict`.
- same key, same fingerprint in the file: `duplicate`.
- same key, different fingerprint in the file: **all variants** `conflict` (quarantined, not applied).
- same key vs DB: fingerprint equal → `unchanged`; equals a fingerprint in `meesho_source_revisions` → `unchanged` (stale replay,
  never restores old values); otherwise → `updated` (previous row copied to `meesho_source_revisions`, `revision + 1`).
- Absent rows are never deleted by an upload.

## 3. Parser contract (`backend/services/meesho/`, pure, no DB)

`parseOrderWorkbook` / `parseReturnWorkbook` accept either one sheet's rows or every sheet of a workbook. Columns are matched by name (and known aliases), so a reordered export still imports. Empty and summary sheets are skipped. `parsePaymentWorkbook(sheets)` stays positional because Order Payments repeats headings. All three take 2-D arrays from
`parseSpreadsheet({ read: { cellDates: false, raw: true }, json: { header: 1, defval: null, blankrows: true, raw: true } })`
so the array index + 1 (+ the sheet's first row) is the physical Excel row. Dates arrive as Excel serials (no machine time-zone
dependence) or text. All amounts are parsed from cell text/number into canonical decimal **strings** (never floats);
residuals use BigInt at scale 1e-8. Result:

```
{ dataset, parserVersion, sheets: { <name>: { status: 'ok'|'empty'|'missing'|'unknown', headerRow, dataRows,
   rows: [canonical row + _row + _fp], rejects: [{sheet,row,reason,raw}], warnings: [] } },
  periodStart, periodEnd, meta: { disclaimer }, blocking: [reason] }
```
Canonical payment field names (Excel col → field): A suborder_no, B order_datetime, C dispatch_date, D product_name,
E supplier_sku, F catalog_id, G order_source, H live_order_status, I product_gst_pct, J listing_price_incl_tax, K quantity,
L transaction_id, M payment_date, N final_settlement_amount, O price_type, P sale_amount, Q sale_return_amount,
R revenue_fixed_fee, S revenue_warehousing_fee, T return_premium, U return_premium_reversal, V commission_pct,
W commission_fee, X gold_platform_fee, Y mall_platform_fee, Z deduction_fixed_fee, AA deduction_warehousing_fee,
AB return_shipping_charge, AC gst_compensation_prp_shipping, AD shipping_charge, AE other_support_service_charge,
AF waiver, AG net_other_support_service_charge, AH gst_on_net_support_service_charge, AI tcs, AJ tds_rate_pct, AK tds,
AL compensation, AM claims, AN recovery, AO compensation_reason, AP claims_reason, AQ recovery_reason
(DB columns use the same names; `calculated_settlement` and `settlement_residual` are added).

Printed formula (row 3 legend, Excel-letter form):
`N = P+Q+W+AB+AD+AG+AI+AL+AN+AK+T+U+AC+AM+Y+R+S+X`. `Z`, `AA`, `AH`, `AE`, `AF` are stored and tested but are **not** in the
printed formula; non-zero values surface as residuals. Residual > 0.01 per posting → warning count, never a rewrite of N.

## 4. Reporting rules

- Aggregate order, return and payment children to suborder grain **before** joining (see `meesho_suborder_rollup`).
- Refund = signed `SUM(sale_return_amount)`; sale = `SUM(sale_amount)`; settlement = `SUM(final_settlement_amount)` once per
  posting. Never infer refunds from bank sign, live status or ABS(sale).
- Claims / compensation / recovery are components already inside `N`; the Claims tab never adds them again.
- Ads, referral, platform compensation/recovery are account-level (non-order); bridge = order settlement + ads(H) + referral
  (net) + platform recovery/compensation, labelled provisional until a bank statement matches.
- `unified_settlements` Meesho branch: one row per posting; `refund = Q`, `sale_amount = P`, `bank_settlement = N`, fee columns
  are signed net charges (positive = charge, negative = credit); `ORDER_SETTLEMENT_TOTALS_SELECT` sums Meesho rows signed and
  without the paid-row filter. `order_settlement_totals_by_seller` stays keyed by `order_item_id`; the account-safe numbers are in
  `meesho_suborder_rollup` (documented limitation: the same suborder text under two Meesho accounts mixes in the generic totals).

## 5. Jobs and progress

A finished job stores `upload_log.id` in `meesho_import_jobs.upload_log_id`. That id is `BIGINT` (`2026.12.meesho-upload-log-id-1`); an `INT` column overflowed after the import had already committed, so the job was reported as failed even though the rows were saved.

`POST /api/upload/meesho/{orders|returns|payment}` (operator/admin) → `202 {jobId,status:'queued'}`; the file is hashed,
stored in `meesho_import_files`, and parsed/merged in `runInBackground`. `GET /api/upload/meesho/jobs/:id` returns the
progress contract (`status`, `stage`, `sheet`, `percent`, `sheetDone/sheetTotal`, `sheets`, `result`); `jobs?dataset=&account=`
returns the active/last job for resume; `POST jobs/:id/retry` re-runs an interrupted/failed job from the stored file;
`GET jobs/:id/rejects` downloads the rejected/conflict rows. Stages: `queued, parsing, validating, importing, linking,
refreshing, committing, done`. Percent 100 only after commit. A heartbeat marks jobs `interrupted` after a restart.
`POST /api/upload/meesho-settlement` stays as a compatibility alias for `payment`.

## 6. Legacy and re-upload plan

Historical `meesho_settlement_items` rows keep their known signed bank values and are superseded per posting as
the original payment workbooks are re-uploaded (oldest to newest). Orders/returns already projected by the generic importer
remain until native events arrive; native import then updates only derived columns (never manual tracking/SPF/dispute data).
The projection upserts on `uq_orders_market_account_item` / `uq_returns_market_account_item`; those indexes are recreated if missing.

## 7. Known limitations

- `order_settlement_totals_by_seller` stays keyed by `order_item_id`. The same suborder text under two Meesho accounts mixes in that generic table; account-safe numbers live in `meesho_suborder_rollup`.
- The provisional account bridge is not matched to a bank statement.
- Expected settlement stays unknown until a verified Meesho rate card is seeded.
- TaskFlow Pro was unavailable in the implementation session, so that tracker was not updated.
- Real-workbook parity is a local check against an isolated database; the public repo keeps synthetic fixtures only.
