export const MYNTRA_PORTAL_URL = 'https://partners.myntrainfo.com/';
export const MYNTRA_RATE_CARDS_URL = 'https://partners.myntrainfo.com/RateCards';

// This function is serialized into the portal renderer. Require the visible
// seller ID and authenticated navigation before accepting a session.
export function isMyntraAuthenticated(expectedSellerId) {
  if (location.hostname !== 'partners.myntrainfo.com' || !/^\d+$/.test(String(expectedSellerId))) return false;
  const visible = element => element.getClientRects().length > 0 &&
    getComputedStyle(element).visibility !== 'hidden' && getComputedStyle(element).display !== 'none';
  if (Array.from(document.querySelectorAll('input[type="password"], input[autocomplete="one-time-code"]'))
    .some(visible)) return false;
  return Array.from(document.querySelectorAll('nav, [role="navigation"]')).some(nav => {
    if (!visible(nav)) return false;
    const text = String(nav.innerText || '');
    const sellerId = text.match(/\bSeller\s*ID\s*:\s*(\d+)\b/i)?.[1];
    return sellerId === String(expectedSellerId) && /\bSupport\b/i.test(text) && /Orders\s*&\s*Returns/i.test(text);
  });
}
