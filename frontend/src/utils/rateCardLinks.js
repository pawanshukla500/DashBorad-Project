const ACCOUNT_PARAM = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * Starting marketplace and seller account for the Rate Cards page from a deep
 * link such as `?marketplace=myntra&account=myntra_ej`.
 *
 * Payment Check names Myntra as one channel plus an account, while Rate Cards
 * keys the two Myntra accounts as separate marketplaces (`myntra_vb`,
 * `myntra_ej`). Unknown or malformed values fall back to the first
 * marketplace and its default account.
 *
 * `marketplaces`: [{ id, defaultAccount? }], first entry is the fallback.
 */
export function rateCardSelectionFromParams(params, marketplaces) {
  const rawMp = String(params?.get?.('marketplace') || '').trim().toLowerCase();
  const rawAccount = String(params?.get?.('account') || '').trim();
  const account = ACCOUNT_PARAM.test(rawAccount) ? rawAccount : '';
  const id = rawMp === 'myntra'
    ? (account === 'myntra_ej' ? 'myntra_ej' : 'myntra_vb')
    : rawMp;
  const meta = marketplaces.find(m => m.id === id);
  if (!meta) return { marketplace: marketplaces[0].id, sellerAccount: marketplaces[0].defaultAccount || 'default' };
  // An explicit account wins (the page writes the one the user picked into
  // the URL); otherwise the marketplace's default account.
  const sellerAccount = account && account !== 'default' ? account : (meta.defaultAccount || 'default');
  return { marketplace: meta.id, sellerAccount };
}
