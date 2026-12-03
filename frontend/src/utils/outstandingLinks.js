const MYNTRA_ACCOUNTS = new Set(['myntra_vb', 'myntra_ej']);

/**
 * Link to Outstanding Payments for the current marketplace filter.
 * The FilterBar stores Myntra accounts as marketplaces (myntra_vb / myntra_ej);
 * Outstanding reads them as channel=myntra&account=<id>. `account` is a page's
 * own seller-account selector and wins when it is not 'all'.
 */
export function outstandingHref(filters = {}, { account } = {}) {
  const params = new URLSearchParams();
  const marketplace = String(filters?.marketplace || '').trim().toLowerCase();
  if (MYNTRA_ACCOUNTS.has(marketplace)) {
    params.set('channel', 'myntra');
    params.set('account', marketplace);
  } else if (marketplace && marketplace !== 'all') {
    params.set('channel', marketplace);
  }
  if (account && account !== 'all') params.set('account', account);
  const query = params.toString();
  return `/outstanding-payments${query ? `?${query}` : ''}`;
}
