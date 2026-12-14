import { describe, expect, it } from 'vitest';
import { computeCommissionBrandGaps } from '../routes/rateCard.js';

describe('commission brand gaps for the coverage panel', () => {
  it('lists sold brands with no active brand commission row, per category', () => {
    const gaps = computeCommissionBrandGaps({
      marketplace: 'flipkart',
      categories: ['kurta', 'gown'],
      soldRows: [
        { category: 'kurta', brand_name: 'Ethnic Junction' },
        { category: 'kurta', brand_name: 'Youthnic' },
        { category: 'gown', brand_name: 'Youthnic' },
      ],
      coveredRows: [
        { category: 'kurta', brand_name: 'Youthnic' },
      ],
    });
    expect(gaps).toEqual({
      kurta: ['Ethnic Junction'],
      gown: ['Youthnic'],
    });
  });

  it('matches order categories to the canonical category list after normalization', () => {
    const gaps = computeCommissionBrandGaps({
      marketplace: 'flipkart',
      categories: ['kurta'],
      soldRows: [{ category: 'Kurta', brand_name: 'Ethnic Junction' }],
      coveredRows: [{ category: 'kurta', brand_name: 'Ethnic Junction' }],
    });
    expect(gaps).toEqual({});
  });

  it('ignores rows without a brand and categories outside the list', () => {
    const gaps = computeCommissionBrandGaps({
      marketplace: 'flipkart',
      categories: ['kurta'],
      soldRows: [
        { category: 'kurta', brand_name: '' },
        { category: 'kurta', brand_name: null },
        { category: 'sari', brand_name: 'Ethnic Junction' },
      ],
      coveredRows: [],
    });
    expect(gaps).toEqual({});
  });
});
