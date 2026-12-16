# Amazon SP-API: what is fetched and where it is stored

Companion to [`AMAZON_SPAPI_SYNC.md`](AMAZON_SPAPI_SYNC.md) (how the sync runs). This file is the data
contract: for every stream, the Amazon report header, the table and column it lands in, the key, and how
orders with several SKUs are handled. Every stream goes through the same importer the Uploads page uses, so
each table still has one writer.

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
| fulfillment-channel | `fulfilment_type` | Amazon = AFN |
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
| (Orders API) `payment.paymentExecutions[].paymentMethod` | `payment_method` | `COD` or `PREPAID`, same value on every line of the order |
| (derived) | `brand_name`, `brand`, `shipping_zone`, `category`, `marketplace` | brand constant, zone from `amazon_fc_master`, category from the SKU master |

Not in the report, so filled from our own data and never guessed: `fnsku` (a SKU that maps to exactly one
FNSKU), `warehouse_id` / `shipping_zone` (see §5), `weight_slab`, `vb_export_sku`, `hsn_code`, COGS.
`is-prime` is read but not stored.

### Several SKUs in one order

* The order report has one line per item. Each line becomes its own `orders` row with the same `order_id`
  and its own `sku`, so one order can have many rows.
* Two lines with the same SKU in one order (different `order-item-id`) are added into one row: `qty` and every
  amount column are summed (`mergeAmazonOrderLines`, tested). A repeated `order-item-id` is a duplicate and
  is kept once.
* `payment_method` is a property of the order, so it is applied to all of its lines.

## 2. Returns

Both return kinds land in `returns` (`marketplace = 'amazon'`). The key is `order_item_id`, which for FBA is
`<license plate>-<order id>`, so one order with several returned units or SKUs gets one row per returned
unit, and a partial return only creates rows for what came back.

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
| reason | `return_reason` (`UNDELIVERABLE*` / `UNDELIVERED*` → `return_type = 'RTO'`, else `CUSTOMER_RETURN`) |
| customer-comments | `customer_comment`, `return_sub_reason` |
| return-date | `return_date`, `return_date_time`, `return_approval_date` |
| (fixed) | `fulfilment_type = 'FBA'` |

After each run the matching `orders` row (`order_id`, `sku`) gets `return_type` and `orders_status`
(`Returned` / `RTO`); this step also runs again at the end of every sync, so an order fetched after its
return is still flagged.

### 2b. Flex returns (warehouse QWHF, orders fulfilled by Amazon from the seller-flex warehouse)

Flex orders are AFN orders shipped from warehouse `QWHF`. Amazon does not put them in the FBA returns report
(checked on April 2026: 2,207 rows, 0 from QWHF) and the External Fulfillment Returns API answers 403 for the
current app registration. They come from the Seller Central RMA CSV on the Uploads page and are stored with
`fulfilment_type = 'Flex'`:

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
* Source two (older periods and gaps): Finances API v2024 groups and transactions, mapped to the same V2
  columns (`financesToV2.js`) and refused if the lines do not add up to the group total. These rows are
  marked by the file name `spapi-finances-<group id>.tsv`; a real V2 report replaces them in place.

Header (`amazon_settlements`, key `settlement_id`): `settlement_start_date`, `settlement_end_date`,
`deposit_date`, `total_amount`, `currency`, `filename`.

Lines (`amazon_settlement_lines`), one row per fee or amount:

| V2 column | `amazon_settlement_lines` column |
|---|---|
| settlement-id | `settlement_id` |
| transaction-type | `transaction_type` (Order, Refund, Fulfillment Fee Refund, other-transaction) |
| amount-type / amount-description / amount | `amount_type`, `amount_description`, `amount` (signed) |
| order-id / merchant-order-id | `order_id`, `merchant_order_id` |
| adjustment-id / shipment-id | `adjustment_id`, `shipment_id` |
| order-item-code | `order_item_code` (equals `orders.order_item_id`) |
| merchant-order-item-id | `merchant_order_item_id` |
| sku / quantity-purchased | `sku`, `quantity` |
| fulfillment-id | `fulfillment_id` (AFN / MFN) |
| promotion-id | `promotion_id` |
| posted-date / posted-date-time | `posted_date`, `posted_at` |
| marketplace-name | `marketplace_name` |

Join to orders at query time on `order_item_code` (else `order_id` + `sku`). A line with no order is a
non-order deduction (storage, ads, removal). Several SKUs in one order give several `order_item_code`s, so
each item's principal, tax and fees stay on its own line; several refunds on one order are several
`Refund` lines. After every write `refreshOrderSettlementTotals(pool)` rebuilds the per-order totals.

### 3b. Reimbursements (`GET_FBA_REIMBURSEMENTS_DATA` → `amazon_reimbursements`)

Key `(reimbursement_id, amazon_order_id, sku, original_reimbursement_id)`, so one order can have any number of
reimbursements, per SKU, including reversals.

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
(`CashOnDelivery` → `COD`, anything else → `PREPAID`) and writes it to every line of the order. The Orders API
allows one request per ~3 minutes after the burst, so the first catch-up of a large history takes hours; it
runs as automatic background passes and never blocks the weekly sync.

## 4. Rate limits

`createSpApiClient` waits `AMAZON_SPAPI_PAUSE_MS` (default 1000 ms) after every request, never goes faster
than each operation's documented rate, learns the real limit from `x-amzn-ratelimit-limit`, and on HTTP 429
waits for `Retry-After` and retries with back-off.

## 5. Warehouse / fulfilment centre (`shipments` stream)

The order report has no fulfilment-centre column. `GET_AMAZON_FULFILLED_SHIPMENTS_DATA_GENERAL` does
(`fulfillment-center-id`; April 2026 sample: QWHF 1015 of 2974 shipment rows, 0 order lines spanning two centres).
Per `(order_id, sku)` it sets `orders.warehouse_id`, `fulfilment_type` and `shipping_zone` (centre city from
`amazon_fc_master`, delivery place from the order), exactly as the Sale Orders upload does. Buyer name, e-mail,
phone and address in that report are never read. After a reset, manual-upload-only columns come back with
`--restore-enrichment` (see the sync doc).
