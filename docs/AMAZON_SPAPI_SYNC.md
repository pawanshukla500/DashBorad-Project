# Amazon SP-API sync

Replaces the manual Seller Central uploads (sale-order report, FBA returns, settlement V2) with an automated sync:
a **first fetch** from 1 April that fills itself in and resumes after any failure, then weekly increments. Seller Flex
(QWHF) returns stay a manual upload (below). The orders, FBA returns and settlement importers are the existing ones in
`backend/routes/amazonUpload.js`; the sync only fetches the report and feeds the same parsing, upsert and rollup code, so
one code path owns each table. The shipments (warehouse), payments (COD / prepaid) and reimbursements streams have no
upload of their own and live in `sync.js`: shipments sets the same order columns as the manual Sale Orders upload,
payments and reimbursements (`amazon_reimbursements`) are written only by the sync.

Code: `backend/services/amazonSpApi/` (`client.js`, `secrets.js`, `sync.js`, `financesToV2.js`, `rebuild.js`,
`orderTrail.js`), `backend/routes/amazonSync.js`, `backend/db/amazonSpApiMigration.js` (versions
`2026.12.amazon-spapi-1` and `2026.12.amazon-returns-requested-date-1`, no `CURRENT_SCHEMA_VERSION` bump). UI:
`frontend/src/components/AmazonSyncPanel.jsx` (Uploads, Amazon) and `AmazonOrderTrail.jsx` (order drawer).

## Streams and where they land

| Stream | Amazon source | Lands in | Window |
|---|---|---|---|
| `orders` | `GET_FLAT_FILE_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL` | `orders` via `amazonOrderReportsHandler` (natural key `order_id, sku`) | 30 days |
| `shipments` | `GET_AMAZON_FULFILLED_SHIPMENTS_DATA_GENERAL` (only order, SKU and `fulfillment-center-id` are read; buyer columns never) | `orders.warehouse_id` (QWHF, BOM5, …), `fulfilment_type` and `shipping_zone` from `amazon_fc_master`, per `(order_id, sku)` | 30 days |
| `returns_fba` | `GET_FBA_FULFILLMENT_CUSTOMER_RETURNS_DATA` | `returns` (key `<LPN>-<order id>`, `return_requested_date` = return date) and the order's `return_type` / `orders_status` via `amazonFbaReturnsHandler`. Not `returns_received`: FBA returns are not marked received | 30 days |
| `reimbursements` | `GET_FBA_REIMBURSEMENTS_DATA` | `amazon_reimbursements` (UNIQUE `reimbursement_id, amazon_order_id, sku, original_reimbursement_id`, so several reimbursements per order are kept). A header missing one of the eight columns the parser needs (`reimbursement-id`, `amazon-order-id`, `sku`, `reason`, `currency-unit`, `amount-total`, `quantity-reimbursed-total`, `approval-date`) fails the window instead of storing NULLs | 30 days |
| `settlements` | `GET_V2_SETTLEMENT_REPORT_DATA_FLAT_FILE_V2` (listable for 90 days) | `amazon_settlements`, `amazon_settlement_lines`, rollups via `processAmazonSettlementWorkbook`, then `refreshOrderSettlementTotals` | per report |
| `settlements_history` | Finances **v0** (`/finances/v0/financialEventGroups`) groups + events, for periods older than the 90-day report retention | a stored settlement from a real V2 file is **kept and only verified**; a period nobody uploaded is built from the events under Amazon's group id (filename `spapi-finances-…`); a later real V2 report for the same period **deletes** that built settlement first (the ids differ, so it is not updated in place) and stores the original | per group |
| `payments` | Orders v2026-01-01 `searchOrders` (`payment.paymentExecutions[].paymentMethod`) | `orders.payment_method` = `COD` / `PREPAID` | 3 days, 3 h time budget per run |

COD vs prepaid (`paymentMethodOf`): any `CashOnDelivery` execution makes the whole order COD; any other execution
(`Standard`, or a value Amazon adds later) is PREPAID; an order with no payment execution at all is left NULL. Refunds are the negative principal/tax lines in settlement
lines and the returns rows; partial and multiple returns are separate `returns` rows (FBA key `<LPN>-<order id>`, Flex
key `<RMA>-<mSKU>`), so one order can carry several. Dates: Amazon sends timestamps with an offset; `order_date`,
`return_date` and the other business dates are the **IST** calendar day (the container runs UTC), while the `*_date_time`
columns keep the exact instant. The IST rule applies to rows parsed from now on; a row stored by an earlier fetch keeps its
stored day until it is fetched again.

An order report has no fulfilment-centre column, so a re-fetched order never overwrites the zone and fulfilment type the
shipments stream placed (`orderReportUpdateSet`: for a line that has a `warehouse_id` the stored value wins; for a line
with none yet the report's value is used). Order lines Amazon sends without a shipped item
(order-item-id blank or 0, or quantity 0) are removed before the importer (`dropUnshippedOrderLines`) and counted in the
run summary as `skipped`, together with the importer's own skipped rows; a window made only of such lines is a finished
window and never reaches the importer, so it writes no failed-upload row. A file the importer rejects for any other reason
still fails the window.

## Incremental logic and recovery

- `amazon_sync_cursors(stream)` = last date up to which every chunk succeeded. `amazon_sync_chunks`
  (UNIQUE `stream, window_start, window_end`) records each window; `amazon_sync_runs` records each run with
  trigger, status and error. The cursor advances only across contiguous `done` chunks, and a stream stops at its
  first failed chunk, so a partial failure resumes from the failed window next time and never skips data. The run
  records the failed stream (`failed` in its summary), carries on with the streams after it and ends `partial`.
- Re-running a window is safe: every importer upserts on its natural key, and settlements are replaced per
  `settlement_id`. A run that finds nothing new records nothing.
- One run at a time: Postgres advisory lock `7140231130` on a dedicated connection (the sync, the manual
  endpoint and `rebuild.js` all take it).
- Shipments, returns and payments write onto existing orders, so in every run they only run up to the date the orders
  stream has synced (the stored orders cursor, also when a run does not include `orders`); a failed orders window can
  never leave return flags, a warehouse or COD/prepaid unapplied.
- Floor: nothing before `AMAZON_SYNC_FLOOR` (default 2026-04-01 IST) is ever requested or written.
- Client: LWA token cache, per-operation throttles, retry with backoff on 429/5xx/network (honours
  `Retry-After`, 8 attempts, 240 s cap). Errors never include tokens.

## First fetch from 1 April (orders, returns, payments)

The first fetch is not a special mode: it is the normal incremental sync starting from the floor
(`AMAZON_SYNC_FLOOR`, default 2026-04-01 IST), plus automatic catch-up passes until every stream has reached today. It is
resumable by construction (every window is a recorded chunk), so a quota error, a restart or a deploy loses nothing.

Streams of the first fetch, in run order (`FIRST_FETCH_STREAMS`): `orders`, `shipments` (warehouse / QWHF per order
line), `returns_fba`, `reimbursements`, `settlements`, `payments` (COD / prepaid), `settlements_history`. Shipments,
returns and payments write onto stored orders, so they only run up to the date the orders stream has reached.
`settlements_history` is last because it is the only stream that lists Finances groups outside a recorded window. A stream
that throws is recorded as failed (`partial` run) and the streams after it still run.

**Progress** (`GET /api/amazon-sync/status` → `firstFetch`, shown on Uploads → Amazon): per stream `syncedThrough`,
`percent` (cursor position between the floor and now), `state` and the last chunk error; overall `percent` and `state`
(`not_started`, `in_progress`, `complete`; `in_progress` as soon as any stream has a cursor, a failing window or a run, even before the first cursor exists; the overall percent is 100 only when every stream is complete). Stream states:

| State | Meaning |
|---|---|
| `complete` | the cursor is within the stream's tolerance of now (orders, shipments, returns, reimbursements, settlements 9 days; payments 4 days; `settlements_history` 30 days: a full pass moves its cursor to now, a pass cut short leaves it at the last finished group so it is run again) and no window is failing |
| `running` | a run is in progress |
| `failing` | at least one window ahead of the cursor is in error (or stuck running for 12 h); it is retried, the cursor never skips it. A failed window the cursor has since passed is not counted: windows end at "now minus 3 h", so each run uses new keys. A window with several error rows counts once |
| `behind` | has data but is not caught up and nothing is running |
| `waiting` | nothing fetched yet |

A stream shows the first state that applies, in this order: `complete`, `failing`, `running`, `behind`, `waiting`.

The settlements cursor moves to "now minus 3 h" once every report Amazon has published is stored (an empty listing leaves it alone). Amazon issues a V2 report only when a settlement period closes, so the last report's end can lag weeks behind, and a cursor that followed it would keep the catch-up re-running the stream with nothing new.

**Catch-up.** A first fetch needs many passes (report quotas, and `searchOrders` allows about 100 orders per 3 minutes).
Once the orders stream has synced once (the weekly run, or the first manual run), the scheduler starts a pass whenever a
stream is behind and nothing is running (`catchUpStreams`; trigger `backfill`; orders first, then only the streams that are
behind), waiting 15 minutes after a good pass and, after failed passes, 2 h, then 4 h, 8 h … up to once a day (the wait
doubles with every failed pass in a row and resets after a good one), so a stream that cannot succeed is retried and
alerted about once a day, not every two hours. It stops by itself when every stream is complete. `settlements_history`
is part of it: it counts as behind once its cursor is more than 30 days old, so the Finances-built older settlements
are refreshed by the same catch-up about monthly, with nothing to run by hand. To start the first fetch at once, use
**Run first fetch now** on Uploads → Amazon (operator / admin, shown only while the first fetch is not complete;
`POST /api/amazon-sync/run` with `{"mode":"first-fetch"}`). Afterwards the same endpoint takes `streams`.

**Interrupted runs.** A deploy or crash can leave a run marked `running`. At every scheduler tick and before every manual
start, `reapInterruptedRuns` takes the sync advisory lock (a live run holds it, so a live run is never touched) and marks
such rows `error` ("interrupted"). Without it a dead row would block the catch-up, the weekly slot and manual starts
for 12 hours.

**What is skipped, never lost.** A failing window is retried and holds the cursor; rows an importer skips are counted in the
run summary and the window's result; a reimbursements header change fails the window.

## Order-wise links

Every Amazon table is joined by the Amazon order id (`123-1234567-1234567`) and, for multi-SKU orders, by `(order id, sku)`.
`GET /api/amazon-sync/order/:orderId` and the **Amazon order trail** section of the order drawer show, for one order id:
the lines (one per SKU, with warehouse and COD / prepaid), the returns (FBA and Flex), the reimbursements, the settlement
money grouped by settlement id (each settlement shows its net and its lines; the overall `settlementTotals` are sale, refunds, fees, other and net; every `ItemFees` line, a refund's commission included, counts as a fee, not as refunded money), a dated timeline (ordered, returned, sale, refund,
deposit, reimbursed; derived from the stored dates, there is no separate change-log table) and the links that are
missing (no order line stored for the id (`order_missing`), no COD / prepaid yet, no warehouse yet, placed over 21 days ago and shipped or delivered but no settlement line,
a returned, reimbursed or settled SKU that is not on the order). Timeline dates are the IST day; a Flex return is dated by
its pick-up date because the RMA file has no return date. Uploads → Amazon shows how complete the links are
(`linkage-health` → `amazonLinks`: COD / prepaid %, warehouse %, reimbursements matched to an order line %). Layout and keys:
[`AMAZON_SPAPI_DATA_STRUCTURE.md`](AMAZON_SPAPI_DATA_STRUCTURE.md).

## Schedule

In-process scheduler in the API container, off unless `AMAZON_SYNC_ENABLED=true`. Due every Monday 03:00 IST
(`AMAZON_SYNC_WEEKDAY`, `AMAZON_SYNC_HOUR_IST`); checked every 30 min plus once 60 s after boot, so a restart or
a missed week catches up. A failed run retries with the backoff above. Default streams (`DEFAULT_STREAM_ORDER`) are the
weekly ones; `settlements_history` runs in the first fetch and in the catch-up when it is more than 30 days old.

**COD/prepaid backfill is automatic** and part of the catch-up above: Amazon offers no payment-method filter on
`searchOrders`, so the first backfill from April takes many hours (3 h budget per pass). Weekly increments then take minutes.

**Alerts.** Failed runs (`partial` / `error`) and a missed weekly slot (no successful run 6 h after the slot, none
running) send one email each through the existing outbox (`rate_card_notification_log`, Resend, retry with backoff,
deduped per run / per slot). Needs `RESEND_API_KEY` and `RESEND_FROM_EMAIL`; recipient is `RATE_CARD_NOTIFICATION_TO`.

## Endpoints

| Route | Role | Purpose |
|---|---|---|
| `GET /api/amazon-sync/status` | signed in | last 10 runs, cursors, failing windows (only `error` windows the cursor has not passed; a window stuck `running` is counted in the stream card only), scheduler flag, `firstFetch` progress and advisory `notes` (for example QWHF typed FBA). Stored Flex row counts and the last Flex upload are not repeated here: the Uploads coverage tiles own them |
| `POST /api/amazon-sync/run` `{ "streams": [...] }` or `{ "mode": "first-fetch" }` | operator / admin | starts a background run, answers 202 (409 while a run is in progress, 400 for an unknown stream) |
| `GET /api/amazon-sync/order/:orderId` | signed in | everything stored for one Amazon order id (400 for a malformed id, 404 when nothing is stored) |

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

- **Flex (Seller Flex) returns stay a manual upload.** Flex orders are AFN orders shipped from warehouse `QWHF`; the
  shipments stream stores `QWHF` on their order lines, but their *returns* are not in the FBA returns report (April 2026:
  0 QWHF rows; about 30% of shipped lines in a 3-day sample are QWHF) and the reset never deletes them. The app's SP-API
  authorisation gets `403 Unauthorized` from the External Fulfillment Returns API (`listReturns`; re-checked 2026-12-17
  while auth, orders, reports and Finances all passed), and the standard return reports do not contain Flex returns. The
  Flex RMA file on Uploads → Amazon → Flex Returns therefore stays the only source; once uploaded, its rows join to the
  order by `(order id, mSKU)` and show in the order trail. To automate them: add the External Fulfillment / Seller Flex role
  to the app in Developer Central, re-authorise the seller, then a stream can map `listReturns` onto
  `parseAmazonFlexReturnRow`. A missed upload is a silent gap, so check the Flex coverage on the Uploads status board.
- **QWHF typing.** The shipments stream types an order line from `amazon_fc_master.fc_type`, and QWHF is seeded as `FBA`
  while manual Flex returns are stored as `Flex`. The sync does not change that master setting; the status card shows a
  note until an admin sets QWHF to `Flex` in Administration → Amazon FCs.
- **Finances-built settlements** exist only for periods nobody uploaded a V2 file for (stored V2 data is never
  replaced). They reconcile to the paisa (the run fails otherwise) and ~99% of order-linked lines match V2, but
  promotions are one combined line, reimbursement / SAFE-T lines carry no order id, and a few CGST-vs-IGST labels differ
  (net zero). The report-based `amazon_reimbursements` table is separate from settlement lines and is not summed with
  them anywhere in the app; it is shown per order in the order trail only.
- API orders have no `amazon_sale_order_shipments` rows (the sale-order file only); `shipping_zone` comes from the
  shipments stream (a centre missing from `amazon_fc_master` is logged and the zone stays National); `order_date` is
  the purchase date in IST. The category is derived from the SKU prefix by the order importer (`EJ…` is Sarees & Dress
  Materials, anything else Women's Kurtas & Kurtis), as in the manual upload. Order lines Amazon sends with
  order-item-id 0 or quantity 0 are skipped on purpose: a line that later ships comes back with a real id.
- Orders cancelled before shipping are not stored for Amazon.
- Rate limits: every SP-API request is followed by a pause (`AMAZON_SPAPI_PAUSE_MS`, default 1000) on top of each
  operation's own rate; a 429 waits for `Retry-After` and retries. Data layout per stream:
  [`AMAZON_SPAPI_DATA_STRUCTURE.md`](AMAZON_SPAPI_DATA_STRUCTURE.md).
- The sync uses Orders API v2026-01-01 (`searchOrders`) and Finances **v0** (`listFinancialEventGroups`,
  `listFinancialEventsByGroupId`); Amazon's newer Finances v2024-06-19 will eventually replace v0, so plan the move before
  v0 is retired.

## Validation checklist

After a rebuild compare, per month from April: order count vs the previous backup's count for the same dates,
distinct order ids, returns count (FBA), settlement `total_amount` vs `bank_settlement` sums, reimbursement
totals, `orders.payment_method` fill rate, and `SELECT order_id, sku, COUNT(*) FROM orders WHERE marketplace='amazon'
GROUP BY 1,2 HAVING COUNT(*)>1` (must be empty). Re-run the sync twice and confirm row counts do not change.
Unit coverage: `amazonSpApiClient`, `amazonSpApiSync` (resume after partial failure, duplicates, history, first-fetch progress and catch-up scheduling), `amazonSyncAlerts`,
`amazonFinancesToV2` (mapping and totals gate), `amazonRebuild` (scope, rollback), `amazonSyncRoute` (status, first-fetch run, order trail), `amazonFlexReturns` (IST dating, requested date, RTO), `uploadHealthAmazonLinks`;
real PostgreSQL: `amazonRebuildPostgres` (reset, backup, restore) and `amazonFirstFetchPostgres` (upsert keeps the placed zone and type, the order trail across SKUs / FBA and Flex returns / reimbursements / settlements, first-fetch progress on the real sync tables, the FBA return-date data fix); frontend `amazonSyncPanel.test.jsx`.

Live API checks (2026-12-17, read-only, counts and structure only): login, orders report (439 rows, 38 columns), `searchOrders`
(with a second page; COD and prepaid both seen), shipments report (QWHF about 30% of lines), FBA returns (1,417 rows, none
rejected), reimbursements (189 rows), settlement V2 (26 reports, 10,742 lines, 7 transaction types, none rejected), Finances
groups and events (one settlement matched the V2 total to the paisa); External Fulfillment Returns answered 403.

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
