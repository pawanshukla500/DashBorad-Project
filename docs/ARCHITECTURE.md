# ReconCentral architecture

The application follows a simple request flow:

```text
React page -> frontend API client -> Express route -> service -> PostgreSQL
```

## Backend boundaries

*Note: The Marketplace Rate Card system and fee calculations are handled by a **separate Python service** connecting directly to the PostgreSQL database, independent of this Express.js backend.*

```text
backend/
  routes/
    index.js            API namespaces and access policy
    *.js                HTTP input/output and upload parsing
  services/
    amazonSettlementIngest.js transactional, idempotent settlement writes
    amazonSettlementReports.js Amazon fee vocabulary and report queries
    returnReports.js    return/SPF report queries and business meaning
    userSync.js         Firebase-to-Postgres identity synchronization
    *.js                reusable business and database operations
  utils/
    requestParams.js    safe pagination and request coercion
    valueParsers.js     shared spreadsheet value parsing
    *.js                stateless helpers
  db/
    index.js            database connection, pooling, health monitor, retry policy
    initDb.js           schema initialization/migrations (transactional, lock-bounded)
  tests/                regression tests for services, roles, security, and utilities
```

Routes should stay thin: validate the request, call a service, and shape the HTTP
response. SQL that defines a report belongs in a service so the same financial
meaning is not reimplemented by multiple endpoints.

All API route mounting and write permissions live in `backend/routes/index.js`.
New mutation endpoints must be placed below an appropriate access guard.

Two kinds of caller reach the routes: a person (Firebase ID token) and a program (API key). Both pass the same role checks.
A key may call only what `backend/services/apiCatalog.js` lists; see [API.md](API.md).

### Schema set-up at startup

`initDb()` (`backend/db/initDb.js`) has two paths and one list of steps:

- An up-to-date database (its `CURRENT_SCHEMA_VERSION` is recorded; production) runs only `applyVersionedSchema()`:
  the self-versioned migrations, then the views and read models, in dependency order.
- A new or older database first runs the full pass (`TABLES`, added columns, `INDEXES`), then the same
  `applyVersionedSchema()`.

A new step goes into `applyVersionedSchema()` once, after everything it reads. An index in `INDEXES` may use only tables
and columns the full pass creates. `backend/tests/freshDatabasePostgres.test.js` sets up an empty database, then starts again
and runs the full pass on the finished one. It fails on any change made by those later starts and on any rejected
statement, including those the code swallows with `.catch(() => {})`.

## Stored report totals

The statements and the settlement trend add up `unified_settlements` on every read. They read
`report_settlement_days` and `report_settlement_month_items` instead
(`backend/services/reportStore.js`), **only while nothing those are built from has changed**:
a statement trigger on each source table marks the store in the writer's own transaction, and a
marked, missing or other-release store means the report runs its live query, so a stored figure
is never stale. The API process rebuilds it in the background after writes stop.

The order reports (dashboard summary, sales trend, top products, brands, Profit & Loss, the sale
statement's sales, Outstanding orders) work the same way from `report_order_facts`, one row per
order (two when an order has two matching returns, as the live join does) with its settlement
totals, return and master catalogue values (`backend/services/orderFacts.js`). Each writes its SQL once over the aliases `o`, `s` and `ret`
and takes the `FROM` clause from `LIVE_ORDERS` or `STORED_ORDERS`.

A response made of several queries (Profit & Loss, both settlement statements, the sales trend
with its comparison, the Outstanding orders page with its total) reads them all through
`readTogether()`: one `REPEATABLE READ` snapshot, exported to up to three more connections so the
queries stay parallel. A write committing meanwhile is in every figure of that response or in none.

A new table in the view or in the order row's query needs a new migration that adds it to
`REPORT_STORES` with its trigger (`reportStorePostgres.test.js` fails until then). A restore or bulk load that skips triggers
(`session_replication_role = replica`, `pg_restore --disable-triggers`) must be followed by
`DELETE FROM report_store_state;`. Design: [STORED_TOTALS_DESIGN.md](STORED_TOTALS_DESIGN.md).

## Database Resilience & Connection Layer

1. **Multi-Path Cascade `.env` Resolution**:
   - Both `backend/db/index.js` and `backend/server.js` load configuration from a priority cascade: `../.env`, `../../.env`, `process.cwd()/.env`, and `process.cwd()/backend/.env`.
   - Prevents database disconnects when commands, workers, or scrapers are launched from different directory roots.
   - Every loader in the server and test import graph (`db/index.js`, `server.js`, `utils/firebaseAdmin.js`, `scripts/sync-vb-export-catalog.js`) goes through `loadEnvFiles()` in `backend/utils/loadEnv.js`, which loads nothing under a test runner (`VITEST` set or `NODE_ENV=test`). Tests see only the variables they set, as in CI, never the developer's production `DATABASE_URL` (guarded by `backend/tests/testsNeverLoadDotenv.test.js`).
   - Standalone maintenance scripts in `backend/scripts/` still call `dotenv.config()` directly; they are run by hand only. The same test fails if app code or a test imports a script that loads `.env` itself.
   - Nor does a test inherit a database from the shell, by convention rather than a global setup file: every test that could reach the database either mocks `db/index.js` or calls `stubNoDatabaseEnv()` from `backend/tests/helpers/databaseEnv.js`, which unsets every connection variable the backend reads (`backend/tests/databaseEnvIsolation.test.js` fails if the code starts reading one it does not cover).

2. **Connection Pooling & Session Limits**:
   - Configured via `pg.Pool` with `keepAlive: true`, `keepAliveInitialDelayMillis: 10_000`, `idleTimeoutMillis`, and bounded `statement_timeout` (`PG_READ_STATEMENT_TIMEOUT_MS`, default 45s).
   - Long-running transactional batch operations (such as catalog synchronization and SOR backfills) acquire dedicated clients and explicitly clear session statement timeouts.

3. **Query Safety & CTE Recognition**:
   - Read queries pass through `isSafeReadStatement` before retry attempts.
   - Recognized safe statements include `select`, `show`, `explain`, `values`, and Common Table Expressions (`WITH ... SELECT`) that do not contain write clauses (`insert into`, `update`, `delete from`).
   - Ensures transient network drops during complex multi-CTE reporting queries retry safely without false-positive database offline flags.

4. **Automatic Reconnection & Healing**:
   - `getPool().connect()` incorporates a 2-attempt backoff retry loop.
   - `startDatabaseHealthMonitor()` polls connectivity periodically; on socket resets or network drops, `recoverDatabaseConnection()` rebuilds the internal pool transparently in the background without dropping incoming HTTP requests.

5. **Report Cache & Compute Gate** (`backend/services/reportCache.js`):
   - Every full-history aggregate GET (data, reconcile, insights, the rate-card fee audit `/rate-card/reconcile`, Marketplace Analysis overview, upload status) uses `reportCacheMiddleware`: entries are validated against PostgreSQL's per-table write counters, cleared after every successful mutation, and never stored when the data version could not be read (so a database blip cannot pin an empty answer for the TTL).
   - With `REDIS_DATABASE_URL` set, the same entries are also kept in Redis, so a restart or a second API process does not recompute them (`X-Report-Cache: SHARED_HIT`). PostgreSQL stays the judge: a shared entry is served only while its data version (write counters plus the IST date) and the shared generation (bumped after invalidations; several made while Redis is unreachable count as one bump) both still match. Keys carry the environment namespace and a hash of `package-lock.json`, `server.js` and every file under `routes`, `services`, `utils` and `db`, so a release that changes any of them never reads the older bodies. Entries over 1,000,000 characters, partial results and results computed without a data version are not shared. Redis off, slow (400 ms budget per command) or down means the process-local cache only.
   - **What else is in Redis, and what is not** (`backend/services/redisClient.js`; Redis is always optional):

     | State | Where | Why |
     |---|---|---|
     | Report cache, including the Amazon reconciliation and SKU settlement benchmark | Process + Redis | Rebuildable from PostgreSQL |
     | Flipkart and Amazon settlement upload progress (`services/jobState.js`) | Process + Redis | The progress bar survives a deploy. A heartbeat older than 30 s on a running job is reported as interrupted, never as still running |
     | Job records and queues (`worker_jobs`, `meesho_import_jobs`, `amazon_sync_runs`), report store marks, locks | PostgreSQL | Durable business state; Redis may be off or flushed |
     | Sign-in revocation times | Process | A security decision must not rest on a shared cache |
     | Rate-card tables, fee-audit working sets | Process | Small or already covered by the cached report; a second copy could price with an old card |
     | Statement PDF previews | Process | Single use and short lived; upload the PDF again after a restart |

     The server connects and pings at start-up and logs `[redis] connected`, `[redis] unavailable` or `[redis] off`; `GET /api/health` reports the live state in `redis` (`connected`, `unavailable` or `off`), which can differ from the start-up line if Redis dropped or recovered since.
   - Cache misses run under a concurrency gate (`REPORT_MAX_CONCURRENCY`, default 3). On 2026-12-01 a page that started ~10 aggregates at once on the shared 2-vCPU server produced a burst of 45 s statement timeouts while each query takes ~2 s alone; queued misses now finish instead of starving each other.
   - The default Profit & Loss report (`?groupBy=month`, no filter) is computed ahead of the first visit (`backend/services/reportWarmer.js`, started with the report store builder, so only where schema migrations run). Every 20 s it looks at the data version; once it has not moved since the last look and the stored order rows are current, it runs the data router in-process through the same middleware and compute gate, with no HTTP listener. What it computes is kept for 24 h instead of the TTL, and a write or the IST date still retires it; an answer a visitor computed first keeps the TTL, and the warmer computes it once more when that ends. Filtered views are computed on request, as before; `REPORT_CACHE_TTL_MS=0` turns both off. A failed or partial report is retried after 5 minutes. Log line: `[report warm] /profit-analysis computed in N ms`.

## Marketplace Analysis

Report library at `/marketplace-analysis`: imported files are stored in `mp_analysis_reports` / `mp_analysis_report_rows`, analysed by the pure rules in `backend/services/marketplaceAnalysis.js`, and served by `backend/routes/marketplaceAnalysis.js` (`/api/mp-analysis`). It is isolated from the order-level tables. See [MARKETPLACE_ANALYSIS.md](MARKETPLACE_ANALYSIS.md).

## Profit & Loss

Analytics → **Profit & Loss** (`/profit-analysis`, `frontend/src/pages/ProfitAnalysisPage.jsx`) is the only P&L page and the Analytics landing path. The old P&L Summary route `/profit-loss` redirects to it. The page reads one report, `GET /api/profit-analysis` (`backend/routes/data.js`, report-cached), and every money expression it uses lives once in `backend/services/settlementSql.js`:

| Figure | Definition (settlement alias `s`, orders alias `o`) |
|---|---|
| Bank Received | `SUM(s.net_bank)`: the settled amount as each marketplace reports it. Never overwritten. |
| Refund Debited | `SUM(s.refund_amount)`, shown for reference. |
| Marketplace Fees | `SUM(SETT_FEE_SQL)`: commission, fixed, collection, pick & pack, shipping, reverse shipping, franchise, TCS, TDS, GST on fees and `other_fee` (Flipkart add-on recovery, cancellation and any fee without its own column). Flipkart is the signed sum of all settlement rows (a reversal is a credit; equals Payment Check → Reconciliation); other marketplaces keep their own rule in `orderSettlementTotals.js`. This is the same total as `/summary`. |
| Net Bank Receipt | `SUM(NET_CASH_SQL)`, where `NET_CASH_SQL` = `COALESCE(s.net_bank,0) - CASE WHEN o.marketplace = 'myntra' THEN COALESCE(s.refund_amount,0) ELSE 0 END`. Only Myntra refunds are deducted. |
| Gross Profit | Net Bank Receipt − COGS, where COGS is `SUM(COGS_TOTAL_SQL)`: unit COGS from `COGS_UNIT_SQL` (listing mapping, then master SKU, then catalog COGS, via `COGS_JOINS`) × qty. |

The same definitions apply to every grouping: summary, trend, By category (master category from `backend/services/categorySql.js`), top listing SKUs, VB EXPORT SKUs, By account and By zone. Bank recv. − Refunds equals Net bank only for Myntra rows, so the Refunds columns in the tables are for reference and carry the same note as the KPI. `summary` also returns `netMarginPct` (Net Bank / revenue), `fkTotalFees` and `fees.franchiseFee`.

**Two passes for every grouping.** Each pass joins the orders once and adds up the money (`PNL_SUMS` in `routes/data.js`) at a coarse grain; the groupings then add up those few rows. `profitTotalsSql` gives summary, trend, category, zone and account; `profitSkuSql` gives the top listing SKUs and VB EXPORT SKUs. They run in parallel, each in a read-only transaction with `enable_sort = off` and a higher `hash_mem_multiplier`: PostgreSQL overestimates the group counts and would otherwise sort every order before adding up. Revenue ties are broken by name or SKU, so the same data always lists the same rows.

**Charges adjustment.** The report reads `charges_config` alongside it. The pure `applyChargesConfig(totals, rows)` returns `summary.chargesAdjustment`:

- A seeded fee row with `enabled = false` and a non-zero amount is hidden, and its amount is added back to net bank.
- A custom row counts only when `source = 'custom'`, `enabled = true` and `custom_value > 0`. `per_order` is value × orders, `pct_revenue` is value % of revenue, and `fixed_monthly` or a NULL or unknown type is a flat value applied once. That is a known shortcut: a fixed monthly charge is applied once per report whatever the date range or seller account.
- The result has `applied`, `available`, `hiddenFees`, `hiddenAmount`, `customByType`, `customCount`, `customAmount`, the adjusted `feeTotal`, `netBank`, `netMarginPct`, `grossProfit` and `profitMarginPct`, all rounded to 2 places. Custom-charge labels are never returned, because the report cache cannot vary by role.
- If the `charges_config` read fails, the report still answers 200 with `{ applied: false, available: false }`, logs a warning, and is not cached (`res.locals.reportCacheSkip`). The page then shows "Charges settings unavailable".

Headline KPIs, tables and the trend always show settlement figures. Adjusted figures appear only in four places: the "Adjusted:" sub-lines on the Marketplace fees, Net bank receipt and Gross profit KPIs, the amber `role="status"` banner, the profit flow and the fee breakdown. With a single seller account selected, the banner adds that fixed monthly charges are not split per account.

**Page.** The page keeps exactly 6 tabs (`Overview`, `By category`, `By SKU`, `By account`, `By zone`, `COGS & weight slabs`) in a labelled `role="tablist"`. The selected tab is the only one in the Tab order and controls the `role="tabpanel"`; ArrowLeft / ArrowRight (wrapping), Home and End move focus and select.

- **KPIs**: two labelled groups.
  - Settlement KPIs: Gross revenue, Bank received, Refund debited and Net bank receipt. Refund debited shows a return-risk band from `returnRiskBand()` in `frontend/src/utils/returnRisk.js`: Critical ≥ 25 %, High ≥ 15 %, Watch ≥ 8 %. Net bank receipt's sub-line says that Flipkart and Amazon refunds are already netted in bank received and Myntra refunds are deducted separately.
  - Profit KPIs: Marketplace fees, Total COGS and Gross profit.
- **Overview**:
  - The profit flow shows Refund debited as an information row and deducts only "− Myntra refunds".
  - The trend has a Profit / Settlement toggle (`aria-pressed`).
  - The fee breakdown drops hidden fees and adds custom charges by type.
  - A link goes to Outstanding Payments for unsettled orders and ageing, built by `outstandingHref()` in `frontend/src/utils/outstandingLinks.js`. Myntra accounts become `channel=myntra&account=<id>`.
- **Tables**: By category adds Refunds, Net bank and Net % columns and a totals row. The listing-SKU and VB SKU tables add Refunds and Net bank. Every Return % cell (all five tables, and the totals rows of the four that have one) uses `returnRiskBand()`, so one rate gets one band on every tab.
- **Header**: "Configure charges" links to `/charges` (admin only), which names the settlement fees whose toggles change the P&L (the labels of `PROFIT_FEE_COMPONENTS`, the frontend mirror of `CHARGE_FEE_KEYS`) next to enabled custom charges; the other seeded settings have no settlement column and change nothing. "Export P&L" builds `buildProfitAnalysisExport()` (`Profit_Analysis_<date>`) with 4 sheets: Summary, Fee Breakdown, Category P&L and Monthly Trend. Viewers see the export button as "Export (analyst+)".
- **COGS write controls** follow `protectMutations('/api/upload')`: Edit ⚙ (VB SKU tables), Merge now, + Add mapping and the SKU master drop zone render only for operators and admins (`OPS_ROLES`), and the mapping ✕ delete only for admins. Other roles see the figures read-only ("COGS not set" instead of "Set COGS" / "Upload SKU master").

Removed in the same change: `GET /api/profit-loss` and the uncalled `GET /api/settlement/month-pl` (both now 404), `ProfitLossPage.jsx`, `fetchProfitLoss`, `fetchMonthPL` and `buildProfitLossExport`. Unsettled amounts live only in Outstanding Payments. The push-report snapshot (`reconciliation_reports.net_settlement`) and the `order_items_summary` view (`net_profit = NET_CASH_SQL − COGS_TOTAL_SQL`, with the same `COGS_JOINS`) also take their net bank from `NET_CASH_SQL`, so no SQL subtracts refunds from Flipkart or Amazon bank settlement. Tests: `backend/tests/profitAnalysisReport.test.js` (a mocked pool that evaluates the real SELECT SQL), `frontend/src/__tests__/profitAnalysisPage.test.jsx`, `profitLossMerge.test.js` and `navigation.test.js`.

### Net Bank check (production, read-only, 2026-12-02)

The question was whether `bank_settlement` already includes the refund on refund rows. The check covered `unified_settlements` rows with `refund < 0`:

| marketplace | rows | bank = components + refund | bank = components only |
|---|---|---|---|
| flipkart | 69,253 | 69,253 (100%) | 0 |
| amazon | 16,308 | 607 (component formula differs for Amazon) | 0 |
| myntra | 62,089 | 33 | 35 |

The totals over those refund rows agree:

- Flipkart: bank = sale + refund − fees, an exact component match. The refund is **included**.
- Amazon: bank = sale + refund − fees. The refund is **included**.
- Myntra: bank = sale − fees, with the refund kept separately. The refund is **not included**.

So the old `netBank = bankReceived − refunds` subtracted refunds twice for Flipkart and Amazon and was correct only for Myntra. Gross profit was understated by the same amounts. The owner approved `NET_CASH_SQL` on 2026-12-03.

### Release notes (2026-12, Profit & Loss merge)

- Net Bank Receipt and gross profit rise for Flipkart and Amazon, because their refunds are no longer subtracted twice. Myntra is unchanged. The same applies to `order_items_summary.net_profit` (`GET /api/order-items-summary`) and to `net_settlement` in the next push-report snapshot.
- Marketplace fees rise by `franchise_fee` and now match `/summary`.
- `order_items_summary` (`cogs_per_unit`, `cogs_total`, `net_profit`) now resolves COGS like Profit & Loss: the listing's COGS before the master SKU's, and catalog (FSN) COGS when neither is set. Rows whose sources disagree, or that only have catalog COGS, change.
- Listing-SKU and VB SKU gross profit used bank received without any refund. It now uses Net Bank Receipt, so Myntra SKUs fall by their refunds, and SKU figures now agree with By Category.
- The charges adjustment used to apply only for admins, because the old P&L Summary read the admin-only `/api/charges`. It also replaced the headline figures. It is now computed on the server and every role sees it, but only as "Adjusted" sub-lines; the headline figures stay settlement figures.
- The Analytics landing now loads the heavier 9-query report. It is report-cached.
- The P&L Summary's Unsettled figure and the export's unsettled rows are gone. Use Outstanding Payments, which uses a different definition.
- The old export's Category and Trend sheets were blank because of a key mismatch. The new sheets are filled.
- External callers of `GET /api/profit-loss` and `GET /api/settlement/month-pl` now get 404.

## Fee audit

Reconciliation → **Payment Check** (`/payments?mp=&account=&framework=shopsy&sub=&view=breakdown|monthly|issues&month=YYYY-MM&status=`) is the only page that compares charged marketplace fees with the rate card. Every order-grain expected fee comes from `backend/services/feeAudit.js` (DB rate cards only; price base `settled_sale_amount`, or Myntra `total_share_amount`, falling back to the invoice; ±₹2 per fee line) behind the report-cached `GET /api/rate-card/reconcile`. The order drawer (`rcAudit` on `GET /api/order/:id`) and the Sales rate-card estimate (`orderFeeService`) call the same engine. Amazon keeps its `amazon_rate_card_rules` engine and invoice marketplaces their invoice-grain commission check. `order_settlement_totals_by_seller` carries `settled_sale_amount` and `settled_quantity` for the fee base. The drawer's expected-vs-actual `statement` is assembled from these engines by `orderStatement.js`, which prices nothing: [ORDER_WISE_RECONCILIATION.md](ORDER_WISE_RECONCILIATION.md), [MARKETPLACE_DEDUCTION_MAPPING.md](MARKETPLACE_DEDUCTION_MAPPING.md). Contract, removed endpoints and number changes: [FEE_AUDIT.md](FEE_AUDIT.md).

## Frontend Reliability

1. **Build-time correctness gate**: `npm run build` runs `eslint . && vite build`. `frontend/eslint.config.js` errors on undeclared identifiers/components, hook-order violations, missing keys and other definite runtime defects (the 2026-12-01 `colorBgMap is not defined` crash class). Unit and render tests run with `npm test` (Vitest, jsdom per file).
2. **Recoverable errors**: the routed `ErrorBoundary` resets on navigation (`resetKey`), wraps the lazy login page, and reloads when "Try again" reproduces a cached lazy-import failure.
3. **Release-safe static serving** (`backend/utils/staticClient.js` + `frontend/src/utils/chunkReload.js`): hashed `/assets` are immutable, `index.html` revalidates, missing files are 404, and a tab holding an older release reloads once when its lazy chunk is gone.

## Frontend Design System & Brand Token Architecture

```text
frontend/src/
  pages/                screen composition and page-level state
  components/           reusable UI, including the shared KPI card and drawers
  components/charts/    reusable report charts
  api/client.js         backend transport facade
  utils/format.js       shared report and currency formatting
  context/              authentication and cross-page filters
```

1. **Brand Burgundy Design Tokens**:
   - The palette is rooted on brand burgundy `#902A4A` and defined in `frontend/tailwind.config.js`.
   - **Token Pairs**: Light surfaces (`bg-primary-container`, `#fbe9f0`) must strictly take `text-on-primary-container`, never white (`text-on-primary`). Dark surfaces (`bg-primary`, `hover:bg-indigo-dark`) take `text-on-primary`.
   - **Zero Residual Indigo Rule**: Raw Tailwind `indigo-*` and ad-hoc pink utilities are prohibited across all pages, charts, tables, and modal drawers. All active states, badges, and highlights use brand tokens (`bg-primary`, `bg-primary-container`, `text-primary`, `border-primary/20`). Charts lead with `#902A4A` (`components/charts/chartTheme.js`). Marketplace identity colours (e.g. Myntra pink) are data colours, not brand, and stay.
   - **Type scale**: `text-2xs` (11px) is the smallest size; neutral grays/slates map to tokens (`text-secondary`, `text-ink`, `text-outline`, `border-border`); page titles share the `PageHeader` style; tables use tabular numerals; no `transition-all`.

2. **Bundle Optimization**:
   - Rollup `manualChunks` configured in `frontend/vite.config.js`:
     - `react-vendor` (React, React-DOM, React Router)
     - `firebase-vendor` (Firebase App & Auth)
     - `charts-vendor` (Recharts & D3 dependencies)
     - `xlsx-vendor` (SheetJS)
   - Keeps entry bundle `index.js` lean (~124 kB) with rapid (~5s) production builds.

## API Security & Protection Architecture

1. **Authentication Boundary**:
   - All `/api/*` endpoints (except public `/health` and `/api/health`) require a valid Firebase ID token via `authMiddleware`.
   - Requests without a valid Bearer token are rejected with `401 Unauthorized`.

2. **Revocation State Management**:
   - Token revocation is cached in-memory with automatic pruning (`pruneRevocationCache`) to avoid recurring Firebase round-trips while honoring user deletions and role alterations within 60 seconds.

3. **Role Gating & Mutation Guards**:
   - `requireRole(allowedRoles)` enforces RBAC across routes.
   - `mutationAccessGuard` gates `POST`/`PUT`/`PATCH` to `operator` and `admin`, and `DELETE` strictly to `admin`.
   - `rateCardAccessGuard` restricts rate card configuration and rule modifications to `admin`.
   - **Fee monitoring**: `/api/rate-card/daily-validation/*` (process, runs, approve, reject) and `/api/rate-card/notifications/retry` are admin-only; the chain, outcomes, effective-date rule, rollback and alert outbox are in [`RATE_CARD_FEE_MONITORING.md`](RATE_CARD_FEE_MONITORING.md).
   - **Seller-account registry**: `/api/marketplace-accounts` (`backend/routes/marketplaceAccounts.js`) is the only writer of `marketplace_accounts`, used by Administration → Marketplace accounts (`/admin-center?tab=marketplace`, admin only). `GET` is analyst+ (`?include_inactive=1` adds deactivated rows); `POST` / `PUT` are operator+ and cannot change `is_active`; only `DELETE` (admin) deactivates, as a soft update, and it refuses `default` and Myntra `myntra_vb` / `myntra_ej` with 409. No route hard-deletes an account. Rate Cards reads the read-only picker `GET /api/rate-card/accounts`. Contract: [`MARKETPLACE_DATA_UPLOAD_SPEC.md` §11.5](../MARKETPLACE_DATA_UPLOAD_SPEC.md).

4. **Public vs. Loopback Health Projections**:
   - `healthCheckHandler` inspects caller remote address. Loopback callers (Docker healthcheck, container exec) receive full diagnostic details (`databaseDetail`).
   - External callers receive the sanitized `publicDatabaseStatus` projection, strictly omitting internal connection strings, pool statistics, and error diagnostics (`transport`, `pool`, `lastError`, `internalError`).

5. **Input Validation & Error Sanitization**:
   - Malformed JSON payloads return `400 Bad Request` via Express error middleware and `publicApiError`, preventing raw stack trace disclosure.
   - The API runs on Express 5. A route that throws or rejects is answered by the same error middleware, so it never leaves the caller waiting. `mountApiRoutes` gives every request an object as `req.body` (Express 5 leaves it undefined when none is sent), `server.js` keeps the `extended` query parser (`a[]=1` is a list), and a wildcard path needs a name (`/{*path}`).

## Marketplace Accounts & Desktop Scraper

1. **Credential Security at Rest**:
   - Marketplace account passwords in `backend/routes/marketplaceAccounts.js` are encrypted using AES-256-GCM authenticated encryption (`backend/utils/credentialCrypto.js`). Master key derivation dynamically resolves environment secrets (`CREDENTIALS_ENCRYPTION_KEY`, `ENCRYPTION_KEY`, or `JWT_SECRET`). In production (`NODE_ENV=production`), missing secrets strictly trigger a fatal configuration error. Keyring rotation (`PREVIOUS_ENCRYPTION_KEYS`), startup migration (`reencryptMarketplaceCredentials` executing across versioned databases), and optimistic concurrency protection (`WHERE password_encrypted = $3`) guarantee zero-downtime rotation and eliminate stale overwrites and legacy key reliance.
   - Logos are sourced directly from Brandfetch SVG endpoints for Amazon, Cocoblu, Myntra, Flipkart, Reliance Retail / AJIO, Meesho, and Shopify.
   - Myntra accounts strictly isolate `myntra_vb` (Seller ID 10708) and `myntra_ej` (Seller ID 45833).

2. **Standalone Desktop Application**:
   - Windows installer distributed in `released/ReconCentral-RateCard-Worker-Setup.exe` (and standalone portable build `released/ReconCentral-RateCard-Worker-Portable.exe`), documented in `released/INSTALLATION_AND_AUTHORIZATION_GUIDE.md`.
   - Direct Puppeteer automation for rate card extraction and order sync without requiring browser extensions or terminal commands.
   - Authenticates against Firebase Auth and PostgreSQL role claims with zero hardcoded administrative credentials in the binary.

## Desktop Agent

The desktop app writes every result to an on-disk queue and delivers it with idempotent calls
(`/api/worker-jobs`, `/api/agent/*`); PostgreSQL's committed extractions are the checkpoint for
missed-date recovery. `backend/services/desktopAgent.js` is the read model behind Data & Setup →
Desktop Agent. Design: [DESKTOP_AGENT.md](DESKTOP_AGENT.md).

## Duplication Rules & Subsystem Boundaries

- One URL has one route implementation. Amazon settlement ingestion is canonical in `backend/routes/amazonUpload.js`; its report definitions live in `backend/services/amazonSettlementReports.js`.
- One report meaning has one service query. Return/SPF status is defined in `backend/services/returnReports.js`.
- File import coercion uses `backend/utils/valueParsers.js`; numeric zero must not be converted to null.
- Pagination uses `backend/utils/requestParams.js` and always has positive bounds.
- UI currency, percentages, dates, and KPI cards come from shared frontend code (`frontend/src/utils/format.js` and `components/KPICard.jsx`).
- A failed report request is never shown as "no data": `components/ReportRegion.jsx` wraps a `useFetch` report and shows `ReportError` with Retry instead of an empty state, an upload hint or ₹0 figures (Sales, Returns, Cash Flow, Statements, Return Insights, the Exception Inbox; Outstanding Payments keeps the same rule for its hand-loaded order and invoice lists). A failed refresh of the same filters keeps the verified report under the error. The region hands its section `children(data)` with `stale` data from other filters as `null`, so after a filter change the section shows its skeleton, never the previous selection's figures.
- Sales → Sales Analysis (`/sales`, `SalesPage.jsx`) owns the sales reports: KPI cards, What became of these orders (one outcome per order item from `/summary` `outcomes`, adding up to the total), Sales trend (newest period against the same days of the one before), Top products, Brand performance (share of all revenue), Top 25 SKUs, the Orders table and export. The Dashboard (`/`) shows only a values-only Sales snapshot (Total orders, Gross revenue, Bank received) from the same `GET /api/summary`, plus Returns health KPIs (Return rate, Recovery rate) and an `outstandingHref()` link to Outstanding Payments; a failed `/summary` shows `components/ReportError.jsx` with Retry in place of the cards, never zeros, and a failed refresh of the same filters keeps the verified cards under the error. `ReportError` shows the server's message and adds the connectivity hint only for a network error or a 5xx (`useFetch` `errorStatus`); after a filter change the snapshot and the Sales KPIs show their skeleton until the new selection's `/summary` answers (`useFetch` `stale`), never the previous selection's totals. Marketplace fees live in Analytics → Profit & Loss (the Dashboard "Fees Paid" card is gone). Category revenue lives in Profit & Loss › By category; its tab state is local, so do not promise a deep link to it. Return reasons live in Returns. `GET /api/category-breakdown`, the `data.js` `GET /api/marketplace-summary` (`/api/insights/marketplace-summary` stays for Fulfilment P&L) and `GET /api/platform/summary` were removed with `buildDimensionWhere` and `CategoryChart.jsx`; do not re-add them (`backend/tests/salesReportSingleSource.test.js`). Brand breakdowns (Brand performance, Top 25 SKUs by brand) group by the canonical brand key in `backend/services/brandSql.js` — trimmed, whitespace-collapsed, upper-cased `brand_name` — and display the most frequent stored spelling per brand, because the same brand is stored under different spellings (HERE&NOW/Here&Now, DIVASTRI/Divastri) and raw grouping split it into two lines; the `/filters` brand list and the `brand` filter use the same key so a selected brand always matches its breakdown row.
- Charged vs expected marketplace fees live only in Payment Check, and one engine (`backend/services/feeAudit.js`) computes every order-grain expected fee. Links into it go through `paymentCheckHref()` / `legacyFeeAuditHref()` (`frontend/src/utils/paymentCheckLinks.js`); Statements, Sales and the order drawer link there instead of keeping their own comparison. Do not re-add a rate-card join or a second fee comparison in `routes/data.js`, or the deleted `/rate-card/fee-summary`, `/intelligence`, `/rc-entry-*`, `/settlement/reco-statement`, `/order-fee-compare`, `/order-fee-detail`, `/fee-leaks`, `/settlement/orders`, `/reconcile/rate-audit` and `/mp-settlement/invoices/rate-audit` routes (`backend/tests/feeAuditSingleEngine.test.js`). See [FEE_AUDIT.md](FEE_AUDIT.md).
- Temporary dumps (`*.tmp`, `Tempcf*`) are ignored and must not become runtime data sources.

Amazon's current natural-key model, idempotent upload behavior, and query performance rules are documented in [`docs/AMAZON_ARCHITECTURE.md`](AMAZON_ARCHITECTURE.md).

Myntra's separate EJ/VB account model, seller-ID boundary, source-layout mapping, and data model are documented in [`docs/MYNTRA_HANDOFF.md`](MYNTRA_HANDOFF.md).

The Data Center's allowed marketplace/upload combinations and upload-history remark contract are documented in [`docs/DATA_CENTER_UPLOADS.md`](DATA_CENTER_UPLOADS.md). Keep its single allow-list, `DATA_TYPE_KEYS_BY_MARKETPLACE` in `frontend/src/utils/uploadLinks.js` (UploadPage imports it); do not restore individual visibility flags that can leak another marketplace's file type into the current selection. Uploads is the only page that runs the marketplace importers; other pages (Payment Check, SOR AJIO, empty states) link to it with `components/UploadLink.jsx`, shown only to operators and admins. Data health (stored rows, business-date coverage, last successful upload) lives only on Uploads: `GET /api/upload/status` computes it once with `buildDataCoverage()` over `COVERAGE_SOURCES` (`backend/routes/upload.js`), scoped per marketplace and Myntra account, and the coverage tiles, Status Board chips and recon checklist all read that `dataCoverage`. Admin Center keeps no data-health logic and links to Uploads; connection state stays in the global `ServiceStatusBanner`.

The **SOR Level Payment Reco** workspace (invoice-grain reconciliation across Myntra Jabong India Pvt Ltd, Zepto Limited, Reliance Retail Ltd (AJIO), Cocoblu Retails) is documented in [`docs/SOR_LEVEL_PAYMENT_RECO.md`](SOR_LEVEL_PAYMENT_RECO.md). Workspace is `EXPORT_ROLES` (analyst+) only — enforced both in `frontend/src/navigation.js` and per-route in `frontend/src/App.jsx`. Audit integration piggybacks on the existing `upload_log` via the `trg_sor_upload_log_mirror` trigger so Audit History surfaces SOR uploads without a code change.

## Outstanding Payments & Accounts Payable / Receivable Architecture

The **Outstanding Payments** workspace (`/outstanding-payments`) shows what every marketplace still has to pay, computed live:

1. **Reconciliation Invariant**:
   - Outstanding = invoice value of orders awaiting payment (no settlement, no return, a status that can still be paid) + pending invoices. It is not reduced by the fees those orders will be charged.
   - The page shows the exact bridge: `Total orders − Returns − Marketplace fees − Payment received − Not payable now − Settlement difference = Orders awaiting payment`, `+ Pending invoices = Outstanding`. "Not payable now" is orders without a settlement whose status cannot be paid (packed, in transit, lost, cancelled); on Meesho it includes returned orders, because only the payment file states a Meesho refund. "Settlement difference" is what settlements added or withheld outside the fee and refund columns (offers, claims, part payments).
   - Orders with a settlement that paid nothing and no return (`no_payment_count` / `no_payment_amount`) are shown beside the total. Until 2026-12-26 they silently counted as settled.
   - Every seller account found in the data has its own row, so account rows add up to the channel. Shopsy rows count inside Flipkart.
   - Returns and cancellations deduct revenue at source (Net Due = ₹0), preventing artificial overstatement of expected cash flow.
   - `backend/services/orderStatusSql.js` is the one rule for which statuses can still be paid, used by Outstanding, the Dashboard unsettled figures and the reconciliation lists: returned or cancelled statuses (including `Return Initiated` and `Return Orders`), Myntra `SH` / `PK` (not delivered) and Meesho `Lost` / `Disposed` (claims, not sales) are not owed. A NULL status stays counted: Flipkart and Amazon send none, so delivery cannot be proven from it.
   - The summary and its drilldowns follow the page's marketplace, account and order-date filters (invoice date for invoices).

2. **Marketplace Branding & Componentization**:
   - `frontend/src/components/MarketplaceLogo.jsx`: Centralized official Brandfetch CDN logos (`Flipkart`, `Amazon`, `Myntra`, `Meesho`, `Reliance Retail (AJIO)`, `Cocoblu`, `Shopify`) with resilient inline color badges and offline fallback lettermarks.
   - Distinct sub-account badging for Myntra EJ (45833) and Myntra VB (10708).

3. **Ageing**: days from the order date (invoice date for invoices) to today in India, in four tiers: 0–15, 16–30, 31–60 and over 60. The tiers add up to the outstanding total; a row without a date is in the oldest tier. This is an age, not a due date: no verified payment terms are stored, so the page never says "overdue", and the configured grace and payment-cycle days are kept for reference only.

4. **Multi-Grain Audit Drilldown**:
   - **Unsettled Delivered Orders**: Active orders delivered to customers awaiting settlement.
   - **Returns & Cancellations**: Full accounting of refunded and RTO items with return reason and type tracking.
   - **Pending Invoices**: Invoice-level reconciliation matching billed invoices against actual payments.
   - Interactive `OrderDetailDrawer` for item-level fee and journey audit.

## Order identity

`orders` and `returns` are unique on `(marketplace, seller_account, order_item_id)`, so two sellers can hold the same item id. `backend/services/orderScopeSql.js` says which seller a row belongs to, and `sameOrderSql(x, o)` is the join condition for "the same order item":

| Rows | Scope |
|---|---|
| Meesho | the seller account |
| Myntra | `myntra_ej` (also stored as `45833`), otherwise `myntra_vb`: rows older than the account column are VB's |
| Shopsy | `flipkart`, which returns and settles Shopsy orders as its own |
| Everything else | the marketplace, `flipkart` when it is blank |

Every report that asks whether an order came back uses it, and so does the Myntra returns upload when it writes the return status onto orders. Joined on the item id alone, an order counted as returned because another seller had the same id returned, and was counted twice when both had. The scope sits inside a `CASE` so that PostgreSQL treats it as a filter on the item-id join; as a plain equality it expects 1 row in 200 and plans nested loops over the whole ledger.

The settlement totals follow the same rule: `order_settlement_totals_by_seller` has the key `(order_item_id, order_scope)` and joins to `orders` with `orderTotalsSql(s, o)`. Flipkart and Amazon settlement files carry no seller account, so theirs is the marketplace alone.

Known limit: `returns_received`, `order_spf_tracking` and `fee_disputes` store no seller account.

### Releasing the per-seller totals

`order_settlement_totals_by_seller` is a new table. The first start of the release creates it and fills it from `unified_settlements`; nothing alters or empties the former `order_settlement_totals`, which no code reads any more.

1. **Before the release** (done 2026-12-28, passed), run `node backend/scripts/settlement-scope-check.js` against production. It prints four counts from a read-only transaction. `orders_losing_their_payment` must be 0, apart from orders whose only payment belongs to another seller with the same id; any other means settlement rows are stored under another marketplace or account than their order, and has to be explained first.
2. **After the release**, bank received, fees and unsettled counts change only for ids that several sellers share.
3. **Rollback** needs no SQL: the previous release reads its own table again. That table stops at the payments imported before the release, and the first import (or `refreshOrderSettlementTotals`) brings it up to date.
4. The former table can be dropped one release later.

## Meesho native reconciliation

Meesho orders, returns and the payment workbook are imported as persisted jobs into account-scoped event tables, rolled up per sub-order, and shown on Payment Check → Meesho (`/api/meesho/*`). A Meesho file posted to the generic `/orders` or `/returns` route is detected and imported by the same native pipeline instead of the Flipkart column mapper (which would otherwise report missing `Order Item ID`, `QTY` and `Amount`). After the event rows merge, the rollup projects into `orders` / `returns` on `(marketplace, seller_account, order_item_id)`; startup and the refresh recreate that unique index if it is missing. Design: [`MEESHO_RECONCILIATION.md`](MEESHO_RECONCILIATION.md).

## Amazon SP-API sync

Automatic fetch of Amazon orders, warehouse (QWHF) per line, FBA returns, reimbursements, settlements and COD/prepaid
method: a first fetch from 1 April that resumes and catches up by itself, then weekly increments. The orders, FBA-return and
settlement importers are the existing ones; credentials come from GitHub Secrets into the VPS `.env`; chunks are resumable; a guarded script
resets history. Seller Flex (QWHF) returns stay a manual upload. Everything is linked by the Amazon order id and shown
per order (`GET /api/amazon-sync/order/:orderId`, "Amazon order trail" in the order drawer) and as progress on Uploads →
Amazon (`GET /api/amazon-sync/status` → `firstFetch`). Full design: [`AMAZON_SPAPI_SYNC.md`](AMAZON_SPAPI_SYNC.md); data
layout, keys and the multi-SKU rules: [`AMAZON_SPAPI_DATA_STRUCTURE.md`](AMAZON_SPAPI_DATA_STRUCTURE.md). Expected
Amazon fees (published Amazon.in card plus the seller's own rules): [`AMAZON_RATE_CARD.md`](AMAZON_RATE_CARD.md).

## Agent Tooling (graphify + ponytail)

Coding agents navigate the code through a local, code-only knowledge graph
built by [graphify](https://github.com/Graphify-Labs/graphify) in
`graphify-out/` (git-ignored, rebuilt per clone, `GRAPHIFY_BACKEND=none`), and
follow the [ponytail](https://github.com/DietrichGebert/ponytail) ruleset for the
smallest complete change. `scripts/agent-bootstrap.mjs` installs and checks both
(`npm run agent:bootstrap` / `agent:check` / `graph:update`); the binding rules
are AGENTS.md section 0 (mirrored in GEMINI.md) and the full guide is
[AGENT_TOOLING.md](AGENT_TOOLING.md). The graph's god nodes mirror the boundaries
above: on the backend `getPool()` (database access) and `optionalNumber()` /
`optionalString()` (shared upload parsing), on the frontend `useFetch()` (data
loading) are the most connected symbols.

## Verification

From `backend/`, run `npm test` (on `master` as of 2026-11-18: 104 test files / 840 tests, of which 1 file / 8 tests are skipped). From root, run `node desktop/tests/test_desktop_auth.js` (6 tests). From `frontend/`, run `npm run build`. Add a regression test whenever a report definition, permission, or upload parser is changed.

## OMSGuru SKU mapping sync

A nightly read-only fetch of OMSGuru channel listings stores them per marketplace (`omsguru_listings`, `omsguru_skus`)
and adds the marketplace SKU mappings missing from `sku_master`.
Design: [`OMSGURU_SYNC.md`](OMSGURU_SYNC.md).

