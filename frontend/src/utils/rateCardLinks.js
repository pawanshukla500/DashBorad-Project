// Account ids are free text. Administration → Marketplace Accounts stores
// whatever the admin typed (trimmed), so real ids look like "VB Exports",
// "A&B (North)" or a name in Hindi. URLSearchParams encodes and decodes every
// one of them, so the URL may carry any id the account picker can offer; a
// character whitelist here made such accounts unselectable (the click fell back
// to "default"). Only values no real account can have are rejected: control
// characters and absurd lengths. Whether the id actually exists is checked by
// the Rate Cards account picker against the marketplace's account list, which
// moves to the first account when it does not.
// The account API (POST /api/marketplace-accounts) refuses ids over 128
// characters; keep this limit at or above it, or a saved account can never be
// selected.
const MAX_ACCOUNT_LENGTH = 256;

/**
 * Marketplaces that have a Rate Cards page, in display order (the first is the
 * page's default). Payment Check's "myntra" channel maps to the two Myntra
 * accounts. Used by RateCardConfigPage and by every link into it.
 */
export const RATE_CARD_MARKETPLACES = [
  { id: 'flipkart', label: 'Flipkart',  emoji: '🛒', note: 'Flipkart Marketplace fee cards' },
  { id: 'shopsy',   label: 'Shopsy',    emoji: '🛍️', note: 'Shopsy (0% Commission, Tiered Closing Fee & Return Shipping)' },
  { id: 'amazon',   label: 'Amazon',    emoji: '📦' },
  { id: 'meesho',   label: 'Meesho',    emoji: '🎀' },
  { id: 'myntra_vb', label: 'Myntra (VB)', emoji: '👗', defaultAccount: 'myntra_vb', note: 'VB Exports (Seller ID: 10708)' },
  { id: 'myntra_ej', label: 'Myntra (EJ)', emoji: '👗', defaultAccount: 'myntra_ej', note: 'EJ Account (Seller ID: 45833)' },
  { id: 'jiomart',  label: 'JioMart',   emoji: '🏪' },
];

const CONTROL_CHARS = /\p{Cc}/u;

function accountFromParam(raw) {
  const account = String(raw ?? '').trim();
  if (!account || account.length > MAX_ACCOUNT_LENGTH || CONTROL_CHARS.test(account)) return '';
  return account;
}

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
  const account = accountFromParam(params?.get?.('account'));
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

/**
 * The Rate Cards page's own write: `params` with the picked marketplace and
 * account. Anything else in the query is kept. rateCardSelectionFromParams
 * reads back exactly what this writes.
 */
export function withRateCardSelection(params, marketplace, account) {
  const next = new URLSearchParams(params);
  next.set('marketplace', marketplace);
  next.set('account', account || 'default');
  return next;
}

/**
 * Link to the Rate Cards page for a marketplace and, optionally, one account.
 * Built with URLSearchParams so an id with a space, '&', '#' or '/' arrives
 * intact instead of truncating or splitting the query.
 */
export function rateCardConfigHref(marketplace, account) {
  // No marketplace: the Rate Cards page itself (its own default).
  if (!marketplace) return '/rate-card-config';
  const id = String(marketplace).trim().toLowerCase();
  // A marketplace without a Rate Cards page gets no link: the page would
  // silently show Flipkart's card instead.
  if (id !== 'myntra' && !RATE_CARD_MARKETPLACES.some(m => m.id === id)) return null;
  const params = new URLSearchParams({ marketplace: id });
  if (account) params.set('account', account);
  return `/rate-card-config?${params}`;
}
