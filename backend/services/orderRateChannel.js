import { CAT_MAP } from './rateCard.js';

// The rate-card channel an order is priced from. Shopsy orders carry a shopsy_ category
// (stored under marketplace flipkart, or under shopsy) and are rated from the Shopsy channel,
// whose rate rows use the same shopsy_ category. Every order-to-rate join uses these.
const IS_SHOPSY_ORDER = `(LOWER(TRIM(o.marketplace)) = 'shopsy' OR LOWER(TRIM(o.category)) ~ '^shopsy([[:space:]_-]+)')`;
const SHOPSY_SUFFIX = `REGEXP_REPLACE(LOWER(TRIM(o.category)), '^shopsy[[:space:]_-]+', '')`;

const literal = value => `'${String(value).replace(/'/g, "''")}'`;
// The mapping of normalizeCategory() in rateCard.js, so a Shopsy order names the rate row it is priced from.
const canonicalCategory = input => `(CASE ${input} ${Object.entries(CAT_MAP)
  .map(([from, to]) => `WHEN ${literal(from)} THEN ${literal(to)}`).join(' ')} ELSE REGEXP_REPLACE(${input}, '[[:space:]-]+', '_', 'g') END)`;

export const ORDER_RATE_MARKETPLACE_SQL =
  `(CASE WHEN ${IS_SHOPSY_ORDER} THEN 'shopsy' ELSE COALESCE(o.marketplace, 'flipkart') END)`;

export const ORDER_RATE_CATEGORY_SQL =
  `(CASE WHEN ${IS_SHOPSY_ORDER} THEN 'shopsy_' || ${canonicalCategory(SHOPSY_SUFFIX)} ELSE LOWER(o.category) END)`;

// The seller's applicable fixed fee is the Gold tier (NON_FBF and FBF carry the same values after the
// switch), then the single All row. The other tiers the portal reports are stored but not charged.
export const APPLICABLE_FIXED_FEE_ORDER_SQL =
  `(CASE WHEN rc.fulfilment_type IN ('Gold', 'NON_FBF', 'FBF') THEN 0 WHEN rc.fulfilment_type IN ('All', 'ALL') THEN 1 ELSE 2 END)`;

// Collection-fee fulfilment matching (owner decision 2026-12-12): the slab for
// the order's exact fulfilment wins, then the generic ALL slab; other
// fulfilment slabs never apply. Mirrors matchCollectionFee in rateCard.js.
export const fulfilmentNormSql = expr =>
  `(CASE WHEN REPLACE(REPLACE(REPLACE(REPLACE(UPPER(TRIM(COALESCE(NULLIF(${expr}, ''), 'ALL'))), '-', '_'), ' ', '_'), 'NONFBF', 'NON_FBF'), 'SELFSHIP', 'SELF_SHIP') = 'FLIPKART' THEN 'FBF' ELSE REPLACE(REPLACE(REPLACE(REPLACE(UPPER(TRIM(COALESCE(NULLIF(${expr}, ''), 'ALL'))), '-', '_'), ' ', '_'), 'NONFBF', 'NON_FBF'), 'SELFSHIP', 'SELF_SHIP') END)`;
export const ORDER_FULFILMENT_SQL = fulfilmentNormSql('o.fulfilment_type');
export const collectionFulfilmentWhereSql = (rcAlias, orderExpr) =>
  `(${fulfilmentNormSql(`${rcAlias}.fulfilment_type`)} = ${orderExpr} OR ${fulfilmentNormSql(`${rcAlias}.fulfilment_type`)} = 'ALL')`;
export const collectionFulfilmentOrderSql = (rcAlias, orderExpr) =>
  `((${fulfilmentNormSql(`${rcAlias}.fulfilment_type`)} = ${orderExpr}) DESC)`;
export const BASE_FULFILMENT_SQL = fulfilmentNormSql('b.fulfilment_type');

// The orders of a marketplace filter. "shopsy" selects the Shopsy channel (Shopsy orders are stored under
// flipkart); any other value keeps the stored marketplace, so a Flipkart filter still includes Shopsy orders.
export const orderMarketplaceFilterSql = param =>
  `((${param} = 'shopsy' AND ${IS_SHOPSY_ORDER}) OR (${param} IS DISTINCT FROM 'shopsy' AND COALESCE(o.marketplace, 'flipkart') = ${param}))`;
