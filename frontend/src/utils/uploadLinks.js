// The datasets each marketplace may upload on Data & Setup → Uploads. This is
// the single allow-list: the Uploads page renders its dataset buttons from it
// and every link into the page (uploadHref) checks against it.
export const DATA_TYPE_KEYS_BY_MARKETPLACE = Object.freeze({
  flipkart: ['orders', 'returns', 'fk-settlement'],
  amazon: ['amazon-sale-orders', 'amazon-fba-returns', 'amazon-flex-returns', 'amazon-settlement'],
  meesho: ['orders', 'returns', 'meesho-settlement'],
  // Myntra follows the same three-stage order → return → payment flow as
  // Flipkart, but payment is its account-scoped invoice/payment importer.
  myntra: ['myntra-orders', 'myntra-returns', 'myntra-invoices'],
  ajio: ['mp-invoices'],
});

const MYNTRA_ACCOUNTS = ['myntra_vb', 'myntra_ej'];

/**
 * Link to the Uploads page for one marketplace (and Myntra account), with an
 * optional dataset preselected. Returns null when Uploads has no importer for
 * that marketplace, so callers hide the link instead of landing on Flipkart.
 */
export function uploadHref(marketplace, account, dataset) {
  let mp = String(marketplace || '').toLowerCase();
  if (!mp) return '/upload';
  // Shopsy rows arrive inside the Flipkart order and settlement files.
  if (mp === 'shopsy') mp = 'flipkart';
  // The FilterBar ids myntra_vb / myntra_ej name the account themselves.
  if (MYNTRA_ACCOUNTS.includes(mp)) {
    account = mp;
    mp = 'myntra';
  }
  // Own keys only: 'constructor' or 'toString' must not reach Object.prototype.
  if (!Object.hasOwn(DATA_TYPE_KEYS_BY_MARKETPLACE, mp)) return null;
  const datasets = DATA_TYPE_KEYS_BY_MARKETPLACE[mp];
  const params = new URLSearchParams({ marketplace: mp });
  if (mp === 'myntra') {
    // Uploads stores every Myntra row under one account; never guess which.
    if (!MYNTRA_ACCOUNTS.includes(account)) return null;
    params.set('account', account);
  }
  if (datasets.includes(dataset)) params.set('dataset', dataset);
  return `/upload?${params}`;
}
