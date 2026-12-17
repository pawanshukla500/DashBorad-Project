import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';
import { marketplaceLabel, marketplaceName } from '../utils/marketplaceLabels';

// The page subtitle and Insights rows name a marketplace with the same text as
// the FilterBar chip the user just picked (the chip reads "AJIO", not "Ajio").
const here = path.dirname(fileURLToPath(import.meta.url));
const filterBar = fs.readFileSync(path.join(here, '..', 'components', 'FilterBar.jsx'), 'utf8');
const chips = [...filterBar.matchAll(/\{\s*id:\s*'([a-z_]+)',\s*label:\s*'([^']+)'\s*\}/g)]
  .map(([, id, label]) => ({ id, label }));

describe('marketplace display names match the FilterBar chips', () => {
  it('finds the FilterBar marketplace chips', () => {
    expect(chips.map(c => c.id)).toEqual(expect.arrayContaining(['flipkart', 'myntra_vb', 'ajio']));
  });

  it.each(chips)('$id is named $label everywhere', ({ id, label }) => {
    expect(marketplaceName(id)).toBe(label);
  });

  it('spells AJIO the same in the page subtitle', () => {
    expect(marketplaceLabel('ajio')).toBe('Showing data for AJIO');
  });
});
