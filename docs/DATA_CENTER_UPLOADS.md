# Data Center upload contract

This is the source of truth for the visible upload choices on the **Data &
Setup → Uploads** page. It exists to prevent one marketplace's importer from
being shown under another marketplace.

## Visible upload choices

| UI selection | Dataset key | Visible label | Importer boundary |
|---|---|---|---|
| Flipkart | `orders` | Sales / orders | Generic Flipkart order importer |
| Flipkart | `returns` | Returns | Generic Flipkart return importer |
| Flipkart | `fk-settlement` | FK settlement report | Multi-sheet Flipkart settlement importer |
| Amazon | `amazon-sale-orders` | Sale orders | Amazon sale-order importer |
| Amazon | `amazon-fba-returns` | FBA returns | Amazon FBA-return importer |
| Amazon | `amazon-flex-returns` | Flex returns | Amazon Flex-return importer |
| Amazon | `amazon-settlement` | Settlement (payment) | Amazon Flat-File V2 settlement importer |
| Myntra (EJ) | `myntra-orders` | Sales / orders | Myntra Order Layout importer, EJ scope |
| Myntra (EJ) | `myntra-returns` | Returns | Myntra Return Layout importer, EJ scope |
| Myntra (EJ) | `myntra-invoices` | Invoice / payment | Account-scoped Myntra invoice importer, EJ scope |
| Myntra (VB) | `myntra-orders` | Sales / orders | Myntra Order Layout importer, VB scope |
| Myntra (VB) | `myntra-returns` | Returns | Myntra Return Layout importer, VB scope |
| Myntra (VB) | `myntra-invoices` | Invoice / payment | Account-scoped Myntra invoice importer, VB scope |
| Meesho | `orders` | Sales / orders | Native Meesho order job (`POST /api/upload/meesho/orders`) |
| Meesho | `returns` | Returns | Native Meesho return job (`POST /api/upload/meesho/returns`) |
| Meesho | `meesho-settlement` | Settlement (payment) | Native Meesho payment job (`POST /api/upload/meesho/payment`; `/meesho-settlement` remains an alias) |
| AJIO | `mp-invoices` | AJIO invoices | AJIO `mp_invoices` importer, account `ajio_main`; every upload refreshes the SOR ledger (Reliance Retail Ltd (AJIO)) |

Myntra has the same three-stage business flow as Flipkart (orders, returns,
payment), but its payment file is **not** a Flipkart Settlement Report and must
remain labelled **Invoice / payment**.

## Implementation boundary

`frontend/src/utils/uploadLinks.js` owns the single (frozen)
`DATA_TYPE_KEYS_BY_MARKETPLACE` allow-list. `frontend/src/pages/UploadPage.jsx`
imports it and derives every visible button from it; links into the page check
against the same object. The allow-list is:

```text
flipkart → orders, returns, fk-settlement
amazon   → amazon-sale-orders, amazon-fba-returns, amazon-flex-returns, amazon-settlement
meesho   → orders, returns, meesho-settlement
myntra   → myntra-orders, myntra-returns, myntra-invoices
ajio     → mp-invoices
```

Do not use independent flags such as `amazonOnly`, `myntraOnly`,
`flipkartOnly`, or `hideOnAmazon`. They previously allowed duplicate Flipkart
and Myntra buttons to appear while Amazon was selected, and vice versa.

When a marketplace tab is selected, choose the first dataset in that
marketplace's allow-list. This prevents an old selection from remaining active
when its button is no longer valid for the new marketplace.

## Single upload home

Uploads is the only page that runs the marketplace order / return /
settlement / invoice importers (`uploadDataFile`, `uploadFkSettlement`,
`uploadAmazonSettlement`, `uploadMeeshoFile` (and the `uploadMeeshoSettlement` alias), `uploadMyntraData`,
`uploadMpInvoices`). Other pages link here instead of uploading the file
themselves.

- **Deep link.** `/upload?marketplace=<mp>[&account=<acct>][&dataset=<key>]`
  opens that source with the dataset selected. `?dataset=` is honoured only
  when the key is in the marketplace's allow-list; otherwise the first dataset
  is selected. A later deep link to the already open page switches source and
  dataset (not during an upload); clicking a source button drops `?dataset=`. Myntra needs
  `&account=myntra_vb` or `&account=myntra_ej`.
- **`uploadHref(marketplace, account, dataset)`** (`utils/uploadLinks.js`)
  builds that URL: the marketplace is lower-cased, an empty one gives
  `/upload`, `shopsy` maps to `flipkart` (Shopsy rows arrive inside the
  Flipkart files), the FilterBar ids `myntra_vb` / `myntra_ej` map to Myntra
  with that account, a marketplace not in the allow-list or Myntra without one
  of the two accounts gives `null`, and `dataset` is added only when allowed.
- **`components/UploadLink.jsx`** renders a link only when `uploadHref` is not
  `null` **and** the user has `OPS_ROLES` (operator / admin). `/upload` is
  operator / admin only, so viewers and analysts would otherwise bounce to the
  Dashboard; for them the link is not rendered, and upload hints (`EmptyState`,
  the Myntra panel empty states) say "Ask an operator or admin to upload…"
  instead (`useCanOpenUploads()`, the same gate). `uploadHref` treats inherited
  object names such as `constructor` as unknown marketplaces.
- **Pages that link in:** Payment Check (invoice marketplaces' no-data and
  setup panels; the Meesho panel's **Upload payment file** with
  `dataset=meesho-settlement`; the Myntra panel's empty states with
  `dataset=myntra-invoices`, one link per account under *All accounts*), SOR
  Level Payment Reco → Reliance Retail Ltd (AJIO) (the Invoice card's **Upload
  in Uploads**, `dataset=mp-invoices`; it keeps its template download for every
  role), and `EmptyState` when its `actionTo` is left at the default `/upload`
  (the Statements empty state; `actionTo={null}` hides the link, as on
  Outstanding Payments, whose empty lists mean everything is settled or
  filtered out). `EmptyState` reads only `title`, `message`, `marketplace`,
  `uploadHint`, `actionTo` and `actionLabel`; `uploadLinks.test.jsx` fails on any
  other prop, which would be dropped silently. Admin Center's marketplace cards (admin only) use
  `uploadHref` too. An Exception Inbox *Upload failed* item opens
  `failedUploadRoute()` (`backend/routes/exceptions.js`):
  `/upload?marketplace=<mp>` (a missing marketplace is Flipkart), plus
  `&account=myntra_ej|myntra_vb` for Myntra log types and `&dataset=<key>`, the
  `dataset` of the `COVERAGE_SOURCES` entry whose marketplace and `logTypes`
  match the log (a failed Flipkart `returns` file opens the Returns importer);
  a log type no entry lists gets no `dataset`. Files whose importer
  lives elsewhere open that page instead: SOR uploads (`sor_invoice`) open
  `/sor/<portal>`, `statement_pdf` opens `/statement`, `return_tracking` and
  `returns_received` open `/return-tracking`, and `sku_master` /
  `catalog_cogs` open `/profit-analysis`.
- **Not importers, so they keep their own upload:** the SOR payment / payment
  advice / return / deduction streams (and the invoice stream of MJIPL, Zepto
  and Cocoblu) through `uploadSorFile`, Marketplace Analysis
  (`importMpAnalysisReport`), Return Tracking returns-received
  (`uploadReturnsReceived`), the Statements PDF (`uploadStatement`) and COGS &
  weight slabs (`uploadSkuMasterFile`).

After an AJIO upload the result card reports the SOR ledger refresh. When the
refresh failed (`sor.failed`) or some invoices could not be refreshed
(`sor.errors > 0`) the line is an alert (`role="alert"`) telling the operator to
upload the file again.

## Myntra account boundary

Myntra is one marketplace with two isolated seller accounts:

| Data Center tab | Account key | Required seller ID in source column A |
|---|---|---:|
| Myntra (EJ) | `myntra_ej` | `45833` |
| Myntra (VB) | `myntra_vb` | `10708` |

The frontend supplies the account; the importer validates every Order/Return
row before writing and PostgreSQL repeats the protection with constraints. See
`docs/MYNTRA_HANDOFF.md` for mapping and migration details.

## Upload remarks

The post-upload result card, the Upload status board, and the full upload
history all save remarks through:

```text
POST /api/upload/log/:id/remark
body: { "remark": "optional text, up to 500 characters" }
```

`backend/routes/upload.js` validates the numeric log ID, updates the matching
`upload_log` row, and returns the updated `id` and `remark`. A missing row is a
404 and an invalid ID is a 400. The UI must not show a success state until the
response has `{ ok: true }`; on a failed request it must retain the entered
text and display the error.

After a successful save, refresh upload status/history so the remark is visible
without a manual page reload.

## Clearing imported data: retain the evidence

The trash action is restricted to administrators (`DELETE` needs `admin`), so
the status board shows the trash button, and the "click the trash icon" hint in
its subtitle, only to admins; operators see the cards without it. It removes
the selected business data so a corrected file can be imported, but it **must
not delete the upload-history record**.

Before the clear is confirmed, the UI requires a reason. In one transaction the
backend deletes the scoped business rows and marks each affected `upload_log`
record with:

- `data_cleared_at` — when the data was removed;
- `cleared_by` and `cleared_by_email` — the Firebase identity of the
  administrator who removed it;
- `clear_reason` — the supplied explanation;
- `cleared_row_counts` — the number of rows removed from each physical table.

The Upload status board lists cards from every marketplace, so its trash
button clears the **card's** marketplace (`clearUploadData(type,
<card marketplace>, reason)`), never the source selected on the page; the
confirmation names that marketplace. Clearing a Meesho `orders` card while the
Flipkart source is open deletes Meesho orders only. The Meesho *Settlement
(payment)* tab lists `meesho_settlements` cards and the AJIO tab lists
`ajio_invoices` cards. Clearing `meesho_settlements` deletes
`meesho_settlement_items` and rebuilds the order settlement totals in the same
transaction; clearing `ajio_invoices` deletes only AJIO `mp_invoices` rows
(Myntra's stay) and, after the commit, rebuilds the SOR ledger
(`rebuildAjioSorLedger`, reported as `sor` in the response), as
`DELETE /api/mp-settlement/invoices?marketplace=ajio` does.

The original filename, upload time, processed/updated/skipped counts, skipped
row details, and upload remark remain unchanged. The **Upload status board**
only uses active (not-cleared) records; **All upload history** includes them and
has a **Cleared data** status filter. Search also matches the clear reason and
the clearing user's email.

## Knowing whether data is up to date

Uploads is the only page that shows data health: stored row counts, the stored
business-date range and the last successful upload. No other page computes
them. Admin Center → Security & audit links here (**Data & Setup → Uploads**),
and each Admin Center marketplace card's **Uploads** button opens its own
source through `uploadHref` (Myntra VB / EJ with their account). Cocoblu's
button is **SOR uploads** (`/sor/cocoblu`, where its files and Last upload KPI
live), and Shopify has none because Uploads has no Shopify importer. Whether
PostgreSQL is reachable is shown by the global `ServiceStatusBanner` (`/health`
503), not by a data-health panel.

The page distinguishes two dates:

1. **Uploaded at** in **All upload history** is the time the application
   received a specific file. Use it to trace the file, operator remark, and row
   counts.
2. **Current data coverage** is the business-date range presently stored in
   PostgreSQL for the selected marketplace/account. Its **Updated through**
   value is the last business date available in that dataset after all active
   uploads and corrections.

### One calculation: `COVERAGE_SOURCES` and `buildDataCoverage`

`backend/routes/upload.js` exports the frozen `COVERAGE_SOURCES`, the only
alias table between stored data and `upload_log`; the frontend keeps no copy.
Each key is one coverage tile, and its `dataset` names the Uploads importer
that writes it (a key of `DATA_TYPE_KEYS_BY_MARKETPLACE` for that marketplace;
`dataCoverage.test.js` checks this):

| Key | Marketplace | `upload_log.data_type` values | Stored rows (business date) |
|---|---|---|---|
| `orders` | flipkart | `orders` | `orders` where `marketplace` is `flipkart` or NULL (`order_date`) |
| `returns` | flipkart | `returns` | `returns` where `marketplace` is `flipkart` or NULL (`return_requested_date`) |
| `fk_settlement_orders` | flipkart | `fk_settlement_orders`, `fk_settlement` | `fk_settlement_orders` (`payment_date`) |
| `amazon_sale_orders` | amazon | `amazon_sale_orders`, `amazon_order_summary`, `amazon_order_reports` | Amazon `orders` (`order_date`) |
| `amazon_fba_returns` | amazon | `amazon_fba_returns` | Amazon `returns`, `fulfilment_type = 'FBA'` (`return_approval_date`) |
| `amazon_flex_returns` | amazon | `amazon_flex_returns` | Amazon `returns`, `fulfilment_type = 'Flex'` (`return_approval_date`) |
| `amazon_settlement` | amazon | `amazon_settlement` | `amazon_settlement_lines` (`posted_date`) |
| `myntra_ej_orders`, `myntra_vb_orders` | myntra | the key itself | Myntra `orders` of that `seller_account` (`order_date`) |
| `myntra_ej_returns`, `myntra_vb_returns` | myntra | the key itself | Myntra `returns` of that account (`return_requested_date`) |
| `myntra_ej_invoices`, `myntra_vb_invoices` | myntra | the key itself | Myntra `mp_invoices` of that account (`COALESCE(payment_date, invoice_date)`) |
| `meesho_orders` | meesho | `orders` | `orders` where `marketplace = 'meesho'` (`order_date`) |
| `meesho_returns` | meesho | `returns` | `returns` where `marketplace = 'meesho'` (`return_requested_date`) |
| `meesho_settlement` | meesho | `meesho_settlements` | `meesho_settlement_items` (`payment_date`) |
| `ajio_invoices` | ajio | `ajio_invoices` | `mp_invoices` where `marketplace = 'ajio'` (`COALESCE(payment_date, invoice_date)`) |

`ajio_ledger` is not a log type of `ajio_invoices`: the ledger import
(`POST /api/mp-settlement/ledger/upload`) writes `mp_ledger_entries`, not
`mp_invoices`, so it must not date the AJIO invoices tile.

When an importer starts writing a new `upload_log.data_type`, add it to the
matching `logTypes` here; when a new source gets a tile, add a key, a coverage
branch and a tile together.

`GET /api/upload/status` runs one coverage `UNION ALL` (per key: `MIN` / `MAX`
business date and `COUNT(*) AS row_count`; rows without a business date still
count) and one last-upload query over `upload_log` (`status = 'ok'` and
`data_cleared_at IS NULL`, grouped by `LOWER(COALESCE(marketplace,
'flipkart'))` and `data_type`). `buildDataCoverage(coverageRows,
lastUploadRows)` turns both into `dataCoverage`, one entry for every key:

```text
{ marketplace, logTypes, rows, periodStart, periodEnd, lastUploadedAt }
```

`lastUploadedAt` is the newest successful, not-cleared upload with the same
marketplace whose `data_type` is in `logTypes`, so a Meesho `orders` upload
never dates the Flipkart Orders tile.

The response is `{ configured: true, counts, logs, dataCoverage }` (without a
database it stays `{ configured: false, logs: [], counts: {} }`). The old
`lastUploads`, `fkSettlementPeriod` and `dbConnected` fields are gone.
`counts` holds only the five tables no tile owns (`settlements`,
`fk_spf_claims`, `fk_storage_recall`, `fk_ads`, `fk_google_ads`). For the 2026-12 release only
it also carries the legacy keys `orders`, `returns`, `fk_settlement_orders`,
`amazon_orders`, `amazon_fba_returns`, `amazon_flex_returns`,
`amazon_settlement_lines` and the six `myntra_*` keys, copied from the
`dataCoverage` rows without extra SQL, so Uploads tabs opened before the
release do not show `DB: 0 rows`. The endpoint goes through
`reportCacheMiddleware`; `upload_log` and the data tables are version-tracked,
so every import, clear, background job and SOR mirror write invalidates it.
Its queries run on the pool, not in one transaction: importers write their rows
and their `upload_log` record in separate transactions, so one read snapshot
could not pair them anyway. The next refresh (the page refreshes after every
upload, and the cache recomputes once the write counters move) shows the
settled state.

### What reads `dataCoverage`

- **Current data coverage** shows the tiles of the selected source: Flipkart
  Sales / orders, Returns and FK settlement report; Amazon Sale orders, FBA
  returns, Flex returns and Settlement (payment); the selected Myntra EJ or VB
  account's Sales / orders, Returns and Invoice / payment; Meesho Sales /
  orders, Returns and Settlement (payment); AJIO invoices. Any other source
  says *Coverage is not tracked for this source*; it never falls back to the
  Flipkart tiles. Each tile shows the date range,
  *`<rows>` rows in database* and *Last successful upload dd Mon yyyy, hh:mm
  (x h ago)* (`formatUploadTime` in `frontend/src/utils/format.js`), or *No
  active successful upload (cleared uploads excluded)*. Until the first answer
  the panel shows only *Loading coverage…*; without a database it says
  *Database not configured: coverage is unavailable*. A failed refresh shows
  the alert *Could not load data coverage: `<message>`* beside **Refresh
  dates** and keeps the last good tiles.
- **Upload status board**: a card's *DB: `<rows>` rows* chip is the coverage
  entry whose marketplace and `logTypes` match the card. The five tables
  without a tile use `counts`; any other card shows no chip.
- **Refreshes**: `refreshStatus` numbers each request and drops an answer that a newer request
  has superseded, so a slow older `/status` or the previous source's linkage
  health never replaces newer data.
- **Recon health checklist** (Flipkart and Amazon): a step is done when its
  coverage entry has a `lastUploadedAt` (`fk-settlement` reads
  `fk_settlement_orders`; other step keys map `-` to `_`). It no longer scans
  the latest 50 upload logs. Each step label in `GET /api/upload/linkage-health`
  (`backend/routes/uploadHealth.js`) is the label of its Uploads dataset button
  (`backend/tests/uploadChecklistLabels.test.js`).
- **Amazon API sync card** (`AmazonSyncPanel`, Amazon only, below the checklist): progress of the automatic fetch from
  1 April per stream (`GET /api/amazon-sync/status` → `firstFetch`), a note that Flex returns stay a manual upload, the order
  link metrics (`linkage-health` → `amazonLinks`: COD / prepaid, warehouse, reimbursements matched) and, for operator /
  admin, **Run first fetch now** (shown only while the first fetch is not complete; afterwards `POST /api/amazon-sync/run` takes a stream list). It shows how far the API has fetched, not stored row counts or the last manual upload:
  those stay in the coverage tiles and Status Board above. The card does not call the six importer helpers.

Use **Refresh dates** to fetch the latest values; use **Refresh** in All upload
history to fetch the latest file records.

Flipkart Orders and Returns count Flipkart rows only. The former Admin Center
tiles counted every marketplace, so the numbers are lower; no data was removed.

The importer currently stores the source **filename and parsed/audit metadata**,
not the original workbook binary. Therefore a file cleared before this change
cannot be downloaded or reconstructed from the database; it can only be
identified if its `upload_log` record or general audit event survived. Store
original files in private object storage with a checksum only if later download
or source-file forensic recovery is a business requirement.

## Regression checks

The following tests protect the choices, the single upload home, data health
and the remark contract. `uploadDatasetChoices.test.js` checks the allow-list in
`utils/uploadLinks.js` and that UploadPage imports it rather than keeping a
copy, and its **is the only page that runs marketplace importers** case walks
`frontend/src/pages` and `frontend/src/components` and fails if any file other
than `pages/UploadPage.jsx` calls one of the six importer helpers:

`dataCoverage.test.js` protects data health: `buildDataCoverage` returns every
`COVERAGE_SOURCES` key (empty inputs give 0 rows and null dates), turns
`row_count` into a number, scopes `lastUploadedAt` by marketplace (a Meesho
`orders` upload never dates Flipkart Orders; Myntra keys take only Myntra rows)
and takes the newest of every log type of a source. Source guards keep the
Flipkart `(marketplace = 'flipkart' OR marketplace IS NULL)` scope, `row_count`,
the Meesho and AJIO branches and the `/status` cache predicate, and fail if
`/status` brings back `fkSettlementPeriod`, `lastUploads:`, `dbConnected` or
`neft_count`, or if `AdminCenterPage.jsx` calls `fetchUploadStatus` or shows
*Database Health*. A mocked-pool `GET /status` test checks the response shape,
the aux (including `fk_google_ads`) and legacy `counts`, and a cached repeat
read. Further cases check that every source's `dataset` is allowed for its
marketplace, that an `ajio_ledger` upload never dates AJIO invoices, the
Exception Inbox failed-upload link (Uploads source and importer, and the SOR,
Statements, Return Tracking and Profit Analysis importers), and mocked-pool
clears of `meesho_settlements` (totals rebuilt before commit) and
`ajio_invoices` (AJIO-scoped delete, SOR ledger rebuilt after commit).

```powershell
cd backend
npx vitest run tests/uploadDatasetChoices.test.js tests/uploadClearAudit.test.js tests/dataCoverage.test.js --pool=forks --maxWorkers=1 --no-file-parallelism
```

Frontend tests cover `uploadHref`, the `UploadLink` role gate
(`uploadLinks.test.jsx`), the role-aware Myntra empty states
(`myntraUploadHint.test.jsx`), the SOR AJIO Invoice card link
(`sorAjioUploadHome.test.jsx`), the AJIO upload, SOR-refresh alert and
`?dataset=` preselection on Uploads (`uploadPageAjio.test.jsx`), and data
health (`dataHealthHome.test.jsx`): coverage tiles with rows and last upload,
the loading / failed / not-configured states, the Meesho and AJIO tiles,
Status Board chips per card marketplace (and the FK Google Ads count), the
Meesho settlement and AJIO invoice cards and their clears, an older `/status`
answer or the previous source's linkage arriving late, the checklist read from
coverage, the trash button clearing the card's marketplace and showing only to
admins, and Admin Center reading no upload status while linking each card to
its own uploader. Run them and build
the UI after any Uploads-page change:

```powershell
cd frontend
npm test
npm run build
```
