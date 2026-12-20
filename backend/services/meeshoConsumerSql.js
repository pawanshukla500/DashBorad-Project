// SQL and validation shared by the existing reports that read the native Meesho tables
// (docs/MEESHO_RECONCILIATION.md sections 1 and 4). One home, so every consumer uses the same account-safe join, the
// same "paid" rule and the same legacy rule, and none of them can drift.
//
// Rules these fragments keep:
//  - Meesho identity is (marketplace, seller_account, order_item_id); the suborder text alone is never a join key.
//  - A Meesho order is paid when it has >= 1 native posting, or (default account only) a legacy settlement row that no
//    native posting has superseded yet. "Any order_settlement_totals row" is not the rule: that read model is keyed by
//    order_item_id alone, so another account's posting would mark this account's order paid.
//  - Money keeps the sign it has in the export (credit negative, charge positive): never ABS() on a posting.
/** Transaction-scoped advisory lock of every Meesho merge/clear/rebuild; taken before the order-settlement-totals lock (…117). */
export const MEESHO_MERGE_LOCK_KEY = 7_140_231_121;

// Same shape the Meesho report API and import jobs accept: registry ids may be mixed case and contain '.' .
export const MEESHO_ACCOUNT_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

class MeeshoInputError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

/** The seller account of a request ('default' when absent). Throws a 400 error for a malformed id. */
export function meeshoAccountFrom(value) {
  const account = String(value ?? '').trim() || 'default';
  if (!MEESHO_ACCOUNT_PATTERN.test(account)) {
    throw new MeeshoInputError('seller_account must be 1 to 64 characters: letters, digits, ".", "_" or "-".');
  }
  return account;
}

/**
 * True when the suborder has a native posting, or (default account) a legacy settlement row.
 * `account` and `suborder` are SQL expressions (columns of the caller's alias).
 */
export const meeshoPaidSql = (account, suborder) => `(
    EXISTS (SELECT 1 FROM meesho_payment_postings mpp WHERE mpp.seller_account = ${account} AND mpp.suborder_no = ${suborder})
    OR (${account} = 'default' AND EXISTS (SELECT 1 FROM meesho_settlement_items mli WHERE mli.order_item_id = ${suborder}))
  )`;

/**
 * "This orders row is unsettled" for a WHERE clause. Every marketplace except Meesho keeps its original
 * NOT EXISTS (the extra predicate only mentions the outer row, so the planner still anti-joins); Meesho is unsettled
 * when it is not paid by the rule above.
 */
export const unsettledOrderSql = (o = 'o') => `NOT EXISTS (
          SELECT 1 FROM order_settlement_totals s WHERE s.order_item_id = ${o}.order_item_id AND ${o}.marketplace IS DISTINCT FROM 'meesho'
        )
        AND NOT (${o}.marketplace = 'meesho' AND ${meeshoPaidSql(`${o}.seller_account`, `${o}.order_item_id`)})`;

/**
 * Extra join condition so a Meesho order only matches rows of its own account (returns, return view, settlement view).
 * Other marketplaces are untouched. `x` is the joined alias, `o` the orders alias.
 */
export const meeshoAccountJoinSql = (x, o = 'o') => `AND (${o}.marketplace IS DISTINCT FROM 'meesho' OR (${x}.marketplace = 'meesho' AND ${x}.seller_account = ${o}.seller_account))`;

/** Join key that keeps a Meesho return of another account apart, for derived tables that de-duplicate by order_item_id. */
export const orderReturnKeySql = (alias) => `CASE WHEN ${alias}.marketplace = 'meesho' THEN 'meesho:' || ${alias}.seller_account || ':' || ${alias}.order_item_id ELSE ${alias}.order_item_id END`;

/** A legacy meesho_settlement_items row (alias `l`) that no native posting of the default account has superseded. */
export const meeshoLegacyUnsupersededSql = (l = 'l') => `NOT EXISTS (
          SELECT 1 FROM meesho_payment_postings np
          WHERE np.seller_account = 'default' AND np.transaction_id = COALESCE(${l}.settlement_id, '') AND np.suborder_no = ${l}.order_item_id
        )`;

/**
 * Account-level lines that are not inside any order settlement: ads (H), referral net and platform compensation / recovery.
 * Signed as exported (ads and recoveries negative). Wrap and filter on `seller_account`:
 *   SELECT ... FROM (${meeshoNonOrderLinesSql()}) n WHERE n.seller_account = $1
 */
export const meeshoNonOrderLinesSql = () => `
    SELECT a.seller_account, a.deduction_date AS line_date, 'ads'::text AS kind, a.total_ads_cost AS amount,
           a.campaign_id AS reference, 'Ads cost (' || a.deduction_duration || ')' AS description
    FROM meesho_ads_cost a
    UNION ALL
    SELECT r.seller_account, r.payment_date, 'referral', r.net_referral_amount, r.reward_id,
           COALESCE(NULLIF(r.reason, ''), NULLIF(r.store_name, ''), 'Referral payment')
    FROM meesho_referral_payments r
    UNION ALL
    SELECT c.seller_account, c.entry_date,
           CASE WHEN c.amount_incl_gst < 0 THEN 'platform_recovery' ELSE 'platform_compensation' END, c.amount_incl_gst,
           c.program_name, COALESCE(NULLIF(c.reason, ''), c.program_name)
    FROM meesho_compensation_recovery c`;
