// Names the Desktop Agent page and the sign-in banner share. Same labels as desktop/agentState.js.
export const ACCOUNT_LABELS = { flipkart_shopsy: 'Flipkart / Shopsy Seller Hub', myntra_vb: 'Myntra VB Export', myntra_ej: 'Myntra Ethnic Junction' };

export const MARKETPLACE_TARGETS = [
  { marketplace: 'flipkart', seller_account: 'default', report_type: 'rate_card' },
  { marketplace: 'shopsy', seller_account: 'default', report_type: 'rate_card' },
  { marketplace: 'myntra_vb', seller_account: 'myntra_vb', report_type: 'myntra_logistics' },
  { marketplace: 'myntra_ej', seller_account: 'myntra_ej', report_type: 'myntra_logistics' },
];

const NAMES = { flipkart: 'Flipkart', shopsy: 'Shopsy', myntra_vb: ACCOUNT_LABELS.myntra_vb, myntra_ej: ACCOUNT_LABELS.myntra_ej };

export function targetLabel({ marketplace, seller_account: account }) {
  const name = NAMES[marketplace] || NAMES[account] || marketplace;
  return account && account !== 'default' && account !== marketplace && !NAMES[account] ? `${name} (${account})` : name;
}
