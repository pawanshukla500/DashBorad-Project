import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import { attachRcFees } from '../services/orderFeeService.js';
import * as rateCardService from '../services/rateCard.js';
import * as feeAuditService from '../services/feeAudit.js';

// The Sales estimate prices from the same DB-only loader as Payment Check
// (feeAudit.loadRateCards), never the Excel workbook behind getRateCard.
vi.mock('../services/feeAudit.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, loadRateCards: vi.fn() };
});

const cardsFor = card => async pairs =>
  new Map([...pairs].map(([mp, acct]) => [feeAuditService.cardKey(mp, acct), card]));
const calledPairs = () => [...feeAuditService.loadRateCards.mock.calls.at(-1)[0]];

// Mock the dependencies
vi.mock('../services/rateCard.js', () => ({
  getRateCard: vi.fn(),
  calculateFees: vi.fn(),
  // feeAudit -> orderRateChannel reads CAT_MAP at module init to build its
  // category SQL; the drawer tests never run that SQL.
  CAT_MAP: {},
  // feeAudit's order normalization names the channel category through this.
  normalizeMarketplaceCategory: (category, marketplace) => {
    const c = String(category || '').toLowerCase().trim().replace(/[\s-]+/g, '_');
    return String(marketplace || '').toLowerCase() === 'shopsy' && c && !c.startsWith('shopsy_') ? `shopsy_${c}` : c;
  },
}));

describe('orderFeeService - attachRcFees', () => {
  it('should return empty array when no orders are provided', async () => {
    const result = await attachRcFees([]);
    expect(result).toEqual([]);
  });

  it('should calculate fees correctly for an order', async () => {
    // Mock the DB-only loader to return a dummy rate card
    feeAuditService.loadRateCards.mockImplementation(cardsFor({ id: 'dummy_rc' }));
    
    // Mock calculateFees to return some standard fees
    rateCardService.calculateFees.mockReturnValue({
      commission: 10,
      fixedFee: 5,
      collectionFee: 2,
      pickPack: 1,
      gstOnFees: 3.24,
      totalFees: 21.24,
      price: 100,
      netToSeller: 78.76,
      commissionRate: 10
    });

    const orders = [
      {
        id: 1,
        marketplace: 'flipkart',
        sellerAccount: 'test_account',
        brandName: 'Sangria',
        weightSlab: '2kg-3kg',
        finalInvoiceAmount: '100',
        cogs: '50'
      }
    ];

    const result = await attachRcFees(orders);

    expect(result).toHaveLength(1);
    expect(result[0].rcTotalFees).toBe(21.24);
    
    // Profit = price - rcTotalFees - cogs = 100 - 21.24 - 50 = 28.76
    expect(result[0].rcProfit).toBe(28.76);
    
    // Margin Pct = (28.76 / 100) * 100 = 28.76
    expect(result[0].rcMarginPct).toBe(28.76);
    
    expect(calledPairs()).toContainEqual(['flipkart', 'test_account']);
    expect(rateCardService.getRateCard).not.toHaveBeenCalled();
    // Delegates to the fee-audit engine: parsed slab weight, fee base and quantity.
    expect(rateCardService.calculateFees).toHaveBeenCalledWith(
      { id: 'dummy_rc' },
      expect.objectContaining({ brandName: 'Sangria', weight: 3, price: 100, quantity: 1 })
    );
  });

  it('prices on the settled sale amount and quantity, like Payment Check', async () => {
    feeAuditService.loadRateCards.mockImplementation(cardsFor({ id: 'dummy_rc' }));
    rateCardService.calculateFees.mockReturnValue({ totalFees: 0, price: 0 });

    await attachRcFees([{
      marketplace: 'flipkart', category: 'kurta', finalInvoiceAmount: '2200', qty: 1,
      settledSaleAmount: '2109', settledQuantity: 3, orderDate: '2026-10-05',
    }]);
    expect(rateCardService.calculateFees).toHaveBeenLastCalledWith(
      { id: 'dummy_rc' },
      expect.objectContaining({ category: 'kurta', price: 2109, quantity: 3, orderDate: '2026-10-05' })
    );

    await attachRcFees([{ marketplace: 'myntra', sellerAccount: 'myntra_vb', totalShareAmount: '950', finalInvoiceAmount: '1100' }]);
    expect(rateCardService.calculateFees).toHaveBeenLastCalledWith(
      { id: 'dummy_rc' },
      expect.objectContaining({ price: 950, quantity: 1 })
    );
  });

  it('selects the stored brand, weight and fee base for the order list', () => {
    const source = fs.readFileSync(new URL('../routes/data.js', import.meta.url), 'utf8');
    const route = source.slice(source.indexOf("router.get('/orders'"), source.indexOf("router.get('/sku-orders'"));
    expect(route, '/orders must select brand for brand-specific rates').toMatch(/COALESCE\(NULLIF\(o\.brand,\s*''\),\s*o\.brand_name\)\s+AS "brandName"/);
    expect(route, '/orders must select weight for dimensional rates').toMatch(/o\.weight_slab\s+AS "weightSlab"/);
    expect(route).toContain('ost.settled_sale_amount AS "settledSaleAmount"');
    expect(route).toContain('ost.settled_quantity AS "settledQuantity"');
    expect(route).toContain('attachRcFees(data.rows)');
    expect(source).not.toContain("router.get('/settlement/orders'");
  });

  it('should handle orders where rate card is missing', async () => {
    // DB has no card for the account: the estimate must stay empty even
    // though the workbook behind getRateCard could price the order.
    feeAuditService.loadRateCards.mockImplementation(cardsFor(null));
    rateCardService.getRateCard.mockResolvedValue({ id: 'workbook_rc' });

    const orders = [
      { id: 2, marketplace: 'amazon', sellerAccount: 'unknown' }
    ];

    const result = await attachRcFees(orders);

    expect(result).toHaveLength(1);
    expect(result[0].rcFees).toBeNull();
    // It shouldn't have other rc properties attached if rc is missing
    expect(result[0].rcTotalFees).toBeUndefined();
    expect(rateCardService.getRateCard).not.toHaveBeenCalled();
  });

  it('prices a legacy Shopsy order from the shopsy card, like Payment Check', async () => {
    feeAuditService.loadRateCards.mockImplementation(cardsFor({ id: 'shopsy_rc' }));
    rateCardService.calculateFees.mockReturnValue({ totalFees: 0, price: 500 });

    await attachRcFees([{
      marketplace: 'flipkart', category: 'shopsy_kurta', finalInvoiceAmount: '500', qty: 1,
    }]);

    expect(calledPairs()).toContainEqual(['shopsy', 'default']);
    expect(rateCardService.calculateFees).toHaveBeenLastCalledWith(
      { id: 'shopsy_rc' },
      expect.objectContaining({ category: 'shopsy_kurta', price: 500 })
    );
  });
});
