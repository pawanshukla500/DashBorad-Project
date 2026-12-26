# Marketplace deduction and credit mapping

How each charge and credit travels from the marketplace report to the order
drawer. Sign rule everywhere the person sees it: **money to the seller is
positive (green), a deduction is negative (red), zero is neutral, pending or
not verified is amber.**

## Sign convention in storage

| Source | Stored sign of a charge | Normalised by |
|---|---|---|
| Flipkart / Shopsy `fk_settlement_orders` | negative (a reversal positive) | used as is |
| Amazon `amazon_settlement_lines` and rollups | negative (ledger sign) | `unified_settlements` shows charges positive (`-SUM`), the drawer negates again |
| Myntra `mp_invoices` | positive; Reverse rows give commission, TCS, TDS back | `unified_settlements` signs them by row type |
| Meesho `meesho_payment_postings` | negative | `unified_settlements` shows charges positive |

A reversal is therefore always a credit. Before this change the Amazon and
Myntra branches of the view wrapped each fee in `ABS()`, so a refund cycle that
only reversed a fee added it a second time in the settlement summary and export.

## Flipkart and Shopsy

Source: Seller Hub settlement report, **Orders** sheet. Table
`fk_settlement_orders`. Engine `services/flipkartReco.js`; rate card from the
`flipkart` or `shopsy` rows (Shopsy commission is 0 %).

| Line | Report column → DB column | Expected | Return / cancel treatment |
|---|---|---|---|
| Sale | Sale Amount → `sale_amount`, plus `sale_adj` | settled sale (invoice until settled) | reduced by the returned share |
| Sales return | Refund → `refund`, plus `return_adj` | returned share of the sale | — |
| Commission | Commission → `commission` | rate card | reversed on every return |
| Fixed, collection, pick & pack, franchise | `fixed_fee`, `collection_fee`, `pick_pack_fee`, `franchise_fee` | rate card (pick & pack 0 when not warehoused) | kept on a customer return, reversed on RTO and cancellation |
| Reverse shipping | `reverse_shipping` | rate card | customer returns only |
| Forward shipping, no-cost EMI, installation, tech visit, uninstallation, Shopsy marketing, cancellation | same-named columns | 0 (a charge shows as a difference) | — |
| Customer add-on recovery | `customer_addon_recovery` | accepted as charged | — |
| Other marketplace fees | `marketplace_fee` minus the columns above | 0, flagged **not verified** | — |
| GST on fees | `gst_on_mp_fees` | 18 % of the fee lines; reverse shipping 5 % (18 % before the 5 % date) | follows the fees |
| TCS and TDS | `tcs`, `tds` | 0.5 % and 0.1 % of the taxable value kept | on the kept share |
| Claims and adjustments | `protection_fund` + `offer_adjustments` + `customer_addons` (credits) | accepted as received | — |
| SPF claims (separate sheet) | `fk_spf_claims.settlement_value` | not order-priced; shown in statements | — |
| Net settlement | Bank Settlement Value → `bank_settlement` | sum of the expected lines | variance = actual − expected, ±₹2 per line |

A fee line with no rate-card rule is accepted as charged and marked **not
verified**; it is never shown as expected 0.

## Amazon

Source: Settlement report V2 (flat file or SP-API). Table
`amazon_settlement_lines` → `amazon_order_settlement_rollups`. Engine
`services/amazonReconciliation.js` (`amazon_rate_card_rules`,
`amazon_fee_waivers`).

| Line | `amount-description` | Expected |
|---|---|---|
| Sale / refund | `Principal`, `Product Tax` | as settled |
| Shipping collected | `Shipping`, `Shipping tax`, shipping discounts | as settled, not verified |
| Referral (commission) | `Commission%` | configured rule, after waivers |
| Fixed closing fee | `Fixed closing fee%` | configured rule, after waivers |
| Pick & pack / weight handling | `FBA Pick & Pack Fee%`, `FBA Weight Handling Fee%` | configured rule; weight dispute is what exceeds card plus waiver |
| Technology fee | `Technology%Fee%` | configured rule |
| Refund commission | `Refund commission%` | rule, on refunded units only |
| Return processing, shipping chargeback | `Return Processing Fee%`, `Shipping Chargeback%` | configured rule |
| TCS / TDS | `amount-type` `ItemTCS` / `ItemTDS` | as settled, not verified |
| Reimbursements (SAFE-T, FBA inventory) | `FBA Inventory Reimbursement`, `SAFE-T Reimbursement` | in "Other charges and credits", not verified |
| Anything else | — | "Other charges and credits", not verified; an unclassified order deduction also raises a fee signal |

A line with no rule, a return-lifecycle line or a charge split across a
multi-item shipment is accepted as charged and marked not verified.

## Myntra

Source: payment (NEFT) report, Forward and Reverse rows. Table `mp_invoices`,
split by `seller_account` (`myntra_vb`, `myntra_ej`). Importer
`routes/mpSettlement.js` stores fees ex-GST and the GST separately.

| Line | Report column → DB column | Expected | Reverse row |
|---|---|---|---|
| Sale / refund | customer paid amount → `invoice_amount` | as settled | refunded principal |
| Commission | `Commission` (÷1.18) → `commission_amount` | rate audit | given back (credit) |
| Fixed, shipping, pick & pack, gateway | `fixed_fee`, `shipping_fee`, `pick_and_pack_fee`, `payment_gateway_fee` | rate audit for fixed and pick & pack; level-based logistics card where configured; others not verified | charged again (reverse shipping) |
| GST on fees | commission GST + (`logistics_commission` − fee columns) → `gst_on_mp_fees` | not verified | commission GST given back |
| TCS / TDS | `igst_tcs`+`cgst_tcs`+`sgst_tcs`, `tds` | not verified | given back |
| Net | `amount_received` minus refunded principal | — | the principal is deducted once, from the bank amount |

## Meesho

Source: payment workbook (`POST /api/upload/meesho/payment`). Table
`meesho_payment_postings`. Commission is rate-audited; every other line is
accepted as charged.

| Line | DB columns |
|---|---|
| Commission | `commission_fee`, `gold_platform_fee`, `mall_platform_fee` |
| Fixed fee | `revenue_fixed_fee`, `deduction_fixed_fee` |
| Pick & pack (warehousing) | `revenue_warehousing_fee`, `deduction_warehousing_fee` |
| Forward / reverse shipping | `shipping_charge`, `return_shipping_charge` |
| TCS / TDS | `tcs`, `tds` |
| GST on support service | `gst_on_net_support_service_charge` |
| Other | `return_premium`, `return_premium_reversal`, `gst_compensation_prp_shipping`, support service charges, `waiver` |
| Refund | `sale_return_amount` (already netted in `final_settlement_amount`; never deducted again) |

## Ajio and other invoice marketplaces

Source: invoice upload, table `mp_invoices`. Columns `invoice_amount`,
`commission_amount`, `tds_amount`, `other_deductions`, `net_payable`,
`amount_received`. The report is not itemised beyond these, so reconciliation
is at invoice grain (Payment Check commission check and the SOR ledger).
`unified_settlements` has no branch for these invoices, so **the order drawer
cannot show their payments**: an Ajio order, if one is stored, reads as not yet
settled there. Reconcile Ajio from Payment Check or the SOR workspace.

## Unknown charges

- Flipkart: a new settlement column or sheet raises a fee signal at upload.
- Amazon: an order deduction no fee code covers raises a fee signal at upload.
- Myntra, Meesho, Ajio: no column-level signal. The amount that no stored
  column explains shows in the drawer as "Not itemised in the report", not
  verified.
