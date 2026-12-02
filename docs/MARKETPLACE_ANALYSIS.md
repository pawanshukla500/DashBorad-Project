# Marketplace Analysis

**Where:** Analytics → **Marketplace Analysis** (`/marketplace-analysis`)
**Who:** every signed-in role can read. Operators and admins import; admins delete.

A library of marketplace reports. You import any export (sales, returns,
settlement, ads, inventory, traffic) from any marketplace. The file is stored
in full and can be searched later. Each report gets key insights,
recommendations and an action plan, and the overview compares marketplaces
using the latest report of each account and type.

This page is separate from the order-level pipeline. Imported reports never
write to `orders`, `returns` or `settlements`, so a one-off export can't
distort reconciliation, outstanding or P&L figures.

## Flow

```text
file (CSV/XLSX, first sheet)
  → spreadsheetWorker (worker thread, raw CSV text, Excel dates as local Date)
  → detectMapping(headers, type)    deterministic header aliases, no guessing
  → analyzeReport(rows, mapping)    totals, ratios, trend, top SKUs, reasons, …
  → buildInsights / buildActionPlan rule-based, thresholds in THRESHOLDS
  → saveReport                      one transaction; rows via forEachDbBatch
```

## Storage

| Table | Grain | Notes |
|---|---|---|
| `mp_analysis_reports` | one imported file | metadata, `headers`, `mapping`, `summary`, `insights`, `action_plan` (JSONB). `UNIQUE (marketplace, seller_account, report_type, file_sha256)`: re-importing the same file is refused with HTTP 409 and the existing report id. |
| `mp_analysis_report_rows` | one row of the file | `data` JSONB (text cells, 500-char cap) plus a lower-case `search_text` (4,000-char cap; the mapped order ID, SKU, state, category, status, reason and product come first, so wide rows never lose them). `ON DELETE CASCADE`. When `pg_trgm` exists, a trigram GIN index makes substring search use an index instead of a scan. |

Migration: `ensureMarketplaceAnalysisSchema()` in `backend/db/initDb.js`
(version `2026.12.mp-analysis-1`, via `runVersionedMigration`, on both startup
paths; it does not bump `CURRENT_SCHEMA_VERSION`). The DDL is in
`backend/services/marketplaceAnalysisStore.js`.

Limits: 25 MB file, 100,000 rows, 200 columns.

Everything the engine stores (cells, header names in `data`, the mapping,
summary text) goes through `cleanStoredText`. PostgreSQL rejects U+0000 in
TEXT/JSONB, and JSONB also rejects an unpaired surrogate (half an emoji at a
length cap). One such character used to fail the whole import. The route must
store its `headers` list through the same function.

## API (`/api/mp-analysis`)

| Method | Path | Purpose |
|---|---|---|
| GET | `/meta` | report types, recognised column aliases, thresholds, limits |
| GET | `/overview?marketplace=` | portfolio comparison, cross-marketplace insights, combined action plan (report-cached) |
| GET | `/reports?q=&marketplace=&type=&from=&to=&page=` | search the library. `q` matches title, file name, notes, marketplace **and row content** (order ID, SKU, …) |
| GET | `/reports/:id` | one report with summary, insights and action plan |
| GET | `/reports/:id/rows?q=&page=` | stored rows, searchable, paged (max 200 per page) |
| POST | `/reports` | multipart `file`, `marketplace`, `reportType`, optional `sellerAccount`, `title`, `notes`; operator/admin |
| DELETE | `/reports/:id` | admin |

## Analysis rules

Columns are recognised by exact header aliases after lower-casing and stripping
punctuation (`FIELD_ALIASES`; the page lists them under **Recognised columns**).
A metric whose column is missing is not computed. In that case the report shows
a "Some analysis was skipped" note instead of a guessed value. When every
column is recognised, the notes on rows or figures the rules leave out
(withdrawn returns, placeholder dates, a month with no rows, line-level IDs)
come under "How this file was read", with no advice to rename a column.

- **Units** come only from a quantity column (`units sold`, `units ordered`,
  `quantity purchased`, `qty`, …). Without one, `totals.quantity` is `null`,
  never a row count. `summary.basis` records what each count measures.
- **Returns.** A sales file uses its returned-units column, otherwise its order
  status. Cancelled orders never shipped, so they are left out of both sides of
  the return rate (`totals.cancelledQty`, `ratios.cancellationRate`). "Return
  cancelled/rejected" counts as a sale. Without a quantity column, status
  returns are counted in order lines and the insight says so. A returns file
  counts its returned-units column, then its quantity column, then one per row
  (`basis.returns = 'rows'`). It reads its return status before the order
  status: a row whose return was cancelled or rejected, or whose pick-up was
  cancelled, never came back, so it is left out of every figure and counted in
  `totals.withdrawnReturns` (the note says how many). A plain "Cancelled" is a
  withdrawn return only in a return-status column: in an order, item or plain
  status column it is an RTO or a cancelled order whose goods came back, so it
  still counts.
- **Orders** (`totals.orders`, `ratios.avgOrderValue`) count distinct
  order-level IDs. "Order Item ID", "Order Line ID" and "Sub Order No" number
  lines: a file with both uses its Order ID, and a file with only a line ID
  gets no order count (the note says why).
- **Refund rate** (`ratios.refundRate`) is refunded value ÷ sales value. It is
  reported in its own words, never as a unit return rate, and the note says
  why there is no unit rate: no returned-units or status column, a status
  column with no return status, or returned units without units sold.
- **Fees and refunds** are summed with their signs, so a fee reversal on an RTO
  nets off. The total is then oriented by its sign. They are never `abs()`-ed
  per row.
- **Dates.** The date column follows the report type: Return Date for returns
  and Settlement/Payment Date for settlement, before the generic Order Date.
  A text d/m/y column is settled once: a value whose day or month part is above
  12 fixes the order for the whole column (also with a time after a comma, as
  in "3/4/2026, 10:00:00 AM"). When no value settles it, or when values
  disagree, those dates are left unread and the note says why. "Mar 2026"
  / "2026-03" cells are whole months. Bare numbers in a "Month"/"Day" column are
  not dates. A date up to 1970-01-05 is Myntra's placeholder for no date (the
  rule in `myntraUpload.js`): the row is left out of the period and trend, and
  the note counts it.
- **Stock** is each SKU's latest dated snapshot, not the sum of snapshots.

| Insight | Fires when | Recommendation |
|---|---|---|
| Return rate | returned ÷ shipped units (sold − cancelled) ≥ 20% (critical ≥ 30%) | fix listing/size chart/QC for the top returned SKUs |
| Refund rate | no unit return data, and refunded value ≥ 20% of sales value (critical ≥ 30%) | same fix, worded as a value ratio |
| Return hotspots | a SKU with ≥ 5 shipped units returns ≥ 35% | per-SKU listing and QC review |
| Dominant reason | one reason ≥ 30% of ≥ 10 returns | size / quality / image fix chosen from the reason text |
| Concentration | top 5 SKUs ≥ 60% of revenue | protect hero stock, grow the next tier |
| Trend | two latest complete periods: ≤ −15% / ≥ +20%. Monthly: the two calendar months before the latest one. The latest month is never compared, the first counts only if the file starts on the 1st, and a month with no rows is not compared (it may be missing from the export; the note names it). Short files (≤ 62 days): the 7 days before the latest day vs the 7 before those | investigate drops / feed growth |
| Returns trend | returns files: returned units up ≥ 20% between complete periods | find the SKUs/reasons that grew |
| Fee burden | fees ≥ 30% of revenue (critical ≥ 40%) | rate audit, re-price low-margin SKUs |
| Realisation | settled < 65% of sales value | chase outstanding, dispute clawbacks |
| ACoS / CTR | ad cost ≥ 30% of ad sales (critical ≥ 50%); ad spend with no attributed sales is critical on its own; CTR < 0.3% on ≥ 1,000 impressions | cut non-converting spend; fix main image/title |
| Dead stock / stock-out | stock ≥ 10 with no sales; stock < 7 days of cover over a dated span (skipped, with a note, when the file has no date range) | liquidate; replenish now |

Concentration, trend, fee burden, realisation and order value use the revenue
column, so they run only on sales, settlement, traffic and other reports. In a
returns file that column is the value of goods that came back.

Actions carry a horizon (`now`, `week`, `month`). The action plan groups them
by horizon, puts the most severe first and removes duplicates. The checklist
state is kept per report in the viewer's browser (`localStorage`).

### Overview

`buildPortfolioOverview(reports, { totalReports })` keeps the newest report of
each marketplace × seller account × report type. Upload times are compared as
times, not as text. Sales, settlement, returns and ads reports describe the
same orders, so each metric comes from one report type per account, never
their sum:

| Metric | Source, in order |
|---|---|
| Revenue, units | sales → settlement → traffic (the first report with the column) |
| Returns | the sales report's own returns; otherwise a returns report's units against the sales report's shipped units, only when both exist |
| Fees, fee rate | settlement → sales; the fee rate uses that report's own revenue |
| Ad spend / sales | ads |

The accounts of one marketplace are then added up. `sources` on each
marketplace row names the report types used. The overview flags return rates
at least 1.5× the portfolio average (and at least 20%), ad spend with no
attributed sales, and fee-rate gaps of 10 points or more between channels.
`reportCount` is `totalReports` (the whole library) when the caller passes it.

## Tests

- `backend/tests/marketplaceAnalysis.test.js` covers mapping, every insight rule, dates, storage sanitising and the portfolio overview, with a regression test for each review finding.
- `backend/tests/marketplaceAnalysisRoutes.test.js` covers import, validation, 409 duplicates, search filters and paging.
- `backend/tests/marketplaceAnalysisPostgres.test.js` covers a real PostgreSQL schema run: batched insert of 7,000 rows, row-content search, LIKE escaping, cascade delete and the CHECK constraint. It runs in CI's PostgreSQL job.
- `frontend/src/__tests__/marketplaceAnalysisPage.test.jsx` covers jsdom renders: the empty state, role gating, the report view, the checklist, URL search and the duplicate-import flow.
