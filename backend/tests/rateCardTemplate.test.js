import { describe, expect, it } from 'vitest';
import { TEMPLATE_COLUMNS } from '../routes/rateCard.js';

const ROW = { marketplace: 'flipkart', category: 'kurta', brand: 'Youthnic', sample_sku: 'FSN1' };

describe('rate-card Excel template columns', () => {
  it('keeps the original commission columns unchanged', () => {
    expect(Object.keys(TEMPLATE_COLUMNS.commission(ROW))).toEqual([
      'Marketplace', 'Category', 'Brand', 'Sample SKU (FSN)', 'Min Price', 'Max Price', 'Commission Rate (%)',
    ]);
  });

  it('gives every fee type its own rate columns', () => {
    expect(Object.keys(TEMPLATE_COLUMNS.fixed_fee(ROW))).toContain('Fee (₹)');
    expect(Object.keys(TEMPLATE_COLUMNS.fixed_fee(ROW))).toContain('Seller Tier');
    expect(Object.keys(TEMPLATE_COLUMNS.collection_fee(ROW))).toEqual(expect.arrayContaining([
      'Prepaid', 'Prepaid Type', 'Postpaid', 'Postpaid Type',
    ]));
    expect(Object.keys(TEMPLATE_COLUMNS.pick_pack(ROW))).toContain('Fulfilment Type');
    expect(Object.keys(TEMPLATE_COLUMNS.reverse_shipping(ROW))).toEqual(expect.arrayContaining([
      'Weight Slab', 'Local (₹)', 'Zonal (₹)', 'National (₹)',
    ]));
    expect(Object.keys(TEMPLATE_COLUMNS.franchise_fee(ROW))).toContain('Fee (₹)');
  });

  it('fills identity columns from the order row and leaves rates blank', () => {
    const row = TEMPLATE_COLUMNS.reverse_shipping(ROW);
    expect(row.Category).toBe('kurta');
    expect(row['Sample SKU (FSN)']).toBe('FSN1');
    expect(row['Local (₹)']).toBe('');
    expect(TEMPLATE_COLUMNS.commission({ ...ROW, brand: null }).Brand).toBe('ANY');
  });
});
