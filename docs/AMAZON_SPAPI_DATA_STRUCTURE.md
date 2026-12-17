# Amazon SP-API: what is fetched and where it is stored

Companion to [`AMAZON_SPAPI_SYNC.md`](AMAZON_SPAPI_SYNC.md) (how the sync runs, the first fetch from 1 April and its
progress). This file is the data contract: for every stream, the Amazon report header, the table and column it lands in,
the key, and how orders with several SKUs are handled. Orders, FBA returns and settlements go through the same importer
the Uploads page uses; shipments sets the same order columns as the manual Sale Orders upload, and payments and
reimbursements are written only by the sync.

## 0. How the data is linked, order id wise

```
orders (one row per order id + SKU)
  ├─ returns             order_id + sku     FBA key <LPN>-<order id> (API), Flex key <RMA>-<mSKU> (manual upload)
  ├─ amazon_settlement_lines   order_id + sku   money: sale, tax, fees, refunds, Fulfillment Fee Refund
  │     └─ amazon_settlements  settlement_id    period, deposit date, total
  ├─ amazon_reimbursements     amazon_order_id + sku   claim detail (not summed with settlement lines)
  └─ orders.payment_method / warehouse_id       filled per order by the payments and shipments streams
```

| Question | Where it is answered |
|---|---|
| Everything for one order id | `GET /api/amazon-sync/order/:orderId`, "Amazon order trail" in the order drawer |
| How complete are the links | `GET /api/upload/linkage-health?marketplace=amazon` → `amazonLinks`, shown on Uploads → Amazon |
| How far the first fetch has got | `GET /api/amazon-sync/status` → `firstFetch`, shown on Uploads → Amazon |

Stored dates: business dates (`order_date`, `return_date`, `return_requested_date`) are the IST calendar day; the
`*_date_time` columns hold the exact instant. Settlement posted dates are `DD.MM.YYYY` in the report.

## 1. Orders (`GET_FLAT_FILE_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL` → `orders`)

One row per `(order_id, sku)` (`uq_orders_amazon_natural`, `marketplace = 'amazon'`). A real 14-digit
`order_item_id` is stored on every row; no `AMZ-` key is ever made.

| Amazon header | `orders` column | Note |
|---|---|---|
| amazon-order-id | `order_id` | order key |
| order-item-id | `order_item_id` | Amazon item id |
| merchant-order-id | `merchant_order_id` | |
| sku / asin | `sku` / `fsn` | |
| product-name | `product_name` | |
| purchase-date | `order_date`, `purchase_date_time` | |
| last-updated-date | `last_updated_date` | |
| order-status / item-status | `order_status`, `item_status` | |
| fulfillment-channel | `fulfilment_type` | AFN / Amazon → `FBA`, MFN / Merchant → `Flex`, anything else stored as sent (the manual importer's rule, kept as is). The Flex *warehouse* orders of this app are AFN lines shipped from QWHF: the shipments stream types each line from its centre (`amazon_fc_master`; QWHF is seeded `FBA` until an admin sets it to `Flex`) |
| sales-channel / order-channel | `selling_channel`, `order_channel` | |
| ship-service-level | `ship_service_level` | |
| quantity | `qty` | |
| currency | `currency` | |
| item-price | `final_invoice_amount` | |
| item-tax / shipping-price / shipping-tax | `item_tax`, `shipping_fee`, `shipping_tax` | |
| gift-wrap-price / gift-wrap-tax | `gift_wrap_price`, `gift_wrap_tax` | |
| item-promotion-discount / ship-promotion-discount | `item_promotion_discount`, `ship_promotion_discount` | |
| ship-city / ship-state / ship-postal-code / ship-country | `delivery_city`, `delivery_state`, `delivery_pincode`, `ship_country` | |
| promotion-ids | `promotion_ids` | |
| is-business-order, purchase-order-number, price-designation | `is_business_order`, `purchase_order_number`, `price_designation` | |
| fulfilled-by | `fulfilled_by` | |
| is-replacement-order, is-exchange-order, original-order-id, is-iba | same names | |
| (Orders API) `payment.paymentExecutions[].paymentMethod` | `payment_method` | `COD` or `PREPAID` (NULL when the order has no payment execution), same value on every line of the order |
| (derived) | `brand_name`, `brand`, `shipping_zone`, `category`, `marketplace` | brand constant; `shipping_zone` is `National` until the shipments stream places it (§5), and a later order-report re-fetch never overwrites a placed zone or type; category is derived from the SKU prefix (`EJ…` Sarees & Dress Materials, else Women's Kurtas & Kurtis) |

Not in the report, so filled from our own data and never guessed (a value that cannot be derived stays empty): `fnsku` (a SKU that maps to exactly one
FNSKU), `warehouse_id` / `shipping_zone` (see §5), `weight_slab`, `vb_export_sku`, `hsn_code`, COGS.
`is-prime` is not stored. `url` is stored (`orders.url`) but empty in the live report, and so is `item-tax`. Lines with
`order-item-id` blank or 0, or quantity 0, are removed before the importer and counted as `skipped` (Amazon sends them for
lines that never shipped; a line that later ships returns with a real id). The `purchase-date` timestamp carries an offset and is stored as the IST day.

### Several SKUs in one order

* The order report has one line per item. Each line becomes its own `orders` row with the same `order_id`
  and its own `sku`, so one order can have many rows.
* Two lines with the same SKU in one order (different `order-item-id`) are added into one row: `qty` and every
  amount column are summed (`mergeAmazonOrderLines`, tested). A repeated `order-item-id` is a duplicate and
  is kept once. The sum is made within one report file; if the two same-SKU lines arrive in different windows, the later
  upsert replaces the quantity and amounts instead of adding (not seen live; the order trail shows the stored quantity).
* `payment_method` is a property of the order, so it is applied to all of its lines.

## 2. Returns

Both return kinds land in `returns` (`marketplace = 'amazon'`) and join to `orders` on `(order_id, sku)`. The key is
`order_item_id`. For FBA it is `<license plate>-<order id>` (no SKU): separate license plates give separate rows, so a
partial return or several returns on one order are separate rows, but one license plate that carries two SKUs of the
same order collapses into one row. For Flex it is `<RMA ID>-<mSKU>`, or `FLEX-TRACK-<tracking id>-<sku>` when the file has
no RMA ID. A partial return flags the whole order line as returned (`orders_status`), while `returns.quantity` and the
order trail show how many units came back.

### 2a. FBA returns (`GET_FBA_FULFILLMENT_CUSTOMER_RETURNS_DATA`, automatic)

| Amazon header | `returns` column |
|---|---|
| order-id | `order_id` |
| license-plate-number | `license_plate_number`, `return_id`, part of `order_item_id` |
| sku / asin / fnsku | `sku`, `fsn` and `asin`, `fnsku` |
| product-name | `product_title` |
| quantity | `quantity` |
| fulfillment-center-id | `warehouse_id` |
| detailed-disposition | `disposition`, `final_condition`, `return_result` |
| reason | `return_reason` (`UNDELIVERABLE*` / `UNDELIVERED*`, any letter case → `return_type = 'RTO'`, else `CUSTOMER_RETURN`) |
| customer-comments | `customer_comment`, `return_sub_reason` |
| return-date | `return_date` (IST day), `return_date_time` (instant), `return_requested_date` (so the Returns list and Return Tracker show the date), `return_approval_date` |
| (fixed) | `fulfilment_type = 'FBA'` |

After each run the matching `orders` row (`order_id`, `sku`) gets `return_type` and `orders_status`
(`Returned` / `RTO`); this step also runs again at the end of every sync, so an order fetched after its
return is still flagged. FBA returns are not written to `returns_received` (only the Flex importer marks received), so the
Return Tracker's "not received" filter lists them until someone marks them. Rows the importer skips are counted in the run
summary. Migration `2026.12.amazon-returns-requested-date-1` filled `return_requested_date` on FBA rows stored before it
existed.

### 2b. Flex returns (warehouse QWHF, orders fulfilled by Amazon from the seller-flex warehouse)

**Flex returns stay a manual upload.** Flex orders are AFN orders shipped from warehouse `QWHF`. Amazon does not put them
in the FBA returns report (checked on April 2026: 2,207 rows, 0 from QWHF) and the External Fulfillment Returns API answers
403 for the current app registration (re-checked 2026-12-17). They come from the Seller Central RMA CSV on the Uploads page
and are stored with `fulfilment_type = 'Flex'`; the sync never touches them, and the API-linked data (order, warehouse,
settlement, reimbursement) of the same order shows beside them in the order trail:

| RMA CSV header | `returns` column |
|---|---|
| Customer Order ID | `order_id` |
| mSKU | `sku` (the file's `SKU` column is the FNSKU) |
| RMA ID | `return_id` |
| Shipment ID, Forward / Reverse Leg Tracking ID | `shipment_id`, tracking columns |
| Return Status, Pick-up date, Last Updated On | status and date columns |

The historical reset never deletes Flex returns, because they cannot be fetched again. To automate them,
grant the app the External Fulfillment Returns role in Developer Central and re-authorise the seller.

## 3. Payments

### 3a. Settlements (`amazon_settlements` + `amazon_settlement_lines`)

* Source one: `GET_V2_SETTLEMENT_REPORT_DATA_FLAT_FILE_V2` (listable for the last 90 days). Stored as is.
* Source two (older periods and gaps): Finances API **v0** event groups and events, mapped to the same V2
  columns (`financesToV2.js`) and refused if the lines do not add up to the group total. These rows are
  marked by the file name `spapi-finances-<group id>.tsv`; when a real V2 report for the same period arrives, the built
  settlement is deleted and the original is stored (the settlement ids differ).

Header (`amazon_settlements`, key `settlement_id`): `settlement_start_date`, `settlement_end_date`,
`deposit_date`, `total_amount`, `currency`, `filename`.

Lines (`amazon_settlement_lines`), one row per fee or amount:

| V2 column | `amazon_settlement_lines` column |
|---|---|
| settlement-id | `settlement_id` |
| transaction-type | `transaction_type` (seven values seen live: Order, Refund, Fulfillment Fee Refund, Other, other-transaction, SAFE-T Reimbursement, FBAFees) |
| amount-type / amount-description / amount | `amount_type`, `amount_description`, `amount` (signed) |
| order-id / merchant-order-id | `order_id`, `merchant_order_id` |
| adjustment-id / shipment-id | `adjustment_id`, `shipment_id` |
| order-item-code | `order_item_code` (equals `orders.order_item_id`) |
| merchant-order-item-id | `merchant_order_item_id` (empty in the live report) |
| sku / quantity-purchased | `sku`, `quantity` |
| fulfillment-id | `fulfillment_id` (AFN / MFN) |
| promotion-id | `promotion_id` |
| posted-date / posted-date-time | `posted_date`, `posted_at` |
| marketplace-name | `marketplace_name` |

Join to orders at query time on `(order_id, sku)` (index `IX_amzn_lines_order_sku`); a line without a SKU (a Fulfillment Fee
Refund) joins on `order_id` alone, and `resolveOrphanSkus` assigns its SKU when the original charge row is found; `order_item_code`
is stored but is not the join key. A line with no order id is a non-order deduction (storage, ads, removal, and SAFE-T or other-transaction
lines that carry no order id); those that do carry one appear in the order trail. Several SKUs in one order give several `order_item_code`s, so
each item's principal, tax and fees stay on its own line; several refunds on one order are several
`Refund` lines. After every write `refreshOrderSettlementTotals(pool)` rebuilds the per-order totals.

### 3b. Reimbursements (`GET_FBA_REIMBURSEMENTS_DATA` → `amazon_reimbursements`)

Written only by the sync (there is no manual upload and no Uploads coverage tile; the stream's progress is on the first-fetch
card). Key `(reimbursement_id, amazon_order_id, sku, original_reimbursement_id)`, so one order can have any number of
reimbursements per SKU. A blank order id is stored as `''` (not NULL); a row without a reimbursement id is skipped;
rows with the same key in one file collapse (last wins). `case-id` and the original-reimbursement columns are empty in the
live report, so reversals cannot be linked to their original. The money also appears as settlement lines of type
`SAFE-T Reimbursement` / `other-transaction`, so the two are shown side by side in the order trail (when they carry an order id) and never added together.
A report whose header lacks one of the eight columns the parser needs (`reimbursement-id`, `amazon-order-id`, `sku`, `reason`,
`currency-unit`, `amount-total`, `quantity-reimbursed-total`, `approval-date`) fails the window; the optional columns
(`case-id`, `condition`, the per-unit and cash / inventory quantities, the original-reimbursement pair) are stored as empty when absent.

| Amazon header | column |
|---|---|
| reimbursement-id | `reimbursement_id` |
| amazon-order-id | `amazon_order_id` |
| sku / fnsku / asin / product-name | same names |
| case-id / reason / condition | same names |
| currency-unit | `currency` |
| amount-per-unit / amount-total | same names |
| quantity-reimbursed-cash / -inventory / -total | `quantity_cash`, `quantity_inventory`, `quantity_total` |
| original-reimbursement-id / -type | same names |
| approval-date | `approval_date` |

### 3c. COD vs prepaid (`orders.payment_method`)

The payments stream asks Orders API v2026-01-01 for each order's `paymentExecutions[].paymentMethod`
(`paymentMethodOf`: any `CashOnDelivery` execution makes the whole order `COD`; any other execution, `Standard` or a value Amazon adds later, is `PREPAID`; only an order with no execution at all stays NULL)
and writes it to every line of the order. The Orders API
allows one request per ~3 minutes after the burst, so the first catch-up of a large history takes hours; it
runs as automatic background passes and never blocks the weekly sync.

## 4. Rate limits

`createSpApiClient` waits `AMAZON_SPAPI_PAUSE_MS` (default 1000 ms) after every request, never goes faster
than each operation's documented rate, learns the real limit from `x-amzn-ratelimit-limit`, and on HTTP 429
waits for `Retry-After` and retries with back-off.

## 5. Warehouse / fulfilment centre (`shipments` stream)

The order report has no fulfilment-centre column. `GET_AMAZON_FULFILLED_SHIPMENTS_DATA_GENERAL` does
(`fulfillment-center-id`; April 2026 sample: QWHF 1015 of 2974 shipment rows; 2026-12 sample: 193 of 632 lines, 0 order lines
spanning two centres). Per `(order_id, sku)` it sets `orders.warehouse_id`, `fulfilment_type` and `shipping_zone` (centre city
from `amazon_fc_master`, delivery place from the order), exactly as the Sale Orders upload does. `fulfilment_type` follows
`amazon_fc_master.fc_type`: QWHF is seeded as `FBA`, so set it to `Flex` in Administration → Amazon FCs if QWHF lines should read
as Flex like their returns (the status card shows a note while it is not). Buyer name, e-mail,
phone and address in that report are never read. After a reset, manual-upload-only columns come back with
`--restore-enrichment` (see the sync doc).
