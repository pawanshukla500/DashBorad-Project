# Fee audit (Payment Check)

Reconciliation → **Payment Check** (`/payments`,
`frontend/src/pages/PaymentReconciliationPage.jsx`) is the only page that shows
marketplace fees **charged vs expected** from the rate card. Every order-grain
expected fee comes from one engine, `backend/services/feeAudit.js`, served by
`GET /api/rate-card/reconcile`. Other pages show either the rate-card estimate
(Sales) or a drill-down of the same engine (the order drawer), and link here.

This document is the contract for that page, its engine and the endpoints it
replaced (duplicate set 2 of 11, 2026-12).

## 1. Where each check lives

| Marketplace | What Payment Check shows | Engine |
|---|---|---|
| Flipkart / Shopsy | `FeeAuditPanel` (**Reconciliation** · Fee breakdown · By month · Order issues) with a seller-account picker; default is all accounts | `feeAudit.js` + `flipkartReco.js` (§3a) |
| Myntra (VB / EJ) | Sub-tabs Month-wise settlement summary (`monthly`) · Reconciled orders (`orders`) · Non-order deductions & credits (`nod`) · **Rate card check** (`rate`). The rate card check needs one account; on All accounts it asks for one | `feeAudit.js` |
| Meesho | Sub-tabs Sub-orders (`orders`) · Claims & compensations (`claims`) · **Rate card check** (`rate`) | `feeAudit.js` |
| Amazon | `AmazonReconciliationPanel`: settlement charges vs `amazon_rate_card_rules`. The rules are edited on Rate Cards → Amazon, not here | Amazon rules engine (unchanged) |
| Invoice marketplaces | Payment exceptions · Rate discrepancies · All invoices: invoice-grain commission check | `auditInvoiceRow()` in `backend/routes/mpSettlement.js` |
| Ledger marketplaces, SKU benchmark | Unchanged | — |

`FeeAuditPanel` is never rendered for Amazon or for invoice / ledger marketplaces.

## 2. URL contract

```text
/payments?mp=<id>&account=<seller_account>&framework=shopsy&sub=<panel sub-tab>&view=reconciliation|breakdown|monthly|issues&month=YYYY-MM&status=overcharged|undercharged|no_rule
```

- `mp`: a `mp_config` marketplace id, or `sku-benchmark`. A configured id such as
  `?mp=cocoblu` survives the first render: the fallback to the first marketplace
  runs only after `mp_config` has loaded (or failed) and the id is not in it.
  Shopsy is never a marketplace here: an old `?mp=shopsy` link opens Flipkart
  with `framework=shopsy`. SOR portals (Cocoblu, Zepto) get no tab; `/sor` owns
  them, and only an explicit `?mp=` deep link still opens their old panel.
- `framework`: `shopsy` narrows the Flipkart tab to Shopsy orders and the
  `shopsy` rate card; absent means all Flipkart orders, Shopsy included.
- `account`: the seller account. Myntra accepts only `myntra_vb` / `myntra_ej`;
  anything else, or no value, means all accounts.
- `sub`: the Myntra / Meesho panel sub-tab. A valid `view` on Myntra or Meesho
  forces `sub=rate`.
- `view` must be `reconciliation` (Flipkart / Shopsy), `breakdown`, `monthly`
  or `issues`, and `month` must be `YYYY-MM`; anything else is ignored.
  `breakdown` stays the default.
- `status` is the Order issues filter (`FEE_AUDIT_STATUSES`); absent or unknown
  means all issues, which is never written to the URL. The Exception Inbox
  opens `view=issues&status=no_rule`.
- A `month` with no orders inside the selected dates (Statements ignore the
  date filter) shows a "No orders in <month> within the selected dates" notice:
  no KPIs, and both month exports stay disabled.
- Tab clicks rewrite the URL with `replace`, drop `sub` / `view` / `month` /
  `status`, and restore the account last used on that marketplace's tab.
- `ROUTE_FILTERS['/payments']` is dates only: the marketplace comes from `?mp=`,
  not the global FilterBar.

Build links only with `frontend/src/utils/paymentCheckLinks.js`:

- `paymentCheckHref(marketplace, { view, month, sub, account })` takes a FilterBar
  marketplace id. `myntra_vb` / `myntra_ej` become `mp=myntra&account=<id>`.
  `view` and `month` are kept only for `flipkart`, `myntra_vb`, `myntra_ej` and
  `meesho`; Amazon and invoice / ledger marketplaces get `?mp=<id>` only.
- `hasFeeAudit(marketplace)` says whether a row may show a fee-audit link.
- `legacyFeeAuditHref(globalMarketplace)` maps an old `/rate-audit` bookmark:
  All / Flipkart → `mp=flipkart&view=breakdown`; Shopsy →
  `mp=flipkart&framework=shopsy&view=breakdown`; Myntra accounts →
  `mp=myntra&account=<id>&sub=rate&view=issues`; Meesho →
  `mp=meesho&sub=rate&view=issues`; anything else → `mp=<id>`.

Redirects (`frontend/src/App.jsx`): `/rate-audit` → `LegacyFeeAuditRedirect`
(reads the global marketplace filter); `/amazon-reconciliation` →
`/payments?mp=amazon`. Both were removed from the Payment Check nav aliases.

## 3. The engine (`backend/services/feeAudit.js`)

### Rate cards

- `loadRateCards()` loads one card per (marketplace, seller account) through
  `loadFromDb()` in `backend/services/rateCard.js`: that account's rows, then
  the `default` account's. It never falls back to the Flipkart Excel workbook.
- Myntra orders without an account are `myntra_vb`; other marketplaces use
  `default` (`ACCOUNT_SQL`, shared with `routes/export.js` and
  `routes/exceptions.js`).
- A marketplace with no DB rules is "not configured": every settled order is
  `no_rule`, `rulesConfigured` is false, and the page shows a "Rate card not
  configured" banner instead of claiming there are no discrepancies. The
  request never fails because rules are missing.
- A card that could not be read (`loadFromDb()` returns `null` only when a
  query failed) makes `loadRateCards()` throw: the request answers 500 and
  nothing is memoised or cached, so a connection reset is never reported as
  "not configured". The Exception Inbox fails the same way rather than raising
  a "Missing rate card" item for every category. `loadFromDb()` logs the
  underlying error before returning `null`, and startup ensures every column
  it selects exists on the `rc_*` tables (`ensureRateCardLoaderColumns` in
  `backend/db/initDb.js`, self-versioned `2026.12.rc-loader-columns-1`, run on
  already-current databases too): the same ALTERs in the full startup pass
  never run there, so a table created before a column existed (collection
  `fulfilment_type`, fixed-fee `fulfilment_type`, franchise
  `marketplace`/`seller_account`) failed every card load and the order
  drawer died with "The flipkart rate card could not be loaded". The loader
  orders by the table-qualified `start_date` / `id`: `rc_pick_pack` and
  `rc_reverse_shipping` select `*` plus a formatted `start_date` alias, so a
  bare `ORDER BY start_date` was ambiguous in PostgreSQL and every card load
  (Flipkart, Myntra, Amazon) still failed on production after the columns were
  ensured (log: `ORDER BY "start_date" is ambiguous`, 2026-12-16).
  `rateCardLoaderColumnsPostgres.test.js` now runs the real `loadFromDb`
  against PostgreSQL with dated rows in all six tables.

### Inputs

`buildFeeAuditQuery()` is one parameterised query: `orders` LEFT JOIN
`order_settlement_totals_by_seller` (fee columns, `net_bank`, `refund_amount`,
`settled_row_count`, `settled_sale_amount`, `settled_quantity`), plus a
`fee_disputes` CTE (`jsonb_object_agg(fee_type, dispute_status)` per order line).
Filters: marketplace, optional seller account (absent = all accounts),
`YYYY-MM-DD` dates on `order_date` (malformed dates are ignored) and an optional
category. No user value is interpolated.

- **Rate category vs master category.** The rate lookup uses the marketplace
  category `o.category` (`rate_category`, shown as the rate-card category key
  after `normalizeCategory()`). The category filter and the displayed category
  use the master category, `MASTER_CATEGORY_SQL` + `MASTER_CATEGORY_JOINS` from
  `backend/services/categorySql.js`.
- Brand is `COALESCE(NULLIF(o.brand, ''), o.brand_name)`. Weight is the upper
  bound of an `a-b` slab in kg (`parseWeightKg()`, 0.5 when unknown).
- `order_type` is passed through as the payment type and `calculateFees()`
  lowercases it, so only `postpaid` takes the postpaid collection rate. A
  read-only check of production (2026-12-03) found Flipkart stores `Prepaid`,
  `Postpaid` and `PartPaid` (no COD value), Myntra `PPMP` / `SJIT` and Amazon
  `standard` / `exchange`. `PartPaid` is priced at the prepaid rate, as
  `calculateFees()` always did (a `shortcut:` comment in the code); map it once
  a rate card publishes a separate part-paid collection fee.

### Price base and quantity

| | Rule |
|---|---|
| `feeBase()` | Myntra: `total_share_amount`, else `final_invoice_amount` (orders has no seller price). Others: `settled_sale_amount` when > 0, else `final_invoice_amount`. Flipkart's `settled_sale_amount` is `sale_amount + total_offer_amount + my_share`, the price it charges fees on |
| `feeQuantity()` | `settled_quantity`, else `qty`, else 1 |
| `calculateFees(rc, { …, price, quantity })` | Price bands are looked up on the unit price (`price / quantity`); percentage fees apply to the line total; flat fees (fixed, franchise, flat collection, pick & pack, reverse shipping) are multiplied by the quantity. At quantity 1 the output is unchanged. GST is 18% of commission + fixed + collection + pick & pack + franchise, plus reverse shipping at its dated rate (§3a) |

**Fee columns of `order_settlement_totals_by_seller`.** Every fee column is summed over
**all** settlement rows of the order, so a reversal is a credit and the fees of
return rows count. Flipkart (which includes Shopsy ledger rows) stores a charge
negative and is negated; Meesho, Amazon and Myntra rows hold a charge positive.
`other_fee` holds what Flipkart's Marketplace Fee contains beyond the stored
columns. Profit & Loss, `/summary`, Statements MP fees and the Outstanding
Payments fee column all read these.

Amazon and Myntra summed paid rows until 2026-12-28. That also left out the
charges on rows that paid nothing, above all the retained fees of fully returned
orders, so **Amazon's fee totals are higher than before**, not lower, and the
Outstanding Payments settlement difference falls by the same amount. Net bank
receipt and gross profit do not change. The owner
accepted the new totals on 2026-12-28, from a before/after comparison kept out of
this public repository.
The stored totals are
recomputed once by `2026.12.reversal-netting-1`, which runs after the API is
ready (it reads the whole ledger); until it finishes, the old figures show. A
failed run is retried on the next start. Rolling the code back needs no step:
the next import rebuilds the totals with the older expression.

Because a returned order's fees are now net of the reversal, the rate card check
(outside the Flipkart ledger) neither calls such an order undercharged nor
compares its GST, TCS and TDS; a charge above the card is still flagged.

Adding the `other_fee` column is what rebuilds an existing model once.

`order_settlement_totals_by_seller` carries the two new inputs, both over paid rows
(`bank_settlement > 0`):

- `settled_sale_amount = COALESCE(MAX(sale_amount), 0)`: `MAX`, not `SUM`, so a
  re-settlement that repeats the sale line never doubles the base.
- `settled_quantity = MAX(quantity)`.

They are `LATER_COLUMNS` (`NUMERIC(14,2) NOT NULL DEFAULT 0` and `INTEGER`):
the next migrating start adds whichever is missing and rebuilds the model once,
on both startup paths, with no `CURRENT_SCHEMA_VERSION` bump. `ALTER TABLE`
takes an ACCESS EXCLUSIVE lock on a table every report joins, so deploy off-peak.

### Comparison

This table is for Myntra and Meesho. Flipkart orders use the settlement ledger
(§3a).

| Fee line (`key` = `fee_disputes.fee_type`) | Expected | Charged |
|---|---|---|
| `commission`, `fixed_fee`, `collection_fee`, `pick_pack`, `franchise_fee` | `calculateFees()` | paid-row column |
| `shipping_fee`, `reverse_shipping` | not compared (no forward-order rule) | paid-row column (`reverse_shipping` over all rows) |
| GST on fees | 18% × (commission + fixed + collection + pick & pack + franchise) | `gst_on_mp_fees` |
| TCS / TDS | 1% / 0.1% of the fee base | `tcs` / `tds` |

The Fee breakdown also shows a separately labelled "Statutory check: 18% of
actual MP fees".

`auditOrder(rc, order)`:

- `diff = charged − expected` per compared line, on the rounded expected value
  so line, month and fee totals agree to the paisa. A line whose charged amount
  is 0 (not itemised on the paid row) is not compared.
- A line is an **issue** when `|diff| > ₹2` (`FEE_AUDIT_TOLERANCE`). An issue
  carries `{ key, fee, expected, actual, diff, overcharged, disputeStatus }`.
- Status: `no_settlement` (no paid row), `no_rule` (no DB rules, no marketplace
  category, a zero fee base, or no commission, fixed, collection or pick & pack
  rule for the category: a franchise row can be generic `all`, so it alone does
  not count), `ok`, `overcharged` (any positive issue) or `undercharged`.
- The result also carries `feeBase`, `quantity`, `invoiceAmount`,
  `rateCategory` and `rateCategoryKey`.

### Aggregation (`aggregateFeeAudit()`)

- **Actual totals** (net settled, refunds, fee charges, deductions) cover every
  order with an `order_settlement_totals_by_seller` row, the same universe as the Sale
  Statement; there is no `final_invoice_amount > 0` condition.
- **Expected and variance** cover comparable settled orders only (`ok`,
  `overcharged`, `undercharged`).
- `summary` keeps the old keys (`totalOrders`, `checkedOrders`, `issueCount`,
  `overchargedCount`, `underchargedCount`, `totalOvercharged`,
  `totalUndercharged`, `issuePct` = issues / checked orders) and adds
  `ordersWithSettlement`, `settledOrders`, `noRuleOrders`, `saleValue` (fee
  base), `invoiceValue`, `netSettlement`, `refunds`, `returnOrders`,
  `totalDeducted`, `deductionPct`, `feeVariance` and `expectedNet`.
- **Fee variance** is Σ(charged − expected) over every compared MP fee line,
  including lines inside the ±₹2 tolerance. **Expected net** = net settled +
  fee variance.
- A return is an order with `refund_amount > 0.01`.
- `byFee`: charged, expected, charged on compared orders, variance, coverage %,
  % of sales (of the fee base) and % of total deductions.
- `byMonth` (order month `YYYY-MM`): orders, settled / checked / issue / return
  counts, return amount, settled sale (fee base), gross invoice, net settled,
  deducted, fee variance, expected net and effective rate %.

### Caching

The orders are read and audited 500 at a time (`readInBatches()`), so a full
history is never in memory at once and other requests are answered between
batches. `computeFeeAudit()` memoises up to 3 audits keyed by the report-cache
generation (`reportCacheGeneration()`), the data version and the scope, so issue
pages, status filters and the export reuse one computation. Each call first
drops entries of an older generation or version, which can never be served
again. Nothing is memoised when the data version cannot be read.

## 3a. Flipkart reconciliation (`backend/services/flipkartReco.js`)

Expected vs actual settlement per order item. It is part of the one engine:
`feeAudit.js` is its only caller, so the Reconciliation view, the fee views and
the order drawer cannot disagree.

**Sign convention.** Money in is positive, deductions are negative.
`difference = actual − expected`; negative means short paid. Every column adds
up to Net settlement.

**Actual** is the signed sum of **all** `fk_settlement_orders` rows of the order
item (not only the paid rows, and never `ABS()`): a reversal is a credit, not a
second charge. Net settlement is the sum of `bank_settlement`.

**Expected**, per line:

| Line | Rule |
|---|---|
| Gross sales | Settled sale value (`sale_amount` + offer adjustments); the refunded value or the invoice when no sale row exists |
| Sales returns | Gross × returned fraction |
| Commission | Rate card, retained share only (reversed on every return) |
| Fixed, collection, pick & pack, franchise | Rate card; kept on a customer return, reversed on RTO and cancellation. FBF with no pick & pack rule is unverified; non-FBF is 0 |
| Reverse shipping | Rate card (price band, settled weight and zone), customer returns only; flat per returned unit |
| Forward shipping, EMI, installation, tech visit, uninstallation, Shopsy marketing, cancellation, other | 0 |
| Customer add-on recovery, claims | As settled (no rate rule exists) |
| GST | 18% on service fees; reverse shipping 18% for NEFT dates before 2026-11-03, 5% from then |
| TCS, TDS | 0.5% and 0.1% of the taxable value kept |

`other_fee` is `marketplace_fee` minus the known columns, so a new Flipkart fee
stays visible. A fee with no rate rule is accepted as charged and named in the
reason.

**Rate date.** A settled line is priced by the `order_date` on its settlement
rows; the `orders` row is used only when the settlement has none. Flipkart picks
the rate by its own order date, and some `orders` rows are dated days later,
which moved them into the next rate period.

**Returns.** A refunded row is classified by the settlement `return_type`
("Customer Return", "Logistics Return" = RTO), then the returns report; with
neither, a reverse shipping charge means customer return, otherwise cancelled.

**Status** (first match): `pending` (nothing settled) → `partial` (sale row
missing, or return recorded and refund not settled) → `no_rate_card` →
`short_paid` / `excess_paid` (net differs by more than ₹2) → `line_mismatch`
(a line differs by more than ₹2, net does not) → `matched`.

**Summary = order rows.** Both come from one pass; totals are summed in paise.
Fee rows that are zero on both sides are left out.

**Observed in settlement data (checked read-only, 2026-12):** fees follow the
rows above, and RTOs carry no reverse shipping. The expected side is only as
good as the configured rate card: months whose card differs from what Flipkart
charged show as mismatches until the card is corrected.

**Reverse shipping, observed (2026-12-23).** Charges change by order date, not
return date. They fall in two category groups (ethnic set, sari, lehenga choli;
and kurta, top, shirt, dupatta) with price bands from 1 August 2026. A share of
lines just under the ₹500 and ₹1,000 band edges is charged the next band's rate
on the settled price; the price Flipkart bands on is not known, so those lines
stay flagged.

**Reverse shipping rows before 1 November 2026** (Flipkart, `default` account,
loaded 2026-12-23) come mostly from the charges observed in settlements, not from
a published Flipkart card. For those dates the audit checks charges for
consistency; it cannot detect an overcharge that was applied to every order.

**Not in the table:** non-order charges (storage, ads, non-order SPF claims) and
settled order items that have no row in `orders`.

## 4. API

`GET /api/rate-card/reconcile` reads explicit params only: `startDate`,
`endDate`, `marketplace` (`myntra_vb` / `myntra_ej` become `myntra` + that
account), `seller_account` (absent or `all` = all accounts), `category` (master),
`status` (`issues` | `overcharged` | `undercharged` | `no_rule`; anything else is
400), `issuesPage`, `issuesPageSize` (≤ 200, default 50) and `export=1`.

Response: `{ marketplace, sellerAccount, rulesConfigured, summary, byFee,
statutoryGst, byMonth, issues: { rows, total, page, pageSize, status } }`.

`view=reconciliation` (Flipkart / Shopsy, otherwise 400) returns §3a instead:
`{ marketplace, sellerAccount, rulesConfigured, particulars, counts,
orders: { rows, total, page, pageSize, status } }`. It takes `recoStatus`
(`settled` default, `all`, `mismatch` or a status) and `orderId` (order id, with
or without `OD`, or order item id; at most 40 characters; ignores the dates).
The summary covers every order of the filter, not only the page. `export=1` is
analyst+ and limited to 50,000 orders. With no dates picked the page asks for
last month.

- It goes through `reportCacheMiddleware` and its concurrency gate.
- `export=1` returns every issue row and is analyst+ (`requireRole`), checked
  **before** the cache, because cache hits never reach the handler. It runs
  under the concurrency gate but is not stored in the report cache
  (`issueExportJson()` sends it in pieces): the memo already holds the full
  list.
- Every successful mutation, including a dispute status change, invalidates the
  whole report cache.

Other callers of the engine:

- `GET /api/order/:orderItemId` returns `rcAudit` (status, configured, fee base,
  quantity, invoice amount, rate-card category key, tolerance 2, lines, issues,
  totals) from the same query and `auditOrder()`. It is `null` for Amazon.
- `orderFeeService.attachRcFees()` (the Sales "Rate-card estimate" columns) calls
  `expectedFeesForOrder()` over the same DB-only `loadRateCards` as this engine
  (never the Excel workbook behind `getRateCard`). `toAuditOrder` resolves the
  Shopsy channel marketplace in JavaScript (mirroring `IS_SHOPSY_ORDER`), so a
  legacy Shopsy order stored under `flipkart` prices from the `shopsy` card on
  the Sales list exactly as the SQL audit paths price it. `GET /api/orders`
  selects `settledSaleAmount`, `settledQuantity` and the audit's brand
  expression `COALESCE(NULLIF(o.brand, ''), o.brand_name)` for it.
- The Exception Inbox `missing_rate_card` item groups orders by (marketplace,
  stored account, category) and keeps those `hasCommissionRule()` cannot price
  with the same DB-only card (looked up under the normalised account). Its key
  stays `rate:<mp>:<stored account>:<category>` (a NULL account reads `null`),
  so saved resolutions still match. It links to
  `/payments?mp=<mp>[&account=]&view=issues&status=no_rule`. Only Flipkart
  (with Shopsy), Myntra and Meesho are checked: Amazon's fees are audited with
  `amazon_rate_card_rules`, not `rc_*`, and Amazon Payment Check shows its own
  coverage, so an `rc_*` gap there was a false alarm.

`backend/tests/feeAuditSingleEngine.test.js` fails if `routes/data.js` joins
an `rc_*` table, if a removed route returns, if any route other than
`POST /api/rate-card/calculate` and `/compare` calls `calculateFees(`, if the Sales
estimate or the drawer stop using the feeAudit exports, or if the export role
check moves after the cache.

## 5. The page

`FeeAuditPanel({ marketplace, account, view, onViewChange, month, onMonthChange, status, onStatusChange })`
(`frontend/src/pages/FeeAuditPanel.jsx`) makes one `fetchRateCardReconcile()`
request with explicit params (marketplace, account, the global dates, status,
page) that serves all three views. Payment Check owns `view`, `month` and
`status` in the URL. The palette leads with brand `#902A4A`.

- **Fee breakdown**: KPIs (Settled sale (fee base), Total deducted, MP fees,
  Taxes, Net settlement, Fee variance with expected net), a composition bar, the fee table (Charged / Expected / Variance / Coverage), the
  tax lines and the statutory GST check.
- **By month**: month chips (`aria-pressed`, `?month=`), KPIs, the month table
  (settled sale (fee base) kept apart from gross invoice, returns, effective
  rate), "Export month", and the analyst+ "Detailed monthly report" for the
  selected chip (`GET /api/export/monthly-detailed` with `seller_account`, so
  Myntra VB and EJ never mix; its fee columns are labelled as raw settlement
  ledger values: signed, all rows). The report is enabled only for a listed
  month chip. Links go to Outstanding Payments (`outstandingHref()`) for
  payments still due, to Cash Flow for SPF, and to Statements (Bank receipts by
  payment month) for storage and ads.
- **Order issues**: status filter (All issues, Overcharged, Undercharged, No
  rule) with counts, 50-row server paging, master category and rate-card key,
  invoice amount and "Sale price (fee base)", the order drawer on the order id,
  and "Export issues" (`export=1`, file
  `<Marketplace>[_<Account>]_Fee_Audit_<status>_<date>`). Operators and admins
  (`OPS_ROLES`) get a dispute `<select>` that updates optimistically and
  reverts with an alert if the save fails; other roles see a read-only chip.
- Exports use `ExportButton`, which viewers see as "Export (analyst+)".

### Amazon

`AmazonReconciliationPanel` (named export, `frontend/src/pages/AmazonReconciliationPanel.jsx`)
only reports. Its rules are edited by `AmazonRateCardEditor`, mounted on Rate
Cards → Amazon under "Payment Check rules (amazon_rate_card_rules)", above the
`rc_*` grid labelled "Sales estimate / Calculator (rate-card grid)". The editor
adds a "Valid to" date and a priority, and builds its tabs from the API's
`feeCatalog`. Payment Check → Amazon reads the `default`-account rules. The two
Amazon rate stores are not merged.

Coverage comes from `summarizeAmazonFees()` (`backend/services/amazonReconciliation.js`).
Per fee, `eligibleLines` are the lines Amazon charged it on or a rate expects it on;
`configuredLines` (Lines checked) are those a rate priced, so checked is never more than
eligible. The rest is split into `returnReviewLines` (charges on returns),
`sharedShipmentLines` and `unconfiguredLines` (Needs a rate). Expected, `comparedTotal`
(Charged, checked lines) and variance cover the checked lines only; Net charged covers
every line. Figures of another account or month are never shown under the current one.

### Myntra statement views

`MyntraReconciliationPanel` (month-wise summary, reconciled orders, non-order deductions)
loads the totals and the order page with `useFetch`. While an account loads the cards and
tables show their skeleton, a late answer for another account is dropped, and a failure
shows `ReportError` with Retry, never the previous account or "no records". These views
cover the whole stored history, so the header date filter is offered on `sub=rate` only.

### Invoice marketplaces

`GET /api/mp-settlement/invoices` returns `rate_audit` (`matched`,
`overcharged`, `undercharged`, `notConfigured`, `discrepancy`,
`totalOvercharge`, `totalUndercharge`, per-status `counts`, `configured`,
`rulesCount`) over **every** matching invoice, only with `includeRateAudit=1`
(the panel's overview request) or when `rate_status` filters the list. The
audited set is memoised per report-cache generation, data version and filter
(up to 4 entries, older versions dropped; never when the card could not be
loaded), so every `rate_status` page and the export reuse one pass instead of
re-auditing all invoices per page. `rate_status`
(`matched` | `overcharged` | `undercharged` | `not_configured` | `discrepancy`)
filters the list server-side; `status` accepts a comma list. The panel reads its
banner, KPI and tab counts from one overview request, pages each view 50 rows at
a time, and "Download exception file" pages through every invoice
(`fetchAllMpInvoices`, 500 per request). "Payment exceptions" is
`status=Pending,Partial,Disputed`. The invoice check still loads its card with
`getRateCard()`, which keeps the Excel fallback.

### Other entry points

- **Statements** (`/statement`): the Reconciliation tab is gone. The Sale
  statement's MP fees is `totalMpFees`, the fees of settled orders from
  `order_settlement_totals_by_seller`. Each Flipkart / Myntra account / Meesho row has a
  "Fee audit" link to `view=monthly&month=<monthKey>` (`monthKey` is `YYYY-MM`
  from SQL, so there is no client-side UTC month shift); the link is hidden for
  All, Amazon and invoice marketplaces. "Also see" links to "Fee audit (Payment
  Check)"; its Return Tracking link shows only to `OPS_ROLES`, who can open it.
- **Sales**: the Orders table keeps the "Rate-card estimate" columns, without
  the charged-vs-estimate marker, and adds an "Audit fees" link to
  `view=issues`.
- **Order drawer**: "Charged vs rate card" renders `rcAudit` (±₹2, fee base,
  invoice amount, quantity, rate-card key, status banner). Taxes and shipping
  are not compared there.
- **Order drawer statement**: `statement` on the same response lays those engines'
  lines out as expected vs actual settlement, signed as money moves
  ([ORDER_WISE_RECONCILIATION.md](ORDER_WISE_RECONCILIATION.md)).
- **Uploads**: "Review Amazon payment parameters" goes to `/payments?mp=amazon`.

## 6. Removed

All now answer 404 (API) or redirect (pages):

| Removed | Replaced by |
|---|---|
| `GET /api/rate-card/fee-summary`, `/intelligence`, `/rc-entry-reco`, `/rc-entry-orders` | `GET /api/rate-card/reconcile` |
| `GET /api/settlement/reco-statement`, `/order-fee-compare`, `/order-fee-detail`, `/fee-leaks` | Payment Check views |
| `GET /api/settlement/orders` | Nothing: no page called it |
| `GET /api/reconcile/rate-audit` | `GET /api/rate-card/reconcile` |
| `GET /api/mp-settlement/invoices/rate-audit` | `rate_audit` on `GET /api/mp-settlement/invoices` |
| `reconcileOrder()` in `services/rateCard.js` | `auditOrder()` |
| `RateAuditPage.jsx`, `AmazonReconciliationPage.jsx`, `FeeAlertBanner.jsx` | `FeeAuditPanel.jsx`, `AmazonReconciliationPanel.jsx` |
| Client helpers `fetchRateCardFeeSummary`, `fetchFeeIntelligence`, `fetchRcEntryReco`, `fetchRcEntryOrders`, `fetchRecoStatement`, `fetchOrderFeeCompare`, `fetchOrderFeeDetail`, `fetchFeeLeaks`, `fetchRateAudit`, `fetchMpInvoiceRateAudit`, `fetchSettlementOrders`, `fetchAllSettlement` | `fetchRateCardReconcile` (explicit params), `fetchMpInvoices` / `fetchAllMpInvoices` |
| `/rate-audit`, `/amazon-reconciliation` pages | Redirects (section 2) |

## 7. Number changes

- **% of sales** and the effective rate use the settled sale amount (fee base),
  not the invoice.
- **Sale statement MP fees** sums the fees of `order_settlement_totals_by_seller`; the old
  `ABS()` over every ledger row counted a fee and its reversal twice.
- **Flipkart fee totals** (2026-12) are signed over all rows. They were `ABS()`
  over paid rows, which overstated commission, TCS and TDS and understated GST,
  fixed and pick & pack fees. Net bank and profit did not change.
- **Statements cash view** (Bank receipts by payment month, 2026-12): Total
  received no longer subtracts fees from a bank figure already net of them, or
  adds again the SPF already inside it (Flipkart). See §7a.
- **Myntra expected fees** use `total_share_amount` as the base.
- **Multi-unit lines** look up bands on the unit price and multiply flat fees by
  the quantity.
- **Expected net** is net settled + fee variance.
- **Flipkart** includes every seller account unless one is picked (the old
  report read the `default` account unless one was passed).
- **Return orders** are a real count: orders with a refund above ₹0.01.
- **Invoice marketplaces**: Payment exceptions, Rate discrepancies and the
  export cover every invoice, not the first 500.
- **Order drawer** flags a fee at more than ±₹2 (was ±₹0.5) and no longer shows
  Net to Seller or tax comparison rows.
- **Detailed monthly report** for a Myntra account no longer includes the other
  account.
- Viewers lose the old Reconciliation-tab CSV; the fee-audit exports are
  analyst+.

## 7a. Statements: bank receipts by payment month

`cashFlow` in `GET /api/settlement/sale-statement` is money received, grouped by
payment month.

What `bank_settlement` in `unified_settlements` already contains (checked
read-only against production):

| Marketplace | Fees | SPF / claims | Refunds | Money from orders |
|---|---|---|---|---|
| Flipkart | netted | included (`protection_fund`) | netted | `bank_settlement` |
| Amazon | netted (sum of every settlement line) | included | netted | `bank_settlement` |
| Myntra | netted | none on order rows | **not** netted | `bank_settlement + refund` (`refund` is negative) |
| Meesho | netted | included | netted | `bank_settlement` |

- **Cash in** is the money from order settlements (last column above).
- **Ads, Storage, Other** are account-level lines in the same transfers that
  belong to no order (`services/statementCash.js`; Meesho:
  `meeshoNonOrderLinesSql`): Flipkart `fk_ads`, `fk_google_ads`,
  `fk_storage_recall` and `fk_spf_claims`; Amazon settlement lines without an
  order id; Myntra non-order deductions; Meesho referral and platform lines.
- **Total received** = Cash in + Ads + Storage + Other.
- **Fees in cash in** (the `order_settlement_totals_by_seller` rule, summed by payment
  month) and **SPF in cash in** (`protection_fund`) are information only.
- **Not included:** the Flipkart workbook's MP Fee Rebate, Value Added
  Services, TCS_Recovery and TDS sheets are not imported.

Test: `backend/tests/statementCashFlow.test.js`.

## 8. Tests

- Backend: `feeAudit.test.js` (engine), `feeAuditRoute.test.js` (route and
  params), `feeAuditSingleEngine.test.js` (source guard), `flipkartReco.test.js` (§3a), plus
  `invoiceRateAudit`, `orderFeeService`, `schemaInitLocking`,
  `settlementReadModels`, `rateCardInputValidation`, `exportValidation`,
  `dataOptimizationFollowups` and `parseMarketplaceFilter` (was
  `orderFeeDetailQuery`).
- Frontend: `feeAuditPanel.test.jsx`, `paymentCheckLinks.test.js`,
  `paymentCheckRouting.test.jsx`, `feeAuditEntryPoints.test.jsx`,
  `rateCardLinks.test.js`, `reconciliationView.test.jsx` and `navigation.test.js`. Every `MemoryRouter` uses
  `useTransitions={false}`.
