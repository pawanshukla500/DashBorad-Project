import { describe, expect, it, vi } from 'vitest';

vi.mock('../db/index.js', async importOriginal => ({
  ...(await importOriginal()),
  isDbConfigured: async () => true,
  getPool: () => { throw new Error('No database in this test'); },
}));

const { feeSignalsFromUpload, findNewSheets, findUnknownCols, headerStem, ORDERS_KNOWN_HEADER_STEMS } = await import('../routes/flipkartSettlement.js');

// Orders sheet headers as Flipkart writes them (second header row), units, formulas and
// line breaks included. Every one is mapped by insertOrders and must never be reported.
const KNOWN_ORDERS_HEADERS = [
  'NEFT ID', 'Neft Type', 'Payment Date', 'Bank Settlement Value (Rs.) \n= SUM(J:R)',
  'Input GST + TCS Credits (Rs.) GST+TCS', 'Income Tax Credits (Rs.) TDS',
  'Order ID', 'Order item ID', 'Sale Amount (Rs.)', 'Total Offer Amount (Rs.)', 'My share (Rs.)',
  'Customer Add-ons Amount (Rs.)', 'Marketplace Fee (Rs.) \n= SUM (T:AJ)', 'Taxes (Rs.)', 'Offer Adjustments (Rs.)',
  'Protection Fund (Rs.)', 'Refund (Rs.)', 'Tier', 'Commission Rate (%)', 'Commission (Rs.)',
  'Fixed Fee  (Rs.)', 'Collection Fee (Rs.)', 'Pick And Pack Fee (Rs.)', 'Shipping Fee (Rs.)', 'Reverse Shipping Fee (Rs.)',
  'No Cost Emi Fee Reimbursement(Rs.)', 'Installation Fee (Rs.)', 'Tech Visit Fee (Rs.)', 'Uninstallation & Packaging Fee (Rs.)',
  'Customer Add-ons Amount Recovery (Rs.)', 'Franchise Fee (Rs.)', 'Shopsy Marketing Fee (Rs.)', 'Product Cancellation Fee (Rs.)',
  'TCS (Rs.)', 'TDS (Rs.)', 'GST on MP Fees (Rs.)', 'Offer amount settled as Discount in MP Fee (Rs.)', 'Item GST Rate (%)',
  'Discount in MP fees (Rs.)', 'GST on Discount (Rs.)', 'Total Discount in MP Fee (Rs.)', 'Offer Adjustment (Rs.)',
  'Dead Weight (kgs)', 'Length*Breadth*Height', 'Volumetric Weight (kgs)', 'Chargeable Weight Source',
  'Chargeable Weight Type', 'Chargeable Wt. Slab (In Kgs)', 'Shipping Zone', 'Order Date', 'Dispatch Date',
  'Fulfilment Type', 'Seller SKU', 'Quantity', 'Product Sub Category', 'Additional Information',
  'Return Type', 'Shopsy Order', 'Item Return Status', 'Invoice ID', 'Invoice Date',
  // summary columns at the end of the sheet
  'Sale Amount', 'Total Offer Amount', 'My Share',
];

describe('Flipkart settlement new-fee reporting', () => {
  it('reports none of the known Orders headers (zero false positives)', () => {
    expect(findUnknownCols(KNOWN_ORDERS_HEADERS, ORDERS_KNOWN_HEADER_STEMS)).toEqual([]);
    expect(findUnknownCols(['', '  ', null], ORDERS_KNOWN_HEADER_STEMS)).toEqual([]);
  });

  it('flags a new column that only starts with a known name', () => {
    const headers = [...KNOWN_ORDERS_HEADERS, 'Marketplace Fee Adjustment (Rs.)', 'Commission Waiver (Rs.)', 'Penalty (Rs.)'];
    expect(findUnknownCols(headers, ORDERS_KNOWN_HEADER_STEMS)).toEqual(['Marketplace Fee Adjustment (Rs.)', 'Commission Waiver (Rs.)', 'Penalty (Rs.)']);
    expect(headerStem('Marketplace Fee Adjustment (Rs.)')).toBe('marketplacefeeadjustment');
    expect(headerStem('Marketplace Fee (Rs.) \n= SUM (T:AJ)')).toBe('marketplacefee');
  });

  it('reports workbook sheets that are neither imported nor knowingly skipped', () => {
    const sheets = ['Summary of report', 'Orders', 'Non_Order_SPF', 'Storage_Recall', 'Ads', 'Google Ads Services', 'MP Fee Rebate',
      'Value Added Services', 'TCS_Recovery', 'TDS', 'GST_Details', 'Report Help', 'Penalties', 'Platform Fee Adjustments'];
    expect(findNewSheets(sheets)).toEqual(['Penalties', 'Platform Fee Adjustments']);
  });

  it('names a signal by its format-free header (a shifting formula never makes it new again) and keeps the raw header as the sample', () => {
    const month1 = feeSignalsFromUpload([{ header: 'Penalty (Rs.) \n= SUM(AK:AL)', nonZeroRows: 1, total: -5 }]);
    const month2 = feeSignalsFromUpload([{ header: 'Penalty (Rs.) \n= SUM(AL:AM)', nonZeroRows: 1, total: -5 }]);
    expect(month1[0].label).toBe('Penalty');
    expect(month2[0].label).toBe(month1[0].label);
    expect(month2[0].sample.header).toBe('Penalty (Rs.) \n= SUM(AL:AM)');
    expect(feeSignalsFromUpload([{ header: 'Marketplace Fee Adjustment (Rs.)', nonZeroRows: 2, total: -30.5 }], ['Penalties'])).toEqual([
      { location: 'Orders', label: 'Marketplace Fee Adjustment', sample: { sheet: 'Orders', header: 'Marketplace Fee Adjustment (Rs.)', nonZeroRows: 2, total: -30.5 } },
      { location: 'workbook', label: 'Penalties', sample: { sheet: 'Penalties', header: null } },
    ]);
    expect(feeSignalsFromUpload(undefined, [])).toEqual([]);
  });
});
