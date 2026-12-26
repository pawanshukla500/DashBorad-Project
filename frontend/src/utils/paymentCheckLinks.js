// Links into Payment Check (/payments). URL contract:
// /payments?mp=<id>&account=<seller_account>&framework=shopsy&sub=<panel sub-tab>&view=reconciliation|breakdown|monthly|issues&month=YYYY-MM&status=<issue filter>
// Only the order-grain fee audit (FeeAuditPanel) reads view and month, and it
// runs for Flipkart, Myntra (per account) and Meesho, never Amazon (own engine)
// or invoice / ledger marketplaces.

const MYNTRA_ACCOUNTS = new Set(['myntra_vb', 'myntra_ej']);
const FEE_AUDIT_MARKETPLACES = new Set(['flipkart', 'shopsy', 'myntra_vb', 'myntra_ej', 'meesho']);
export const FEE_AUDIT_VIEWS = ['reconciliation', 'breakdown', 'monthly', 'issues'];
// Order issues status filter (?status=); 'issues' (all issues) is the default and is never written.
export const FEE_AUDIT_STATUSES = ['issues', 'overcharged', 'undercharged', 'no_rule'];

const clean = value => String(value ?? '').trim().toLowerCase();

/** True for a FilterBar marketplace whose rows can link to the fee audit. */
export function hasFeeAudit(marketplace) {
  return FEE_AUDIT_MARKETPLACES.has(clean(marketplace));
}

/** Payment Check for a FilterBar marketplace id (Myntra accounts are ids). */
export function paymentCheckHref(marketplace, { view, month, sub, account } = {}) {
  const id = clean(marketplace);
  if (!id || id === 'all') return '/payments';
  const params = new URLSearchParams();
  if (MYNTRA_ACCOUNTS.has(id)) {
    params.set('mp', 'myntra');
    params.set('account', id);
  } else {
    // Shopsy is a selling framework inside the Flipkart tab, whose own scope already includes its orders.
    params.set('mp', id === 'shopsy' ? 'flipkart' : id);
    if (id === 'shopsy') params.set('framework', 'shopsy');
    if (account && account !== 'all') params.set('account', account);
  }
  if (sub) params.set('sub', sub);
  if (FEE_AUDIT_MARKETPLACES.has(id)) {
    if (FEE_AUDIT_VIEWS.includes(view)) params.set('view', view);
    if (/^\d{4}-(0[1-9]|1[0-2])$/.test(month || '')) params.set('month', month);
  }
  return `/payments?${params}`;
}

/** Where an old /rate-audit bookmark lands, from the global marketplace filter. */
export function legacyFeeAuditHref(globalMarketplace) {
  const id = clean(globalMarketplace);
  if (!id || id === 'all' || id === 'flipkart') return '/payments?mp=flipkart&view=breakdown';
  if (id === 'shopsy') return '/payments?mp=flipkart&framework=shopsy&view=breakdown';
  if (MYNTRA_ACCOUNTS.has(id)) return `/payments?mp=myntra&account=${id}&sub=rate&view=issues`;
  if (id === 'meesho') return '/payments?mp=meesho&sub=rate&view=issues';
  return `/payments?${new URLSearchParams({ mp: id })}`;
}
