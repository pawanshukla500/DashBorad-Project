import { describe, it, expect } from 'vitest';
import { assertRateObservationCoverage } from '../services/rateCardCoverage.js';

const coverage = {
  marketplace: 'flipkart',
  configuredCategories: ['kurta', 'sari'],
  fsnCategories: ['kurta', 'sari', 'jumpsuit'],
  fsnBackedConfiguredCategories: ['kurta', 'sari'],
  missingFsnCategories: []
};

describe('new rate-card categories are accepted when the account already sells them with FSNs', () => {
  it('accepts a scraped category with valid FSN sales and expects it to be complete', () => {
    const observations = [{ category: 'kurta' }, { category: 'sari' }, { category: 'jumpsuit' }];
    expect(assertRateObservationCoverage(observations, coverage)).toEqual(['jumpsuit', 'kurta', 'sari']);
  });

  it('still rejects a scraped category the account has no FSN sales for', () => {
    const observations = [{ category: 'kurta' }, { category: 'sari' }, { category: 'blouse' }];
    expect(() => assertRateObservationCoverage(observations, coverage))
      .toThrow(/unconfigured rate-card categories: blouse/);
  });

  it('still requires every configured category to be present', () => {
    expect(() => assertRateObservationCoverage([{ category: 'kurta' }, { category: 'jumpsuit' }], coverage))
      .toThrow(/Missing configured rate-card categories: sari/);
  });
});
