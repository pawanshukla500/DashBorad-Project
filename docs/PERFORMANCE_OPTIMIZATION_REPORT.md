# Performance and reconciliation fixes (December 2026)

Numbers: [`PERFORMANCE_BENCHMARK_RESULTS.md`](PERFORMANCE_BENCHMARK_RESULTS.md).
Calculation: [`ORDER_WISE_RECONCILIATION.md`](ORDER_WISE_RECONCILIATION.md) and
[`MARKETPLACE_DEDUCTION_MAPPING.md`](MARKETPLACE_DEDUCTION_MAPPING.md).
Tests: [`RECONCILIATION_TEST_REPORT.md`](RECONCILIATION_TEST_REPORT.md).

## Slow loading: root causes and fixes

Each was reproduced on synthetic data before it was changed.

| Root cause | Fix | Files |
|---|---|---|
| Order detail and search filtered `unified_settlements` by item id only, so its Amazon branch aggregated the whole ledger | restrict the branch by order id | `routes/data.js` |
| Flipkart ledger had no index on `order_id` | `ix_fko_order_id` | `db/initDb.js` |
| Orders list joined and sorted every order to show 50 | pick the page's ids first; `ix_orders_list_sort` | `routes/data.js` |
| Returns list matched an order for every return to show 50 and to count | newest-first index; unfiltered counts with two hash joins | `routes/data.js` |
| Category filter ran four lookups per order | one set-based lookup | `services/categorySql.js`, `routes/data.js` |
| Every reconciliation page, filter and export priced the whole history again (36 s for page 2 on 280,000 orders) | summary and sort order kept per data version; a page reads only its own orders | `services/feeAudit.js` |
| Fee audit re-parsed stored ISO dates millions of times | skip the parse for ISO dates | `utils/dateNormalizer.js` |
| Monthly statement built one group per order to count sales and returns it never returned | group straight to months | `routes/data.js` |
| Dashboard, sales and return charts ran text rules and labels on every order | group on raw columns, then apply them to the groups | `routes/data.js` |
| Profit & Loss ran seven full joins | two passes (totals, SKUs), added up once before grouping | `routes/data.js` |
| Outstanding orders page looped the returns view once per order | keep the sort and `LIMIT` outside the join | `routes/reconcile.js` |
| Aggregates spilled to temporary files at `work_mem` 16MB | `PG_WORK_MEM` 64MB for API sessions | `docker-compose.production.yml` |

Already in place from upstream and kept: the Outstanding orders count, the
shared Redis report cache, its invalidation and its concurrency gate. No second
cache was added.

The fee audit's loops over a full history now pause every 500 orders, so health
checks and other requests are answered while it computes. Its memory use on a
large history is unchanged: every order is still held at once.

## Indexes

Migration `2026.12.lookup-indexes-2`, built with `CREATE INDEX CONCURRENTLY`
after startup, so reads and writes continue:

| Index | On | Why |
|---|---|---|
| `ix_orders_list_sort` | `orders (order_date DESC NULLS LAST, order_item_id, id)` | the list's sort order; 8.3 s to 93 ms |
| `ix_fko_order_id` | `fk_settlement_orders (order_id)` | order search and detail read the ledger by order id |
| `ix_returns_list_sort` | `returns (return_requested_date DESC NULLS LAST)` | the returns page reads its first rows from the index |

No table and no column was added. No data is rewritten.

## Reconciliation and drawer: what was wrong

| Finding | Fix |
|---|---|
| A fee reversal on an Amazon or Myntra refund row was shown and exported as a second charge (`ABS()` in `unified_settlements`) | the view keeps the sign |
| The drawer showed actual fees without the expected amounts, and a narrower audit than the engine computes | `statement` in the order response and an expected-vs-actual table |
| The settlement cycle table applied Flipkart's sign to every marketplace | one convention: money to the seller positive |
| Several returned fields had no row in the drawer (other marketplace fees, installation, tech visit, claims, adjustments) | rows added |
| Switching orders quickly could show an earlier order's answer | superseded answers are dropped |
| An unclassified Amazon deduction raised no fee signal | it does now |

Checked and left as it is:

- Order identity: `orders.order_item_id` is unique, and Meesho is scoped by
  seller account.
- The rate card is read outside the drawer's snapshot: rate cards are
  effective-dated and it is the same loader Payment Check uses.
- Stale money after a change: the report cache is keyed on the data version and
  the browser clears its read cache after a write; another open tab can lag by
  its own short cache.

## Caching

The report cache is unchanged. Added: the reconciliation computation is kept in
the API process per data version, so an upload, settlement or rate-card change
starts it again. With more than one API instance each computes its own.

## Deploy notes

- The first request after the deploy that reads a new index may run before the
  concurrent build finishes; it is only slower until then.
- The view change applies at startup.
- **New alerts:** the first Amazon settlement import after the deploy can raise
  fee signals for deductions that were already going unclassified.
- `work_mem` 64MB is per sort or hash step. Lower it with `PG_WORK_MEM` if the
  server swaps.

## Migration and rollback

Nothing destructive, and no source data changes; the only recalculation is the
derived settlement totals (below), rehearsed on a throwaway copy of production's
source tables. The deploy still takes its usual backup.

| To undo | Do |
|---|---|
| the code and the view | revert the pull request and deploy; the view is replaced at startup |
| the indexes | `DROP INDEX CONCURRENTLY` for each of the three names; safe to leave in place |
| `work_mem` | set `PG_WORK_MEM` to `16MB` and restart the app container |

`2026.12.reversal-netting-1` recomputes `order_settlement_totals` once, after
the API is ready, so that Amazon and Myntra fee reversals are netted. It reads
the settlement rollups and summaries (not the raw Amazon ledger) in one
transaction; readers keep the old totals until it commits, and imports wait on
the rebuild lock. It writes only that derived table. Rolling the code back needs
no step: the next import rebuilds the totals with the older expression.

### Rehearsal (2026-12-28)

The columns the totals are built from were copied, read-only, into a temporary
local PostgreSQL 17 database, which was deleted afterwards.

| Check | Result |
|---|---|
| `master`'s expression over the copy | reproduces the stored production totals exactly, so a rollback restores them |
| the recalculation (`finishReversalNettingRebuild`) | 23 s, recorded in `schema_version`; a second start does nothing |
| a read while it ran | under 1 s, old totals |
| an import refresh started while it ran | waited for the lock, finished 43 s after it started |
| after it | net bank receipt and refunds unchanged on every row, Flipkart and Meesho rows unchanged, source tables unchanged |

Not covered: a restore of the deploy's backup dump, the API serving traffic
beside it, and production hardware. The local run had `fsync` off and a faster
disk, so expect it to take longer on the server.

## Limits and follow-ups

- Cold Profit & Loss, statements, sales charts, Outstanding orders and the first
  reconciliation of a data version
  remain above the targets (see the benchmark).
- Profit & Loss and the monthly statement leave out Amazon's and Myntra's
  "other fee" column (the order drawer lists it).
- Myntra, Meesho and Ajio unknown charges raise no fee signal.
- The SKU return summary returns every SKU in one response.
