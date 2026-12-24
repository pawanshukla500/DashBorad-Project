# Amazon.in rate card

Rate Cards → Amazon holds the rules that Payment Check compares Amazon fees against
(`amazon_rate_card_rules`, engine `backend/services/amazonReconciliation.js`). An admin
can fill it from Amazon's public fee page and add the seller's own terms on top.

## Published card

Source: <https://sell.amazon.in/fees-and-pricing>, captured 2026-12-24
(`backend/services/amazonPublishedRateCard.js`). Amounts are before 18% GST.

| Fee | What is loaded | From |
|---|---|---|
| Referral | Fashion categories: 0% up to ₹1,000 per item (the waiver), a category rate above | 2026-03-16 |
| Closing, FBA | By price band and fee-category group | 2026-03-16, revised 2026-09-07 |
| Closing, Seller Flex | ₹7 / ₹13 / ₹38 / ₹69 (6 / 12 / 35 / 66 before the revision) | 2026-03-16, revised 2026-09-07 |
| Pick & pack, FBA | ₹17 per unit (items up to 1 kg) | 2026-03-16 |
| Weight handling | Standard size up to 5 kg, by STEP level; FBA by Regional / National, Flex flat | 2026-03-16 |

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
2. Choose the account's STEP level.
3. Confirm the Amazon fee category for each of your product categories. A suggestion is
   filled in only when the name is clear; a category left unpriced gets no referral or
   FBA closing rule.
4. **Load rate card.** Loading again replaces only the previously loaded rules
   (`source = 'amazon_published'`). Editing a loaded rule makes it yours (`manual`), and it
   survives the next load.

API (admin to write): `GET` / `POST /api/upload/amazon-settlement/published-rate-card`.

## Matching

- Price bands are per item (`sale amount ÷ quantity`); closing fee bands add shipping paid
  by the buyer.
- A weight slab written `0.5-1` means above 0.5 kg up to 1 kg. The weight comes from the
  master SKU, then the listing mapping, then the order. A line with no known weight gets no
  expected pick & pack or weight handling fee.
- A hand-entered rule beats a loaded one with the same seller account, programme, category and brand,
  even when the loaded one is split by weight or zone.
- Waivers are rules with rate 0. A fee Amazon charged where the rate is 0 shows as
  overcharged. Add any other waiver on your account as a rule with rate 0 and its dates.
- Order lines with a refund are still held for return review, as before.

## Updating

When Amazon revises its fees, update the constants and `AMAZON_CARD_SOURCE` in the module,
keeping the earlier period (as closing fees do), then reload on each seller account.
