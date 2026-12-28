# Performance benchmark results (December 2026)

## Method

- PostgreSQL 17 on a local test machine (not the production server), one API
  process, Redis for the shared report cache.
- Synthetic data only: 800,000 orders, 344,000 returns, 284,000 Flipkart
  settlement rows, 505,000 Myntra invoice rows, 1.63 million Amazon settlement
  lines, Meesho rows and rate cards.
- **Before** is `master` without the three new indexes, `work_mem` 16MB.
  **After** is this change, `work_mem` 64MB.
- **Cold** skips the report cache (database buffers warm), 3 runs. **Warm**
  repeats the same URL, 10 runs. Values are median / p95.
- Queries, buffer blocks and temporary blocks are from `pg_stat_statements`
  for one cold request.
- Absolute times depend on the machine. Production has 2 vCPUs.

## Before and after, 800,000 orders

| Endpoint | Cold before | Cold after | Warm before | Warm after | Queries | Blocks | Temp blocks | Response |
|---|---|---|---|---|---|---|---|---|
| `summary` | 6.6 s / 6.7 s | 4.7 s / 4.7 s | 2 ms / 3 ms | 2 ms / 3 ms | 1 → 1 | 1022k → 248k | 2703 → 0 | 609 B |
| `summaryFk` | 2.1 s / 2.1 s | 2.0 s / 2.0 s | 1 ms / 1 ms | 1 ms / 1 ms | 1 → 1 | 504k → 504k | 4083 → 0 | 625 B |
| `summaryMonth` | 1.2 s / 1.2 s | 1.1 s / 1.2 s | 1 ms / 1 ms | 1 ms / 1 ms | 1 → 1 | 326k → 326k | 0 → 0 | 618 B |
| `salesTrend` | 2.9 s / 3.0 s | 2.2 s / 2.2 s | 1 ms / 2 ms | 1 ms / 2 ms | 1 → 1 | 1017k → 243k | 3337 → 0 | 845 B |
| `topProducts` | 4.5 s / 5.6 s | 2.1 s / 2.1 s | 2 ms / 2 ms | 2 ms / 4 ms | 1 → 1 | 1017k → 243k | 2562 → 0 | 1.4 kB |
| `brandSales` | 6.5 s / 6.5 s | 3.9 s / 3.9 s | 2 ms / 3 ms | 2 ms / 3 ms | 3 → 3 | 2033k → 486k | 5862 → 0 | 4.3 kB |
| `brandTopSkus` | 4.8 s / 5.0 s | 4.2 s / 4.2 s | 3 ms / 4 ms | 2 ms / 3 ms | 1 → 1 | 1022k → 248k | 9869 → 0 | 22.1 kB |
| `ordersPage1` | 8.3 s / 8.5 s | 93 ms / 126 ms | 8.4 s / 8.6 s | 71 ms / 98 ms | 28 → 29 | 1023k → 2k | 3089 → 0 | 59.4 kB |
| `ordersPage50` | 8.5 s / 8.5 s | 74 ms / 76 ms | 8.5 s / 8.7 s | 65 ms / 79 ms | 28 → 29 | 1023k → 2k | 3089 → 0 | 59.4 kB |
| `ordersFk` | 2.5 s / 2.5 s | 49 ms / 52 ms | 2.7 s / 2.9 s | 43 ms / 55 ms | 14 → 15 | 249k → 1k | 9127 → 0 | 59.6 kB |
| `filters` | 1.7 s / 1.7 s | 1.9 s / 2.0 s | 1 ms / 1 ms | 1 ms / 1 ms | 1 → 1 | 76k → 76k | 0 → 0 | 801 B |
| `returnTrend` | 2.7 s / 2.7 s | 2.8 s / 2.8 s | 2 ms / 3 ms | 2 ms / 3 ms | 1 → 1 | 233k → 214k | 2993 → 0 | 1.2 kB |
| `returnReasons` | 939 ms / 951 ms | 904 ms / 908 ms | 1 ms / 1 ms | 1 ms / 1 ms | 1 → 1 | 233k → 233k | 2847 → 0 | 266 B |
| `returnTypes` | 1.9 s / 2.0 s | 2.0 s / 2.0 s | 1 ms / 1 ms | 1 ms / 1 ms | 1 → 1 | 213k → 213k | 3538 → 0 | 131 B |
| `returnsPage1` | 4.0 s / 4.0 s | 843 ms / 872 ms | 3.9 s / 4.0 s | 778 ms / 793 ms | 2 → 2 | 1398k → 108k | 3203 → 0 | 20.6 kB |
| `skuReturnSummary` | 9.9 s / 10.1 s | 8.5 s / 8.9 s | 602 ms / 616 ms | 717 ms / 797 ms | 2 → 1 | 233k → 233k | 14147 → 0 | 45.8 MB |
| `profitAnalysis` | 30.1 s / 31.2 s | 22.9 s / 23.3 s | 3 ms / 7 ms | 4 ms / 7 ms | 11 → 11 | 6943k → 2302k | 54816 → 27795 | 65.9 kB |
| `outstandingSummary` | 10.2 s / 10.4 s | 9.3 s / 10.2 s | 2 ms / 2 ms | 2 ms / 2 ms | 9 → 9 | 1692k → 987k | 18573 → 16689 | 10.2 kB |
| `outstandingOrders` | 1.3 s / 1.3 s | 1.3 s / 1.3 s | 1.3 s / 1.4 s | 1.3 s / 1.6 s | 2 → 2 | 983k → 983k | 3952 → 0 | 22.0 kB |
| `outstandingInvoices` | 177 ms / 195 ms | 211 ms / 261 ms | 177 ms / 181 ms | 256 ms / 444 ms | 2 → 2 | 31k → 31k | 0 → 0 | 103 B |
| `settlementSummary` | 4.5 s / 4.5 s | 1.9 s / 2.0 s | 1 ms / 1 ms | 1 ms / 4 ms | 2 → 2 | 1017k → 243k | 0 → 0 | 303 B |
| `settlementTrend` | 7.5 s / 7.6 s | 7.8 s / 7.9 s | 2 ms / 2 ms | 2 ms / 2 ms | 1 → 1 | 358k → 358k | 0 → 0 | 1.1 kB |
| `unsettledSummary` | 857 ms / 859 ms | 827 ms / 837 ms | 1 ms / 2 ms | 1 ms / 2 ms | 2 → 2 | 63k → 63k | 0 → 0 | 1.1 kB |
| `monthlyStatement` | 16.6 s / 17.8 s | 14.3 s / 14.6 s | 2 ms / 2 ms | 2 ms / 2 ms | 8 → 8 | 358k → 358k | 13760 → 45635 | 16.8 kB |
| `saleStatement` | 16.9 s / 17.0 s | 17.4 s / 17.9 s | 2 ms / 3 ms | 2 ms / 10 ms | 6 → 6 | 447k → 447k | 12144 → 12136 | 5.1 kB |
| `recoFkPage1` | 40.4 s / 41.6 s | 97 ms / 27.7 s | 4 ms / 6 ms | 4 ms / 13 ms | 15 → 14 | 2512k → 2512k | 8880 → 0 | 85.9 kB |
| `recoFkPage2` | 38.0 s / 38.1 s | 87 ms / 100 ms | 3 ms / 5 ms | 3 ms / 10 ms | 14 → 13 | 2507k → 1k | 8879 → 0 | 85.9 kB |
| `feeAuditFk` | 7 ms / 50.6 s | 6 ms / 33.4 s | 2 ms / 3 ms | 3 ms / 4 ms | 14 → 15 | 2505k → 2512k | 8879 → 0 | 38.1 kB |
| `feeAuditFkMonth` | 5 ms / 11.3 s | 6 ms / 9.1 s | 2 ms / 3 ms | 2 ms / 3 ms | 13 → 13 | 1942k → 1942k | 0 → 0 | 33.5 kB |
| `feeAuditMyntra` | 5 ms / 30.0 s | 5 ms / 16.9 s | 2 ms / 2 ms | 2 ms / 4 ms | 16 → 16 | 2514k → 2514k | 0 → 0 | 34.5 kB |
| `amazonReco` | 1.1 s / 5.0 s | 1.3 s / 6.0 s | 1.1 s / 1.8 s | 1.2 s / 2.0 s | 3 → 3 | 562k → 298k | 6611 → 0 | 390.3 kB |
| `orderFk` | 401 ms / 419 ms | 26 ms / 30 ms | 403 ms / 411 ms | 18 ms / 31 ms | 13 → 13 | 120k → 0k | 0 → 0 | 5.6 kB |
| `orderMyntra` | 410 ms / 420 ms | 20 ms / 21 ms | 418 ms / 429 ms | 20 ms / 30 ms | 14 → 14 | 121k → 0k | 0 → 0 | 4.3 kB |
| `orderAmazon` | 485 ms / 500 ms | 83 ms / 332 ms | 473 ms / 517 ms | 74 ms / 88 ms | 7 → 10 | 160k → 42k | 0 → 0 | 5.1 kB |
| `searchExactItem` | 440 ms / 453 ms | 13 ms / 18 ms | 446 ms / 700 ms | 12 ms / 13 ms | 3 → 3 | 129k → 1k | 0 → 0 | 908 B |
| `searchAmazonOrder` | 521 ms / 523 ms | 68 ms / 70 ms | 508 ms / 514 ms | 69 ms / 72 ms | 3 → 3 | 169k → 41k | 0 → 0 | 1.2 kB |
| `uploadStatus` | 694 ms / 762 ms | 701 ms / 738 ms | 2 ms / 3 ms | 2 ms / 3 ms | 4 → 4 | 209k → 209k | 0 → 0 | 20.4 kB |

`recoFk*` and `feeAudit*`: the median is a repeat that reuses the computation
in memory; the p95 is the first computation for a data version, which is what a
person waits for after an upload. `recoFkPage2`, status filters and export now
reuse it.

`monthlyStatement` wrote more temporary blocks here (a per-order grouping spilled,
removed by [the later query rewrite](#cold-load-query-rewrite-2026-12-28))
and is still faster. `outstandingInvoices`, `amazonReco` and `filters` differ by
less than the run-to-run variation seen on this machine or are unchanged code.

## Targets at 800,000 orders

| Target | Result |
|---|---|
| Order detail API < 800 ms | met: 20 to 83 ms |
| Exact order search < 500 ms | met: 13 to 68 ms |
| Pagination < 1 s | met for orders (under 130 ms), returns (0.84 s) and reconciliation (0.1 s). Missed for Outstanding orders (1.3 to 1.8 s, see [the later query rewrite](#cold-load-query-rewrite-2026-12-28)) |
| Cached dashboard API < 500 ms | met: under 5 ms |
| Cached reconciliation report < 500 ms | met: under 15 ms |
| Dashboard initial load < 3 s | **missed cold by 0.3 s** (3.3 s) after [the query rewrite](#cold-load-query-rewrite-2026-12-28); 2 ms once cached |
| Filter change < 1 s | **missed cold** for sales charts (1.4 to 2.7 s); met when cached and for lists |

Still slow when cold before the query rewrite, with the reason:

| Report | Cold | Reason |
|---|---|---|
| Profit & Loss | 23 s | 11 aggregates over every order joined to its catalog and cost rows |
| Sale and monthly statement | 14 to 17 s | each groups the whole `unified_settlements` view |
| Flipkart reconciliation, first computation | 28 s | every order is priced in Node against the rate card |
| Settlement trend | 8 s | same view |
| Outstanding summary, SKU return summary | 9 s | full-history aggregates; the SKU report returns every SKU (45.8 MB, 1.7 MB gzipped) |

These are cached per data version, so one person waits after each upload. Going
further needs stored per-order rollups or a single-scan rewrite of each report;
neither is in this change.

## Cold-load query rewrite (2026-12-28)

Same machine and data, both runs back to back with statement logging off: `master`
at `e02fb8c` against this change. Cold median of 3 runs.

| Report | Before | After | Target | Result |
|---|---|---|---|---|
| Dashboard `summary` | 5.9 s | 3.3 s | 3 s | missed by 0.3 s |
| `summary`, Flipkart / one month | 2.4 s / 1.4 s | 1.9 s / 1.1 s | 3 s | met |
| `salesTrend` | 2.4 s | 1.8 s | 1 s | missed |
| `topProducts` (unchanged) | 2.2 s | 2.1 s | 1 s | missed |
| `brandSales` | 3.8 s | 2.2 s | 1 s | missed |
| `brandTopSkus` | 4.1 s | 2.7 s | 1 s | missed |
| `returnTrend` | 3.0 s | 1.4 s | 1 s | missed |
| `filters` | 1.8 s | 1.0 s | 1 s | missed by 13 ms |
| Profit & Loss | 21.6 s | 7.7 s | 3 s | missed |
| Monthly statement | 17.8 s | 11.3 s | 3 s | missed |
| Sale statement | 21.0 s | 16.4 s | 3 s | missed |
| Outstanding orders, page 1 | 2.6 s | 1.8 s | 1 s | missed |
| Outstanding orders, returns tab | 5.7 s | 1.5 s | 1 s | missed |
| Outstanding orders, Flipkart | 1.2 s | 1.3 s | 1 s | missed, no change |
| Reconciliation, first computation (unchanged) | 25 s | 26 s | 3 s | missed |

The brief set no target for Profit & Loss, the statements or the first
reconciliation; the 3 s dashboard target is used for them, and the 1 s filter
change target for the sales charts.

**Money is unchanged.** The old and new code ran side by side on the synthetic
data and on a smaller copy of it made irregular (mixed return types and QC
states, brand spellings, missing
SKUs and dates, negative fees, SKU mappings), and their responses were compared
field by field for up to 20 filter combinations per report. All were identical;
top-SKU lists needed the same tie-break added to the old copy, because it picked
between equal revenues at random.

| What was slow | Change |
|---|---|
| Text rules for return class, QC state and outcome ran on every order | group on the raw columns first, apply the rules to the groups |
| Brand and period labels were built for every order; brand breakdown scanned twice | group first; one scan |
| Profit & Loss joined every order seven times | two passes, each adding up once before grouping (see [ARCHITECTURE](ARCHITECTURE.md#profit--loss)) |
| Monthly statement built one group per order for two counts it never returned | group straight to months |
| Sale statement ran its two large queries one after the other | run them together |
| Outstanding orders page: the planner looped 344,000 return rows per order, expecting `LIMIT 50` to stop early | `OFFSET 0` keeps the sort outside the join |
| `filters` scanned orders once per list | one scan |

Why the rest still misses:

- **Profit & Loss, sales charts, Outstanding orders:** each report must join
  800,000 orders to their settlements and returns, which alone takes 1.2 to 4 s
  here.
- **Statements:** `unified_settlements` adds up Amazon and Myntra lines every
  time it is read (about 7 s of the monthly statement).
- **Reconciliation:** about 12 s of SQL and the rest pricing 280,000 orders in
  Node. No single function dominates.

Going further needs stored per-order or per-month totals, which is a schema
change and not part of this one.

## Against `master` after its seller-scoping fix

`master` moved while this was built (a return now counts only for the same
seller's order), which makes the return joins heavier. Re-measured on the same
data, cold median:

| Endpoint | `master` | This change |
|---|---|---|
| `summary` | 8.7 s | 7.1 s |
| `ordersPage1` | 8.7 s | 95 ms |
| `returnsPage1` | 4.3 s | 0.97 s |
| `monthlyStatement` | 18.4 s | 16.3 s |
| `outstandingSummary` | 10.1 s | 10.6 s |
| `outstandingOrders` | 1.5 s | 1.8 s |
| `orderFk` | 443 ms | 28 ms |

So the cold dashboard summary was then **7.1 s**, not the 4.7 s in the first table;
[the query rewrite above](#cold-load-query-rewrite-2026-12-28) brought it to 3.3 s.
The two Outstanding reports are unchanged code and differ by run-to-run
variation. The tables above were measured before that change to `master`.

## Load, four data sizes

One cold run per size, same code, `work_mem` 64MB. Database size: 48 MB, 264 MB, 1.2 GB, 2.3 GB.

| Endpoint | 10k orders | 100k | 500k | 1M |
|---|---|---|---|---|
| `summary` | 100 ms | 388 ms | 2.8 s | 5.6 s |
| `salesTrend` | 28 ms | 204 ms | 1.3 s | 2.6 s |
| `topProducts` | 40 ms | 287 ms | 1.3 s | 2.3 s |
| `brandSales` | 47 ms | 439 ms | 2.4 s | 4.4 s |
| `ordersPage1` | 73 ms | 75 ms | 102 ms | 118 ms |
| `ordersPage50` | 30 ms | 29 ms | 60 ms | 62 ms |
| `returnsPage1` | 13 ms | 95 ms | 609 ms | 2.6 s |
| `profitAnalysis` | 295 ms | 2.7 s | 14.4 s | 27.2 s |
| `outstandingSummary` | 100 ms | 916 ms | 5.9 s | 12.0 s |
| `monthlyStatement` | 180 ms | 1.7 s | 8.6 s | 18.7 s |
| `recoFkPage1` | 415 ms | 3.3 s | 17.1 s | 34.2 s |
| `recoFkPage2` | 25 ms | 29 ms | 74 ms | 114 ms |
| `orderFk` | 29 ms | 26 ms | 32 ms | 37 ms |
| `searchExactItem` | 7 ms | 8 ms | 16 ms | 26 ms |

### 20 users at once

Each user loads seven dashboard requests three times (420 requests) while a
write invalidates the cache every five seconds.

| Run | Errors | p50 | p95 | Peak API memory |
|---|---|---|---|---|
| 10k orders | 0 | 32 ms | 274 ms | 237 MB |
| 100k orders | 0 | 67 ms | 409 ms | 259 MB |
| 500k orders | 0 | 0.3 s | 5.8 s | 446 MB |
| 1M orders | 0 | 0.8 s | 12.6 s | 667 MB |
| 800k orders, **before** | **60** | 4.9 s | 45 s | 168 MB |
| 800k orders, Redis down | 0 | 0.9 s | 9.2 s | 172 MB |
| 800k orders, during a 50,000-row invoice upload | 0 | 2.2 s | 10.4 s | 434 MB |

The p95 at large sizes is the heavy reports being computed again after each
write; they queue behind the concurrency gate. API memory rises with the size of
the reconciliation kept in memory; the production container has a 1 GB limit,
so it is worth watching above about 1M orders.

### Redis down and uploads

With Redis unreachable every endpoint still answered, warm requests stayed
around 2 ms from the in-process cache, and no error reached a request. The
50,000-row upload succeeded (no skipped rows) in 88 s while under that load.

## Stored settlement day totals (2026-12-28, phase 1)

800,000 synthetic orders, PostgreSQL 17, local machine shared with other work (load 3 to 5).
Cold API request (report cache skipped), median of 3, the same database before and after
([STORED_TOTALS_DESIGN.md](STORED_TOTALS_DESIGN.md)).

| Report | Before | After | Target |
|---|---|---|---|
| Monthly statement | 10.5 s | 0.02 s | 3 s |
| Settlement trend | 7.9 s | 0.01 s | 1 s |
| Sale statement | 18.2 s | 6.2 s | 3 s (its sales half waits for phase 2) |

- 25 statement and trend requests (every marketplace and account filter, three groupings, two
  date ranges) answered byte for byte as before, on this data and on the irregular synthetic copy.
- Building the store takes 25 to 28 s in the background; until then, and after any write to a
  source, the reports take the "before" time.

## Stored order rows (2026-12-28, phase 2)

Same data and machine as phase 1 (load 2.7 to 3.9). Cold API request, median of 3; "before" is
phase 1. Both sides were run one after the other with their stores built.

| Report | Before | After | Target |
|---|---|---|---|
| Dashboard summary | 3.9 s | 1.3 s | 3 s |
| Dashboard summary, Flipkart | 2.2 s | 0.46 s | 3 s |
| Sales trend | 2.2 s | 0.26 s | 1 s |
| Top products | 2.5 s | 0.72 s | 1 s |
| Brand sales | 2.5 s | 0.29 s | 1 s |
| Top SKUs by brand | 3.0 s | 1.3 s | 3 s |
| Profit & Loss | 7.5 s | 3.6 s | 3 s, **not met** |
| Outstanding orders, a page and its count | 1.25 s | 0.18 s | 1 s |
| Sale statement | 5.5 s | 0.51 s | 3 s |

- 144 requests (12 reports under 12 filters) and the 25 statement requests of phase 1 answered
  byte for byte as the queries before, on the irregular synthetic copy with the stores read;
  changing the stored rows on purpose made 128 of the 144 differ. Top products and top SKUs by
  brand now break revenue ties by SKU, on both sides of that comparison.
- The order table takes about 300 MB and 26 s to build; until then, and after any write to a
  source, the reports take the "before" time.
- Profit & Loss is still over target: its two grouped queries read all 800,000 rows and share
  the processor. Pre-grouped monthly totals by SKU would be the next step.

