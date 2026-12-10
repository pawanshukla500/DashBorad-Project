// The rate-card channel an order is priced from. Shopsy orders carry a shopsy_ category
// (stored under marketplace flipkart, or under shopsy) and are rated from the Shopsy channel,
// whose rate rows use the same shopsy_ category. Every order-to-rate join uses these.
const IS_SHOPSY_ORDER = `(LOWER(TRIM(o.marketplace)) = 'shopsy' OR LOWER(TRIM(o.category)) ~ '^shopsy([[:space:]_-]+)')`;

export const ORDER_RATE_MARKETPLACE_SQL =
  `(CASE WHEN ${IS_SHOPSY_ORDER} THEN 'shopsy' ELSE COALESCE(o.marketplace, 'flipkart') END)`;

export const ORDER_RATE_CATEGORY_SQL =
  `(CASE WHEN ${IS_SHOPSY_ORDER} THEN 'shopsy_' || REGEXP_REPLACE(REGEXP_REPLACE(LOWER(TRIM(o.category)), '^shopsy[[:space:]_-]+', ''), '[[:space:]-]+', '_', 'g') ELSE LOWER(o.category) END)`;

// The seller's applicable fixed fee is the Gold tier (NON_FBF and FBF carry the same values after
// the switch) or the single All row. The portal also reports the other tiers; they are not charged.
export const APPLICABLE_FIXED_FEE_ORDER_SQL =
  `(CASE WHEN rc.fulfilment_type IN ('Gold', 'NON_FBF', 'FBF', 'All', 'ALL') THEN 0 ELSE 1 END)`;
