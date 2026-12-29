# Stored report totals: design

Status: **phases 1 and 2 built** (`backend/services/reportStore.js`,
`backend/services/orderFacts.js`, `backend/db/reportStoreMigration.js`, migrations
`2026.12.report-store-1` and `2026.12.report-store-2-<row digest>`), phase 3 not approved. Follows the "Cold-load query rewrite" section of
[`PERFORMANCE_BENCHMARK_RESULTS.md`](PERFORMANCE_BENCHMARK_RESULTS.md); the times below are trials
against `master` at `7995bd7`, and the measured results of the built phases are in that file.

**Built on PR 218** (settlement totals per seller). It replaces
`order_settlement_totals` with `order_settlement_totals_by_seller`, keyed
`(order_item_id, order_scope)`, and every join to orders goes through `orderTotalsSql` in
`backend/services/orderScopeSql.js`. The tables below use that table and that join, never
`order_item_id` alone. The times in this document were measured without it.

## Recommendation

Add derived tables that reports read **only when nothing they are built from has changed**;
otherwise the report runs today's query. A stale figure is therefore never shown: the worst
case is today's speed. Build in three separate PRs, in this order:

1. Settlement day totals (statements, settlement trend).
2. One report row per order (Profit & Loss, Outstanding orders, sales charts).
3. Stored reconciliation results (first Flipkart reconciliation).

## Expected gain

800,000 synthetic orders, PostgreSQL 17, local machine shared with other work (load 2 to
10, so absolute times move). "Today" is a cold API request. "Stored" is the trial query
against a trial table, without API overhead; it will be measured again through the API.

| Report | Today | Stored | Target | Phase |
|---|---|---|---|---|
| Monthly statement | 10.7 s | about 0.2 s | 3 s | 1 |
| Settlement trend | 8.5 to 9.8 s | under 0.1 s | 1 s | 1 |
| Sale statement | 15 s | about 6 s after phase 1, under 0.5 s after 2 | 3 s | 1 + 2 |
| Profit & Loss | 7.6 s | about 2.5 s (two queries, 1.3 s and 2.3 s, run together) | 3 s | 2 |
| Outstanding orders, a page and its count | 2.3 s | about 0.2 s | 1 s | 2 |
| Sales trend | 1.7 s | 0.3 s | 1 s | 2 |
| Brand sales | 2.3 s | 0.15 s | 1 s | 2 |
| Dashboard summary, top products, top SKUs by brand | 2.1 to 3.3 s | not tried; expected under 1 s | 1 to 3 s | 2 |
| Flipkart reconciliation, first computation | 20 to 26 s | about 0.5 s (status sums 0.14 s, then price one page) | 3 s | 3 |

Profit & Loss is the tight one. Production (2 vCPUs) has been slower than this machine for
it, so expect it to **miss 3 s there** even after phase 2; a further step would be pre-grouped
monthly totals by SKU, decided on the measured result.

Not covered: return trend (built from returns, 1.4 s against 1 s) and the Payment Check
tabs Fee breakdown, By month and Order issues (`computeFeeAudit`, 17 to 33 s), which add up
different figures.

## How a stored table stays correct

One mechanism for all three.

- `report_store_dirty (store, xid)`, primary key on both. Each source table has
  statement-level `AFTER INSERT / UPDATE / DELETE` and `TRUNCATE` triggers that insert one
  mark per store and transaction (`ON CONFLICT DO NOTHING`). The mark commits or rolls back
  with the write, and two writers never wait for each other. Uploads, deletes, scripts, the
  Amazon sync and manual SQL are all seen, without any of them calling anything.
- `report_store_state (store, code_version, built_at)`. A build by different code is not
  used, so a deploy that changes a calculation rebuilds.
- **Read:** in one `REPEATABLE READ` transaction, check that the store has no mark, the code
  version matches and every source still has its trigger enabled, then read it. If not, or if
  the store cannot be read at all, run today's query.
- **Several queries, one response:** they share one snapshot (`readTogether`, using
  `pg_export_snapshot`), so their figures belong together and are all stored or all live.
  Connections are taken one response at a time and never more than `PG_POOL_MAX`, so responses
  cannot deadlock on a small pool.
- **Rebuild:** in the background of the API process (only where schema migrations run), one at
  a time (session advisory lock taken before the transaction starts), under the report compute
  gate, once the marks have not changed for one 20 s check. In one `REPEATABLE READ`
  transaction: delete the marks it can see, rebuild, record the code version. A write that
  commits during the build keeps its mark, so the store stays dirty and is built again. A
  failed build rolls back, keeps the marks and is retried after 5 minutes.

| Event | Result |
|---|---|
| Upload of orders, returns, settlements or invoices | marked; live queries until rebuilt |
| Delete or "clear data" (including `TRUNCATE`) | marked; same |
| Re-settlement, Amazon report replacing a settlement | marked; the rebuild sums what is there now, so nothing is counted twice |
| Rate card publish or rollback | marks reconciliation only |
| SKU master or catalog COGS edit | marks the per-order table |
| Deploy | code version differs; rebuilt after startup |
| Database restore | marks and data restore together; a restore that skips triggers needs one "mark all" (runbook) |

**The limit:** after an upload, and for about a minute after it ends, reports are as slow as
today. Figures that depend on today's date (ageing) are never stored.

## The tables

### 1. `report_settlement_days`

One row per marketplace, seller account, payment date and sign of the bank and sale amounts:
the sums the monthly statement, the sale statement's cash view and the settlement trend take
from `unified_settlements`. At 800,000 synthetic orders it holds about 1,900 rows and is built
in under 30 s. It is rewritten whole, being that small.

- Raw sums are stored; the fee sign rules stay in the report code, and the same SQL runs over
  the store and over the view.
- "Orders settled in the month" is a distinct count, so `report_settlement_month_items` holds
  it per month for each filter a statement offers (all, marketplace, seller account).
- Sources: the view's tables (`fk_settlement_orders`,
  `amazon_settlement_reporting_rollups`, `mp_invoices`, `meesho_payment_postings`,
  `meesho_suborder_rollup`, `meesho_settlement_items`, `orders`, `returns`).
- Also one partial index for the sale statement's non-order Amazon lines
  (1.1 s to 1 ms in the trial), built `CONCURRENTLY`.

### 2. `report_order_facts`

One row per order (two when an order has two returns, as the live join has): the columns the
reports read from `orders` under the same names (so `buildWhere` is unchanged), the settlement
totals and return fields prefixed `s_` and `ret_`, and the looked-up master category, master
SKU, weight slab, COGS, unmerged and unsettled flags. At 800,000 synthetic orders it takes
about 300 MB with its two indexes and 26 s to build. Sources: `orders`, `returns`,
`order_settlement_totals_by_seller`, `sku_master`, `vb_sku_master`, `catalog_cogs`, the Meesho
payment tables.

- A report writes its SQL once: `LIVE_ORDERS` and `STORED_ORDERS` (`orderFacts.js`) give it the
  `FROM` clause over the aliases `o`, `s` and `ret`.
- A rebuild compares a digest per row and rewrites only the rows that changed.
- The row's definition is part of the migration version, so a change to it drops and recreates
  the table and the builder fills it again.
- Read by: dashboard summary, sales trend, top products, brand sales, top SKUs by brand, Profit
  & Loss, the sales half of the sale statement, Outstanding orders (not when searched).

One wide table rather than one total per report: every filter combination keeps working,
and Profit & Loss by SKU cannot be pre-grouped by date without being nearly as large.
Outstanding orders with a search text keeps today's query.

### 3. `report_reco_orders`

One row per Flipkart or Shopsy order: status, difference, and each particular's expected
and actual amount in paise, written by the **same** `reconcileRow` that prices today, in
chunks of 20,000 orders so memory stays bounded. The summary becomes an SQL `GROUP BY`;
the page is priced again from its ids, which the code already does. Trial: 88 MB for
280,000 orders, status sums in 0.14 s. A build prices everything again (about 20 s of
background work, more with rate cards). Sources: `orders`, `returns`,
`fk_settlement_orders`, `order_settlement_totals_by_seller`, the six `rc_*` tables. Category is
joined at read time. Searching one order id stays live.

## Cheaper options considered

- **Longer report cache.** Entries are already checked against the database's write
  counters, yet expire after 10 minutes, so a person pays the cold time even when nothing
  changed. Raising `REPORT_CACHE_TTL_MS` is a setting, not code. It does not help the first
  load after an upload or a new filter. Worth doing alongside this.
- **Recompute default views after each upload.** No schema change, but filtered views stay
  slow and it spends the same CPU.
- **Materialized views.** Same staleness problem, and a definition change means drop and
  recreate. Plain tables follow `order_settlement_totals`.

## Migration, rehearsal and rollback

- Versioned migration per phase (`2026.12.report-store-1` and on) through
  `runVersionedMigration`; no `CURRENT_SCHEMA_VERSION` bump. It only adds tables, triggers
  and (phase 1) one index. Creating a trigger blocks writes to that table for a moment,
  under `lock_timeout`. Tables fill after the API is ready; until then reports run live.
- Old code ignores the new objects, so it is backward compatible both ways.
- **Rehearsed 2026-12-28** (phases 1 and 2) on a restored production backup in an isolated
  local database, deleted afterwards. The archive restored without errors. Both migrations
  applied and left the source tables unchanged row for row. The previous release answered
  every report request identically before and after them; the new code answered the same, with
  the stores read, apart from the order of top SKUs with equal revenue (identical once the
  previous code has the same tie-break). Both rollbacks below ran and left nothing behind.
- Rollback: revert the PR. The triggers then only add a mark row per write transaction. To
  remove everything (no source data is touched; the phase 1 index may stay):

  ```sql
  BEGIN;
  DO $$ DECLARE t record; BEGIN
    FOR t IN SELECT tgrelid::regclass AS source, tgname FROM pg_trigger WHERE tgname LIKE 'report\_mark\_%'
    LOOP EXECUTE format('DROP TRIGGER %I ON %s', t.tgname, t.source); END LOOP;
  END $$;
  DROP FUNCTION report_store_mark();
  DROP TABLE IF EXISTS report_order_facts, report_settlement_days, report_settlement_month_items,
    report_store_state, report_store_dirty;
  DELETE FROM schema_version WHERE version LIKE '2026.12.report-store-%';
  COMMIT;
  ```

  For phase 2 alone, with phase 1 left in place:

  ```sql
  DO $$ DECLARE t record; BEGIN
    FOR t IN SELECT tgrelid::regclass AS source FROM pg_trigger WHERE tgname = 'report_mark_order_facts'
    LOOP EXECUTE format('DROP TRIGGER report_mark_order_facts ON %s', t.source); END LOOP;
  END $$;
  DROP TABLE report_order_facts;
  DELETE FROM report_store_state WHERE store = 'order_facts';
  DELETE FROM report_store_dirty WHERE store = 'order_facts';
  DELETE FROM schema_version WHERE version LIKE '2026.12.report-store-2-%';
  ```

## Tests

Real-PostgreSQL tests: stored equals live for each filter; a write marks the store and the
report falls back (insert, update and delete for both stores, truncate for the day totals only);
a write during a rebuild leaves it dirty; a write
between two queries of one response shows in neither (each multi-query report); an analyzed, empty
order table builds without reading itself back; a different code version or a disabled trigger is
ignored. A drift test walks the
dependencies of the view and of the order row's query and fails if a table under them has no
trigger; a report that reads a column the order table lacks fails the test too
(`backend/tests/reportStorePostgres.test.js`).
