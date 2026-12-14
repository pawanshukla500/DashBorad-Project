// Links into Payment Check (/payments). URL contract:
// /payments?mp=<id>&account=<seller_account>&sub=<panel sub-tab>&view=breakdown|monthly|issues&month=YYYY-MM&status=<issue filter>
// Only the order-grain fee audit (FeeAuditPanel) reads view and month, and it
// runs for Flipkart, Myntra (per account) and Meesho, never Amazon (own engine)
// or invoice / ledger marketplaces.

const MYNTRA_ACCOUNTS = new Set(['myntra_vb', 'myntra_ej']);
const FEE_AUDIT_MARKETPLACES = new Set(['flipkart', 'myntra_vb', 'myntra_ej', 'meesho']);
export const FEE_AUDIT_VIEWS = ['breakdown', 'monthly', 'issues'];
// Order issues status filter (?status=); 'issues' (all issues) is the default and is never written.
export const FEE_AUDIT_STATUSES = ['issues', 'overcharged', 'undercharged', 'no_rule'];

const clean = value => String(value ?? '').trim().toLowerCase();

/** True for a FilterBar marketplace whose rows can link to the fee audit. */
export function hasFeeAudit(marketplace) {
  const id = clean(marketplace);
  return FEE_AUDIT_MARKETPLACES.has(id) || id === 'shopsy';
}

/** Payment Check for a FilterBar marketplace id (Myntra accounts are ids). */
export function paymentCheckHref(marketplace, { view, month, sub, account } = {}) {
  // Shopsy shares the Flipkart channel and its fee audit (legacyFeeAuditHref
  // already maps it there); emitting mp=shopsy would land on the fallback.
  const id = clean(marketplace) === 'shopsy' ? 'flipkart' : clean(marketplace);
  if (!id || id === 'all') return '/payments';
  const params = new URLSearchParams();
  if (MYNTRA_ACCOUNTS.has(id)) {
    params.set('mp', 'myntra');
    params.set('account', id);
  } else {
    params.set('mp', id);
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
  if (!id || id === 'all' || id === 'flipkart' || id === 'shopsy') return '/payments?mp=flipkart&view=breakdown';
  if (MYNTRA_ACCOUNTS.has(id)) return `/payments?mp=myntra&account=${id}&sub=rate&view=issues`;
  if (id === 'meesho') return '/payments?mp=meesho&sub=rate&view=issues';
  return `/payments?${new URLSearchParams({ mp: id })}`;
}
