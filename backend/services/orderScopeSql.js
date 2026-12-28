/**
 * Which seller a row of orders, returns, order_returns or unified_settlements (alias `a`) belongs to. An item id is only
 * unique inside its marketplace and, on Meesho and Myntra, inside one seller account. Shopsy sells through Flipkart, which
 * returns and settles its orders as its own. Flipkart and Amazon settlements carry no account, so theirs is not compared.
 * Myntra has two accounts and rows older than the account column are VB's.
 */
export const orderScopeSql = a => `CASE
    WHEN ${a}.marketplace = 'meesho' THEN 'meesho:' || ${a}.seller_account
    WHEN ${a}.marketplace = 'myntra' THEN CASE WHEN ${a}.seller_account IN ('myntra_ej', '45833') THEN 'myntra_ej' ELSE 'myntra_vb' END
    WHEN ${a}.marketplace = 'shopsy' THEN 'flipkart'
    ELSE COALESCE(${a}.marketplace, 'flipkart') END`;

/**
 * Join condition: rows `x` and `o` belong to the same order item. The CASE keeps the scope a plain filter on the item-id
 * join; as an equality PostgreSQL would guess it matches 1 row in 200 and plan nested loops over the whole ledger.
 */
export const sameOrderSql = (x, o = 'o') =>
  `${x}.order_item_id = ${o}.order_item_id AND CASE WHEN ${orderScopeSql(x)} = ${orderScopeSql(o)} THEN TRUE END`;

/** Join condition: the settlement totals row `s` (or a CTE over that table) is the one of order `o`. */
export const orderTotalsSql = (s = 's', o = 'o') =>
  `${s}.order_item_id = ${o}.order_item_id AND CASE WHEN ${s}.order_scope = ${orderScopeSql(o)} THEN TRUE END`;
