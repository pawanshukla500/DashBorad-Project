import { describe, expect, it } from 'vitest';
import { MARKETPLACE_LOGOS } from '../components/MarketplaceLogo';

// The Brandfetch CDN answers 410 for the stored logo links, so these fallback badges are what users see;
// their 11px letters need 4.5:1 (WCAG AA for small text).
const luminance = hex => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

describe('marketplace fallback badges', () => {
  it.each(Object.entries(MARKETPLACE_LOGOS))('%s letters are at least 4.5:1 on the badge colour', (_key, logo) => {
    expect(contrast(logo.bgColor, logo.textColor)).toBeGreaterThanOrEqual(4.5);
  });
});
