import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cursorConnection } from './helpers/cursorConnection.js';

// A reconciliation page is computed from a per-version summary: it must equal the one-pass result while reading
// only that page's orders again, and a data change must recompute the summary.
const mocks = vi.hoisted(() => ({ version: '1' }));
vi.mock('../services/reportCache.js', async importOriginal => ({
  ...(await importOriginal()),
  currentDataVersion: async () => mocks.version,
}));
vi.mock('../services/rateCard.js', async importOriginal => ({
  ...(await importOriginal()),
  loadFromDb: async () => ({
    commission: [{ category: 'ethnic_set', brandName: '', priceMin: 0, priceMax: 5000, rate: 0.04, startDate: '2026-01-01', endDate: null }],
    fixedFee: [], collectionFee: [], pickAndPack: [], franchiseFee: [], reverseShipping: [],
  }),
}));

const { aggregateReconciliation, cardKey, clearFeeAuditMemo, computeReconciliation, loadRateCards } = await import('../services/feeAudit.js');

const order = (id, commission) => ({
  order_id: `OD${id}`, order_item_id: String(id), order_date: '2026-11-05', month: '2026-11', marketplace: 'flipkart',
  seller_account: 'default', rate_category: 'ethnic_set', qty: 1, final_invoice_amount: 1000, has_settlement: true,
  settled_row_count: 1, settled_sale_amount: 1000, net_bank: 1000 - commission, refund_amount: 0,
  ledger: { sale_amount: 1000, commission: -commission, bank: 1000 - commission },
});
const rows = [order(1, 40), order(2, 90), order(3, 60), order(4, 40), order(5, 150)];
const pool = {
  queries: [],
  connect: async () => cursorConnection((text, values) => pool.query(text, values)),
  async query(text, values) {
    this.queries.push(values);
    const wanted = values.find(Array.isArray);
    return { rows: wanted ? rows.filter(row => wanted.includes(row.order_item_id)) : rows };
  },
};
const scope = { marketplace: 'flipkart' };

describe('paged reconciliation', () => {
  beforeEach(() => { clearFeeAuditMemo(); pool.queries.length = 0; mocks.version = '1'; });

  it('gives every page and filter the one-pass result, reading only the page on a repeat', async () => {
    const cards = await loadRateCards([['flipkart', 'default']]);
    expect(cards.has(cardKey('flipkart', 'default'))).toBe(true);
    for (const options of [{ status: 'all', pageSize: 2 }, { status: 'all', pageSize: 2, page: 2 }, { status: 'mismatch', pageSize: 2 }, { all: true, status: 'settled' }]) {
      const { rulesConfigured, ...result } = await computeReconciliation(pool, scope, options);
      expect(rulesConfigured).toBe(true);
      expect(result).toEqual(aggregateReconciliation(rows, cards, options));
    }
    // One full read, then one read per later page for just those orders.
    expect(pool.queries.filter(values => !values.some(Array.isArray))).toHaveLength(1);
    expect(pool.queries.at(-1).find(Array.isArray)).toHaveLength(5);
  });

  it('recomputes when the data version changes', async () => {
    await computeReconciliation(pool, scope, { status: 'all' });
    mocks.version = '2';
    await computeReconciliation(pool, scope, { status: 'all' });
    expect(pool.queries.filter(values => !values.some(Array.isArray))).toHaveLength(2);
  });
});
