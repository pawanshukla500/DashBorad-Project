# Amazon.in rate card

Rate Cards → Amazon holds the rules that Payment Check compares Amazon fees against
(`amazon_rate_card_rules`, engine `backend/services/amazonReconciliation.js`). An admin
can fill it from Amazon's public fee page and add the seller's own terms on top.
It is the only Amazon rate card: the page shows no generic `rc_*` fee tabs, coverage
gaps or version history for Amazon, because nothing prices Amazon from those tables.

## Published card

Source: <https://sell.amazon.in/fees-and-pricing>, captured 2026-12-25
(`backend/services/amazonPublishedRateCard.js`). Amounts are before 18% GST.

| Fee | What is loaded | From |
|---|---|---|
| Referral | Fashion categories: 0% up to ₹1,000 per item (the waiver), a category rate above | 2026-03-16 |
| Closing, FBA | By price band and fee-category group | 2026-03-16, revised 2026-09-07 |
| Closing, Seller Flex | ₹7 / ₹13 / ₹38 / ₹69 (6 / 12 / 35 / 66 before the revision) | 2026-03-16, revised 2026-09-07 |
| Pick & pack, FBA | ₹17 per unit (items up to 1 kg) | 2026-03-16 |
| Weight handling | Standard size up to 5 kg, by STEP level. FBA: the IXD flat rate, or fulfilment centre Regional / National. Seller Flex: its own flat rate | 2026-03-16 |
| Refund fee | Per returned unit, by STEP level, item price and whether the category is apparel or shoes | loaded from 2026-03-16 |

The refund fee comes from Seller Central help
[G21531](https://sellercentral.amazon.in/help/hub/reference/external/G21531) (sign-in
needed). On a refund Amazon returns the referral fee and keeps the closing, weight
handling, pick & pack and technology fees. Neither page prints an effective date for the
IXD or refund tables.

The fee page prints no effective date for referral or pick & pack; 2026-03-16 is the date
of the same revision (printed on the weight handling tables).

**Not loaded** (they read "not configured", never a guessed figure): categories outside
fashion, the Flex technology fee (not published), Easy Ship and Self Ship, FBA weight
handling for Local shipments, heavy and bulky items, storage, removal, and return
processing.

## Loading it

1. Link Amazon MSKUs to master SKUs (the panel counts the unlinked ones and links to
   Profit & Loss → COGS & weight slabs → Unmerged). The master SKU supplies the category
   and the weight slab.
2. Choose the account's STEP level and its FBA weight handling network (IXD or
   fulfilment centre).
3. Confirm the Amazon fee category for each of your product categories. A suggestion is
   filled in only when the name is clear; a category left unpriced gets no referral or
   FBA closing rule.
4. **Load rate card.** Loading again replaces only the previously loaded rules
   (`source = 'amazon_published'`). Editing a loaded rule makes it yours (`manual`), and it
   survives the next load.

API (admin to write): `GET` / `POST /api/upload/amazon-settlement/published-rate-card`.

## Event waivers

Rate Cards → Amazon → **Event waivers**. An admin pastes the "IMPORTANT: Event Waiver"
e-mails from `IN-Seller-Promotions@amazon.com`; `services/amazonFeeWaivers.js` reads each
table row (category, fee, item price band, promotional rate, promotion period) into
`amazon_fee_waivers`. The app does not read the mailbox, and the negotiated terms are kept
in the database only, never in this repository.

- A row that cannot be read with certainty (unknown category, a period that ends before it
  starts) is listed as not added. Pasting the same e-mail again adds nothing.
- The promotional rate is what the seller pays: "50% of std WHF" is half the standard
  weight handling fee; a referral rate replaces the category rate.
- A waiver applies by **order date**. When several cover a line, the lowest rate wins; they
  never add up, and a waiver never raises an expected fee.
- No e-mail for a date means no waiver. Exchange orders get none.
- The brand column is stored but not matched: this account sells one brand.

API: `GET` / `POST` / `DELETE /api/upload/amazon-settlement/fee-waivers` (writes are admin).

## Matching

- Price bands are per item (`sale amount ÷ quantity`); closing and refund fee bands add
  shipping paid by the buyer.
- Weight handling is priced on the line's total weight (unit weight × quantity). Amazon
  splits one shipment's fee across the items of a multi-item order, so those lines read
  "Split shipment" instead of being judged.
- The refund fee is checked on refunded lines only, per returned unit
  (`refund amount ÷ unit price`), using the order's invoice price when the sale settled in
  another month.
- **Weight disputes.** Amazon bills the higher of packed and volumetric weight
  (L×B×H/5000). Payment Check → Amazon → **Download weight disputes** lists every line of the
  selected month charged above the card rate after the waiver for the order date, by SKU and by
  order, and says when the amount is a heavier slab's. The claim is that difference, so a date
  with no waiver e-mail is measured against the full rate. Shipments with several items are
  left out.
- An unlinked listing is priced as up to 500 g: every product of this seller is under 500 g.
- A weight slab written `0.5-1` means above 0.5 kg up to 1 kg. The weight comes from the
  master SKU, then the listing mapping, then the order.
- A hand-entered rule beats a loaded one with the same seller account, programme, category and brand,
  even when the loaded one is split by weight or zone.
- The standing referral waiver up to ₹1,000 is a rule with rate 0; a fee charged where the
  rate is 0 shows as overcharged. Dated waivers come from Event waivers.
- A customer return keeps the shipping fees (weight handling, pick & pack, technology fee),
  so on a refunded line with no fee credit they are checked like a sale, with the waiver for
  the order date. Refunded lines with a fee credit, and referral and closing fees on any
  refunded line, are still held for return review.
- Migration `2026.12.amazon-fee-waivers-2` adds the waiver table, gives the refund fee its
  own columns in the settlement rollups (it was counted with the referral fee) and types
  centre `QWHF` as Seller Flex, on its stored Amazon orders too.
- `2026.12.amazon-refund-fee-backfill-1` then recalculates the stored rollups of orders with
  a refund fee, after the API is ready. It must not run at startup: reading the whole
  settlement ledger takes longer than the deploy waits for a ready schema.

## Updating

When Amazon revises its fees, update the constants and `AMAZON_CARD_SOURCE` in the module,
keeping the earlier period (as closing fees do), then reload on each seller account.
