import { describe, expect, it } from 'vitest';
import { parseMarketplaceFilter } from '../routes/data.js';

describe('shared marketplace report filter', () => {
  it('normalizes shared marketplace report filters', () => {
    expect(parseMarketplaceFilter(' Amazon ')).toBe('amazon');
    expect(parseMarketplaceFilter('all')).toBeNull();
    expect(parseMarketplaceFilter('')).toBeNull();
    expect(parseMarketplaceFilter(undefined)).toBeNull();
  });

  it('rejects malformed values instead of interpolating them', () => {
    expect(() => parseMarketplaceFilter("amazon' OR 1=1")).toThrow('marketplace filter is invalid');
    expect(() => parseMarketplaceFilter(['flipkart'])).toThrow('marketplace filter is invalid');
  });
});
