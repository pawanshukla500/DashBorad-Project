# Marketplace Analysis

**Where:** Analytics → **Marketplace Analysis** (`/marketplace-analysis`)
**Who:** every signed-in role can read. Operators and admins import; admins delete.

A library of marketplace reports. You import any export (sales, returns,
settlement, ads, inventory, traffic) from any marketplace. The file is stored
in full and can be searched later. Each report gets key insights,
recommendations and an action plan, and the overview compares marketplaces
using the latest report of each type.

This page is separate from the order-level pipeline. Imported reports never
write to `orders`, `returns` or `settlements`, so a one-off export can't
distort reconciliation, outstanding or P&L figures.

## Flow

```text
file (CSV/XLSX, first sheet)
  → spreadsheetWorker (worker thread, raw CSV text, Excel dates as local Date)
  → detectMapping(headers)          deterministic header aliases, no guessing
  → analyzeReport(rows, mapping)    totals, ratios, trend, top SKUs, reasons, …
  → buildInsights / buildActionPlan rule-based, thresholds in THRESHOLDS
  → saveReport                      one transaction; rows via forEachDbBatch
```

## Storage

| Table | Grain | Notes |
|---|---|---|
| `mp_analysis_reports` | one imported file | metadata, `headers`, `mapping`, `summary`, `insights`, `action_plan` (JSONB). `UNIQUE (marketplace, seller_account, report_type, file_sha256)`: re-importing the same file is refused with HTTP 409 and the existing report id. |
| `mp_analysis_report_rows` | one row of the file | `data` JSONB (text cells, 500-char cap) plus a lower-case `search_text`. `ON DELETE CASCADE`. When `pg_trgm` exists, a trigram GIN index makes substring search use an index instead of a scan. |

Migration: `ensureMarketplaceAnalysisSchema()` in `backend/db/initDb.js`
(version `2026.12.mp-analysis-1`, via `runVersionedMigration`, on both startup
paths; it does not bump `CURRENT_SCHEMA_VERSION`). The DDL is in
`backend/services/marketplaceAnalysisStore.js`.

Limits: 25 MB file, 100,000 rows, 200 columns.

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
a "Some analysis was skipped" note instead of a guessed value.

| Insight | Fires when | Recommendation |
|---|---|---|
| Return rate | returned/sold units ≥ 20% (critical ≥ 30%) | fix listing/size chart/QC for the top returned SKUs |
| Return hotspots | a SKU with ≥ 5 units returns ≥ 35% | per-SKU listing and QC review |
| Dominant reason | one reason ≥ 30% of ≥ 10 returns | size / quality / image fix chosen from the reason text |
| Concentration | top 5 SKUs ≥ 60% of revenue | protect hero stock, grow the next tier |
| Trend | last complete period vs the one before: ≤ −15% / ≥ +20% (the latest, possibly partial, period is ignored) | investigate drops / feed growth |
| Fee burden | fees ≥ 30% of revenue (critical ≥ 40%) | rate audit, re-price low-margin SKUs |
| Realisation | settled < 65% of sales value | chase outstanding, dispute clawbacks |
| ACoS / CTR | ad cost ≥ 30% of ad sales (critical ≥ 50%); CTR < 0.3% on ≥ 1,000 impressions | cut non-converting spend; fix main image/title |
| Dead stock / stock-out | stock ≥ 10 with no sales; stock < 7 days of cover | liquidate; replenish now |

Actions carry a horizon (`now`, `week`, `month`). The action plan groups them
by horizon, puts the most severe first and removes duplicates. The checklist
state is kept per report in the viewer's browser (`localStorage`). The overview
compares each marketplace with the portfolio. It flags return rates at least
1.5× the portfolio average (and at least 20%), and fee-rate gaps of 10 points
or more between channels.

## Tests

- `backend/tests/marketplaceAnalysis.test.js` covers mapping, every insight rule, dates and the portfolio overview.
- `backend/tests/marketplaceAnalysisRoutes.test.js` covers import, validation, 409 duplicates, search filters and paging.
- `backend/tests/marketplaceAnalysisPostgres.test.js` covers a real PostgreSQL schema run: batched insert of 7,000 rows, row-content search, LIKE escaping, cascade delete and the CHECK constraint. It runs in CI's PostgreSQL job.
- `frontend/src/__tests__/marketplaceAnalysisPage.test.jsx` covers jsdom renders: the empty state, role gating, the report view, the checklist, URL search and the duplicate-import flow.
