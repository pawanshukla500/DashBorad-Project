# Amazon SP-API sync

Replaces the manual Seller Central uploads (order report, FBA returns, settlement V2, reimbursements) with an
automated weekly incremental sync. The importers are the existing ones in `backend/routes/amazonUpload.js`; the sync
only fetches the report and feeds the same parsing, upsert and rollup code, so one code path owns each table.

Code: `backend/services/amazonSpApi/` (`client.js`, `secrets.js`, `sync.js`, `financesToV2.js`, `rebuild.js`),
`backend/routes/amazonSync.js`, `backend/db/amazonSpApiMigration.js` (version `2026.12.amazon-spapi-1`, no
`CURRENT_SCHEMA_VERSION` bump).

## Streams and where they land

| Stream | Amazon source | Lands in | Window |
|---|---|---|---|
| `orders` | `GET_FLAT_FILE_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL` | `orders` via `amazonOrderReportsHandler` (natural key `order_id, sku`) | 30 days |
| `shipments` | `GET_AMAZON_FULFILLED_SHIPMENTS_DATA_GENERAL` (only order, SKU and `fulfillment-center-id` are read; buyer columns never) | `orders.warehouse_id` (QWHF, BOM5, …), `fulfilment_type` and `shipping_zone` from `amazon_fc_master`, per `(order_id, sku)` | 30 days |
| `returns_fba` | `GET_FBA_FULFILLMENT_CUSTOMER_RETURNS_DATA` | `returns`, `returns_received`, order `return_type` / `orders_status` via `amazonFbaReturnsHandler` | 30 days |
| `reimbursements` | `GET_FBA_REIMBURSEMENTS_DATA` | `amazon_reimbursements` (UNIQUE `reimbursement_id, amazon_order_id, sku, original_reimbursement_id`, so several reimbursements per order are kept) | 30 days |
| `settlements` | `GET_V2_SETTLEMENT_REPORT_DATA_FLAT_FILE_V2` (listable for 90 days) | `amazon_settlements`, `amazon_settlement_lines`, rollups via `processAmazonSettlementWorkbook`, then `refreshOrderSettlementTotals` | per report |
| `settlements_history` | Finances v2024 groups + events, for periods older than the 90-day report retention | a stored settlement from a real V2 file is **kept and only verified**; a period nobody uploaded is built from the events under Amazon's group id (filename `spapi-finances-…`); a later real V2 report for the same period replaces that built one | per group |
| `payments` | Orders v2026-01-01 `searchOrders` (`payment.paymentExecutions[].paymentMethod`) | `orders.payment_method` = `COD` / `PREPAID` | 3 days, 3 h time budget per run |

COD vs prepaid: Amazon reports `CashOnDelivery` or `Standard`; anything else is left NULL, never guessed.
Refunds are the negative principal/tax lines in settlement lines and the returns rows; partial and multiple
returns are separate `returns` rows keyed by LPN / RMA, so one order can carry several.

## Incremental logic and recovery

- `amazon_sync_cursors(stream)` = last date up to which every chunk succeeded. `amazon_sync_chunks`
  (UNIQUE `stream, window_start, window_end`) records each window; `amazon_sync_runs` records each run with
  trigger, status and error. The cursor advances only across contiguous `done` chunks, and a run stops at the
  first failed chunk, so a partial failure resumes from the failed window next time and never skips data.
- Re-running a window is safe: every importer upserts on its natural key, and settlements are replaced per
  `settlement_id`. A run that finds nothing new records nothing.
- One run at a time: Postgres advisory lock `7140231130` on a dedicated connection (the sync, the manual
  endpoint and `rebuild.js` all take it).
- Returns and payments write onto existing orders, so in a run that includes `orders` they only run up to the
  date the orders stream has synced; a failed orders window can never leave return flags or COD/prepaid unapplied.
- Floor: nothing before `AMAZON_SYNC_FLOOR` (default 2026-04-01 IST) is ever requested or written.
- Client: LWA token cache, per-operation throttles, retry with backoff on 429/5xx/network (honours
  `Retry-After`, 8 attempts, 240 s cap). Errors never include tokens.

## Schedule

In-process scheduler in the API container, off unless `AMAZON_SYNC_ENABLED=true`. Due every Monday 03:00 IST
(`AMAZON_SYNC_WEEKDAY`, `AMAZON_SYNC_HOUR_IST`); checked every 30 min plus once 60 s after boot, so a restart or
a missed week catches up. A failed run retries after 2 h. Default streams: orders, returns_fba, reimbursements,
settlements, payments. `settlements_history` is started by hand.

**COD/prepaid backfill is automatic.** Amazon allows about 100 orders per 3 minutes on `searchOrders` and offers no
payment-method filter, so a first backfill from April takes many hours. While `payments` is more than 4 days behind
(and orders have synced once), the scheduler starts a budgeted `orders` + `payments` pass (trigger `backfill`, 3 h
budget) every time nothing is running, waiting 15 minutes after a good pass and 2 hours after a failure. It stops
by itself when caught up; weekly increments then take minutes.

**Alerts.** Failed runs (`partial` / `error`) and a missed weekly slot (no successful run 6 h after the slot, none
running) send one email each through the existing outbox (`rate_card_notification_log`, Resend, retry with backoff,
deduped per run / per slot). Needs `RESEND_API_KEY` and `RESEND_FROM_EMAIL`; recipient is `RATE_CARD_NOTIFICATION_TO`.

## Endpoints

| Route | Role | Purpose |
|---|---|---|
| `GET /api/amazon-sync/status` | signed in | last 10 runs, cursors, failing chunks, scheduler flag |
| `POST /api/amazon-sync/run` `{ "streams": [...] }` | operator / admin | starts a background run, answers 202 |

## Secrets (Google Secret Manager)

The three credentials are read at runtime from Secret Manager and cached in memory for 10 minutes. They are never
written to `.env`, config, logs, the audit log or the repo.

1. Create a service account `amazon-spapi-reader` with only `roles/secretmanager.secretAccessor`, and a
   separate admin identity (yours) to write secrets.
2. From a trusted machine that has the three variables in its environment:
   `GCP_PROJECT_ID=<project> node backend/scripts/amazon-spapi-push-secrets.js` (dry run), then `--apply`.
   It creates `amazon-spapi-lwa-client-id`, `-lwa-client-secret`, `-refresh-token` (prefix
   `AMAZON_SPAPI_SECRET_PREFIX`). Then delete the variables from every local `.env` and shell history.
3. On the VPS: put the reader's key at `/opt/reconcentral/secrets/amazon-spapi-reader.json` (`chmod 600`, directory
   `700`; it is mounted read-only at `/run/secrets/gcp`). If your GCP org blocks service-account keys, use
   Workload Identity Federation instead and point `GOOGLE_APPLICATION_CREDENTIALS` at its config file.
4. GitHub repo variables: `GCP_PROJECT_ID`, and `AMAZON_SYNC_ENABLED=true` once the first manual run is verified.
   The deploy writes them to the container env; the Amazon secrets are not GitHub secrets.
5. Rotate: add a new Secret Manager version; the container picks it up within 10 minutes (or restart).

Production refuses the env-var fallback (`LWA_*`, `SP_API_REFRESH_TOKEN`) unless `AMAZON_SPAPI_ALLOW_ENV=true`;
when `GCP_PROJECT_ID` is set the sync fails closed on any Secret Manager error.

## Historical reset from 1 April

Use only after the dry run looks right. Settlements are never deleted: the sync keeps stored V2 settlements and fills
only gaps. The reset needs no `pg_dump`: it writes its own scoped backup and can restore it.

1. `node backend/scripts/amazon-rebuild-from-april.js --since=2026-04-01` (dry run: prints counts, changes nothing).
2. Backup, outside the repository and outside the deploy dump rotation (which keeps only the newest 5):
   `... --since=2026-04-01 --make-backup=/safe/amazon-pre-reset.ndjson.gz` (gzip NDJSON, mode 0600, exactly the rows
   step 3 deletes or edits).
3. `... --since=2026-04-01 --apply --backup=/safe/amazon-pre-reset.ndjson.gz`. Refuses without a non-empty backup under
   24 h old, or while a sync runs. One transaction: deletes `marketplace='amazon'` orders with `order_date >= since`,
   returns with `COALESCE(return_date, return_requested_date, return_approval_date) >= since`, and their
   `amazon_sale_order_shipments`, `returns_received`, `return_tracking`, `order_spf_tracking`, `fee_disputes`; un-flags
   kept (pre-April) orders that lost every return. Other marketplaces and pre-April orders are untouched. Order
   settlement totals are rebuilt afterwards.
4. Run the sync from the floor: `POST /api/amazon-sync/run` with `{"streams":["orders","shipments","returns_fba","reimbursements","settlements","settlements_history"]}`.
   COD/prepaid fills in by itself (above). Every run ends by re-applying the return flags to the orders and filling
   `fnsku` where a SKU maps to exactly one FNSKU.
4b. Put back what only the manual Sale Orders upload knew (weight slab, HSN, VB EXPORT SKU, FNSKU, …):
   `... --restore-enrichment=/safe/amazon-pre-reset.ndjson.gz` copies backup values into the empty cells of the
   refetched `(order_id, sku)` rows; Amazon's own values always win.
5. Validate (below). To undo: `node backend/scripts/amazon-rebuild-from-april.js --restore=/safe/amazon-pre-reset.ndjson.gz`
   (re-inserts missing rows by primary key, restores the order flags, idempotent).

Rehearsed on a real PostgreSQL with the full schema: backup, apply and restore returned a database byte-identical to the
original (`tests/amazonRebuildPostgres.test.js` repeats this in CI).

## Known gaps

- **Flex (Seller Flex) returns.** Flex orders are AFN orders shipped from warehouse `QWHF`; the shipments stream now
  stores `QWHF` on their order lines, but their *returns* are not in the FBA returns report (April 2026: 0 QWHF rows)
  and the reset never deletes them. The app's SP-API authorisation gets `403` from the External Fulfillment Returns API
  (`listReturns`, which has RMA id and reverse-tracking filters); the standard return reports do not contain Flex
  returns. To automate them: add the External Fulfillment / Seller Flex role to the app in Developer Central,
  re-authorise the seller, then a stream can map `listReturns` onto `parseAmazonFlexReturnRow`. Until then keep
  uploading the Flex CSV on the Uploads page.
- **Finances-built settlements** exist only for periods nobody uploaded a V2 file for (stored V2 data is never
  replaced). They reconcile to the paisa (the run fails otherwise) and ~99% of order-linked lines match V2, but
  promotions are one combined line, reimbursement / SAFE-T lines carry no order id, and a few CGST-vs-IGST labels differ.
  Orders linked through `amazon_reimbursements` (report stream) are unaffected.
- API orders have no `amazon_sale_order_shipments` rows (the sale-order file only); `shipping_zone` comes from the
  shipments stream (a centre missing from `amazon_fc_master` is logged and the zone stays National); `order_date` is
  the purchase date.
- Rate limits: every SP-API request is followed by a pause (`AMAZON_SPAPI_PAUSE_MS`, default 1000) on top of each
  operation's own rate; a 429 waits for `Retry-After` and retries. Data layout per stream:
  [`AMAZON_SPAPI_DATA_STRUCTURE.md`](AMAZON_SPAPI_DATA_STRUCTURE.md).
- Orders API v0 and Finances v0 are deprecated by Amazon (2027); the sync uses the replacement versions.

## Validation checklist

After a rebuild compare, per month from April: order count vs the previous backup's count for the same dates,
distinct order ids, returns count (FBA), settlement `total_amount` vs `bank_settlement` sums, reimbursement
totals, `orders.payment_method` fill rate, and `SELECT order_id, sku, COUNT(*) FROM orders WHERE marketplace='amazon'
GROUP BY 1,2 HAVING COUNT(*)>1` (must be empty). Re-run the sync twice and confirm row counts do not change.
Unit coverage: `amazonSpApiClient`, `amazonSpApiSync` (resume after partial failure, duplicates, history, catch-up scheduling), `amazonSyncAlerts`,
`amazonFinancesToV2` (mapping and totals gate) and `amazonRebuild` (scope, rollback) and `amazonRebuildPostgres` (real PostgreSQL: reset, backup, restore) tests.

## Threat model

| Threat | Control |
|---|---|
| Credential leak (repo, logs, backups) | Secret Manager only; redaction in client errors; audit log sanitises `token` / `secret` keys; no secret in GitHub secrets or `.env` |
| SSRF via endpoint override | `SP_API_ENDPOINT` must match `https://sellingpartnerapi-*.amazon.com` |
| Over-privileged runtime identity | reader service account has `secretAccessor` only; read-only mount |
| Zip-bomb / oversized report | 200 MB decompressed cap, streamed in memory |
| Unauthorised trigger | `POST /run` is operator/admin through `protectMutations`; role-checked and audited |
| Destructive reset by mistake | dry run default, fresh backup required (written outside the repo, 0600), advisory lock, single transaction, amazon + date scope asserted by tests, one-command restore |
| Concurrent runs corrupting state | advisory lock; unique chunk keys |
