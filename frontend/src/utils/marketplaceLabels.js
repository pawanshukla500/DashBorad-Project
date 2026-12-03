// Display names for the FilterBar marketplace ids (Myntra accounts are stored
// as marketplaces). Add new marketplaces here; unknown ids show as given.
const MARKETPLACE_LABELS = {
  flipkart: 'Flipkart',
  amazon: 'Amazon',
  myntra: 'Myntra',
  myntra_vb: 'Myntra (VB)',
  myntra_ej: 'Myntra (EJ)',
  meesho: 'Meesho',
  ajio: 'Ajio',
};

/** Page subtitle for the current marketplace filter. */
export function marketplaceLabel(id) {
  const key = String(id ?? '').trim().toLowerCase();
  if (!key || key === 'all') return 'Combined view across all marketplaces';
  return `Showing data for ${MARKETPLACE_LABELS[key] || String(id).trim()}`;
}
