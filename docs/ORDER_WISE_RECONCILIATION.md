# Order-wise reconciliation in the order drawer

`GET /api/order/:orderItemId` returns `statement`, one expected-vs-actual
statement per order line, built by `backend/services/orderStatement.js` from
the engines that already price each marketplace. It prices nothing itself.

| Marketplace | Engine | Actuals |
|---|---|---|
| Flipkart, Shopsy | `flipkartReco.js` through `feeAudit.reconcileRow()` | signed sum of all `fk_settlement_orders` rows |
| Amazon | `amazonReconciliation.js` through `compareAmazonRows()` | signed `amazon_order_settlement_rollups` |
| Myntra, Meesho, others | `feeAudit.auditOrder()` for the fees it compares | signed `unified_settlements` rows |

Fee-by-fee mapping: [`MARKETPLACE_DEDUCTION_MAPPING.md`](MARKETPLACE_DEDUCTION_MAPPING.md).

## Response

```
statement: {
  status, statusLabel, orderStatus, reason,
  unverified: [labels],
  lines: [{ key, label, expected, actual, difference, unverified }],
  summary: { grossSales, salesReturns, netSales, adjustments,
             deductions, credits, net,          // each { expected, actual }
             variance, outstanding, excess }
}
```

## Calculation

- Every amount is signed as it moves the settlement. Columns add up to net
  settlement, and `difference = actual - expected`.
- `variance = actual net - expected net`. Negative is short, positive excess.
- `outstanding` is the short amount, or the whole expected net while nothing is
  settled. A pending order has variance 0: nothing is short yet.
- A line without a verified rule keeps expected = actual and `unverified: true`.
  A marketplace fee no column explains, and a bank amount the columns do not add
  up to, are expected 0 as in Payment Check and their difference is shown.
- Myntra keeps the refunded principal outside the settled amount, so it is
  taken off the bank figure once. The other marketplaces have netted it.
- Line tolerance ±₹2, the same as Payment Check.

## Statuses

`matched`, `short_paid`, `excess_paid`, `line_mismatch`, `partial`, `pending`,
`no_rate_card` (Flipkart and Shopsy, identical to Payment Check);
`matched`, `overcharged`, `undercharged`, `unverified`, `pending` (others).
`matched` needs a rule that compared the order; otherwise it is `unverified`.

## Screen

The drawer shows the order identity (item id, seller account, master SKU,
product, brand, master category, order type, return status, rate-card start
date), the statement summary, the particulars table and the NEFT cycle table.
Deductions are red, credits green, zero neutral, pending and not verified
amber, always with an explicit `+` or `−`. The Payment Check reconciliation
tables use the same rule.

A response for an order that is no longer open is dropped, so switching orders
quickly cannot show one order's money under another's id.

## Limits

- No product image is stored for any marketplace.
- Ajio has no branch in `unified_settlements`, so the drawer cannot show its
  payments (see the mapping document).
- The NEFT cycle table for Amazon reads the view, which groups by posting day:
  one day's row nets a charge against a reversal of the same fee.
- Fee sums in Profit & Loss still count paid rows only for Amazon and Myntra
  (`order_settlement_totals`), so a fee reversed on a later refund cycle stays
  in that total. The drawer, settlement summary and export net it.

## Screenshots (synthetic data)

A fully returned Flipkart order charged more than the rate card:

![Flipkart order drawer, short paid](images/order-drawer-flipkart-short.png)

An Amazon order with no configured rate rules, so every fee is not verified:

![Amazon order drawer, not verified](images/order-drawer-amazon.png)
