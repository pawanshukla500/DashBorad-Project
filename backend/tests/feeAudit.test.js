import express from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Rate cards come from a mocked pool; nothing reaches PostgreSQL. Only the
// 'default' account (and the explicit fallback) has rules, and only Flipkart.
const mocks = vi.hoisted(() => ({ pool: { query: vi.fn() } }));
vi.mock('../db/index.js', async (importOriginal) => ({
  ...(await importOriginal()),
  isDbConfigured: async () => true,
  getPool: () => mocks.pool,
}));

const RULE_DATES = { start_date: '2026-01-01', end_date: null };
const CARD_ROWS = {
  rc_commission: [
    { category: 'Kurta', brand_name: '', ...RULE_DATES, price_min: 0, price_max: 1000, rate: 0.1 },
    { category: 'Kurta', brand_name: '', ...RULE_DATES, price_min: 1000.01, price_max: 999999, rate: 0.2 },
  ],
  rc_fixed_fee: [{ category: 'Kurta', ...RULE_DATES, fulfilment_type: 'ALL', price_min: 0, price_max: 999999, rate: 30 }],
  rc_collection_fee: [{
    category: 'Kurta', ...RULE_DATES, price_min: 0, price_max: 999999,
    prepaid: 0.02, postpaid: 0.02, prepaid_type: 'pct', postpaid_type: 'pct',
  }],
};

function cardQuery(sql, params = []) {
  const table = /FROM (rc_\w+)/.exec(sql)?.[1];
  const [marketplace, accounts = []] = params;
  if (!table || marketplace !== 'flipkart' || !accounts.includes('default')) return { rows: [] };
  return { rows: CARD_ROWS[table] || [] };
}

const {
  aggregateFeeAudit,
  buildFeeAuditQuery,
  auditOrder,
  feeBase,
  feeQuantity,
  hasCommissionRule,
  hasCommissionRuleInRange,
  loadRateCard,
  loadRateCards,
  parseFeeAuditQuery,
  parseWeightKg,
  toAuditOrder,
} = await import('../services/feeAudit.js');
const { calculateFees, loadFromDb } = await import('../services/rateCard.js');
const { default: exceptionsRouter, missingRateCardRoute, missingRateCards } = await import('../routes/exceptions.js');

const settledRow = (overrides = {}) => ({
  order_item_id: 'OI-1',
  order_date: '2026-10-05',
  month: '2026-10',
  marketplace: 'flipkart',
  seller_account: 'default',
  rate_category: 'Kurta',
  master_category: 'Kurta Sets',
  fulfilment_type: 'NON_FBF',
  order_type: 'prepaid',
  qty: 1,
  final_invoice_amount: 700,
  total_share_amount: 0,
  has_settlement: true,
  settled_row_count: 1,
  settled_sale_amount: 700,
  settled_quantity: 1,
  commission: -70,
  fixed_fee: -30,
  collection_fee: -14,
  pick_pack_fee: 0,
  franchise_fee: 0,
  shipping_fee: -40,
  reverse_shipping: 0,
  gst_on_mp_fees: -18,
  tcs: -7,
  tds: -0.7,
  net_bank: 520.3,
  refund_amount: 0,
  dispute_statuses: null,
  ...overrides,
});

let card;
beforeEach(async () => {
  mocks.pool.query.mockReset();
  mocks.pool.query.mockImplementation(async (sql, params) => cardQuery(sql, params));
  card = await loadRateCard('flipkart', 'default');
});

describe('the applicable fixed fee', () => {
  const slab = (fulfilmentType, rate, sellerAccount = 'default') =>
    ({ category: 'kurta', fulfilmentType, sellerAccount, rate, priceMin: 0, priceMax: 1500, startDate: '2026-01-01', endDate: null });
  const fee = (fixedFee, fulfilmentType = 'NON_FBF') => calculateFees({ ...card, fixedFee },
    { category: 'Kurta', price: 700, fulfilmentType, orderDate: '2026-10-05' }).fixedFee;

  it("takes the order's own fulfilment row, else the Gold tier, else All, never another tier", () => {
    const tiers = [slab('All', 12), slab('Bronze', 20), slab('Gold', 5)];
    expect(fee(tiers)).toBe(5);
    expect(fee(tiers, 'FBF')).toBe(5);
    expect(fee([...tiers, slab('NON_FBF', 0)])).toBe(0);
    expect(fee([slab('All', 12), slab('Bronze', 20)])).toBe(12);
    expect(fee([slab('Bronze', 20)])).toBeNull();
  });

  it("keeps the seller account's row ahead of a better tier on the default card", () => {
    expect(fee([slab('All', 7, 'vb'), slab('NON_FBF', 3)])).toBe(7);
  });
});

describe('calculateFees quantity', () => {
  it('looks up bands on the unit price, takes percentages on the line and flat fees per unit', () => {
    const fees = calculateFees(card, { category: 'Kurta', price: 2109, quantity: 3, orderDate: '2026-10-05' });
    expect(fees).toMatchObject({ quantity: 3, unitPrice: 703, commissionRate: 0.1, commission: 210.9, fixedFee: 90, collectionFee: 42.18 });
    // The same line priced as one unit falls in the upper band.
    expect(calculateFees(card, { category: 'Kurta', price: 2109, orderDate: '2026-10-05' }))
      .toMatchObject({ quantity: 1, commissionRate: 0.2, commission: 421.8, fixedFee: 30 });
  });

  it('keeps the quantity-1 output byte-identical apart from the two new fields', () => {
    const { quantity, unitPrice, ...rest } = calculateFees(card, { category: 'Kurta', price: 700, orderDate: '2026-10-05' });
    expect([quantity, unitPrice]).toEqual([1, 700]);
    const meta = { startDate: '2026-01-01', endDate: null };
    expect(JSON.stringify(rest)).toBe(JSON.stringify({
      category: 'kurta', price: 700, commissionRate: 0.1, commission: 70, fixedFee: 30,
      collectionFeeRate: 0.02, collectionFee: 14, pickPack: null, franchiseFee: null,
      reverseShipping: null, gstOnFees: 20.52, tcs: 7, totalFees: 134.52, netToSeller: 565.48, marginPct: 80.78,
      commissionMeta: meta, fixedFeeMeta: meta, collectionFeeMeta: meta, pickPackMeta: null,
      reverseShippingMeta: null, franchiseFeeMeta: null,
    }));
  });
});

describe('fee audit inputs', () => {
  it('uses the settled sale amount, then the invoice, and Myntra total share', () => {
    expect(feeBase({ marketplace: 'flipkart', settled_sale_amount: 2109, final_invoice_amount: 2200 })).toBe(2109);
    expect(feeBase({ marketplace: 'flipkart', settled_sale_amount: 0, final_invoice_amount: 2200 })).toBe(2200);
    expect(feeBase({ marketplace: 'myntra', total_share_amount: 950, settled_sale_amount: 1100, final_invoice_amount: 1155 })).toBe(950);
    expect(feeBase({ marketplace: 'myntra', total_share_amount: 0, final_invoice_amount: 1155 })).toBe(1155);
    expect(feeQuantity({ settled_quantity: 3, qty: 1 })).toBe(3);
    expect(feeQuantity({ settled_quantity: null, qty: 2 })).toBe(2);
    expect(feeQuantity({})).toBe(1);
  });

  it('parses one weight-slab format and takes brand before brand_name', () => {
    expect(parseWeightKg('0.0-0.5')).toBe(0.5);
    expect(parseWeightKg('500-1000 g')).toBe(1);
    expect(parseWeightKg('')).toBe(0.5);
    expect(toAuditOrder({ brand: '', brand_name: 'House Brand' }).brand).toBe('House Brand');
    expect(toAuditOrder({ brand: 'Label', brand_name: 'House Brand' }).brand).toBe('Label');
  });

  it('reads explicit params only, splits Myntra accounts and ignores malformed dates', () => {
    expect(parseFeeAuditQuery({ marketplace: 'myntra_vb', startDate: '2026-10-01', endDate: '10/31/2026' })).toEqual({
      marketplace: 'myntra', sellerAccount: 'myntra_vb', startDate: '2026-10-01', endDate: null, category: null,
    });
    expect(parseFeeAuditQuery({ marketplace: 'flipkart', seller_account: 'all' }).sellerAccount).toBeNull();
    // Impossible calendar dates roll over in Date.parse but PostgreSQL
    // rejects them ::date; they must be ignored like other malformed dates.
    expect(parseFeeAuditQuery({ marketplace: 'flipkart', startDate: '2026-02-31', endDate: '2026-13-01' }))
      .toMatchObject({ startDate: null, endDate: null });
    expect(parseFeeAuditQuery({ marketplace: 'flipkart', startDate: '0000-01-01' }).startDate).toBeNull();
    expect(() => parseFeeAuditQuery({ marketplace: "flipkart' OR 1=1" })).toThrow('marketplace is invalid');
  });
});

describe('auditOrder', () => {
  it('does not call a returned order undercharged when its fees are net of the reversal', () => {
    const returned = overrides => auditOrder(card, settledRow({ marketplace: 'myntra', refund_amount: 700, ...overrides }));
    const keys = result => result.lines.map(line => line.key);
    // Commission mostly reversed (5 left), fixed fee reversed past zero: neither is a fee to check.
    expect(keys(returned({ commission: 5, fixed_fee: -30, collection_fee: 14 }))).not.toContain('commission');
    expect(keys(returned({ commission: 5, fixed_fee: -30, collection_fee: 14 }))).not.toContain('fixed_fee');
    // Still charged more than the card after the reversal: that is an overcharge.
    expect(returned({ commission: 200 }).issues.map(issue => issue.key)).toContain('commission');
  });

  it('uses the ±₹2 tolerance and the fee_disputes keys', () => {
    const ok = auditOrder(card, settledRow({ commission: -71.99 }));
    expect(ok.status).toBe('ok');
    expect(ok.lines.map(line => line.key)).toEqual(['commission', 'fixed_fee', 'collection_fee']);

    const over = auditOrder(card, settledRow({ commission: -72.01, dispute_statuses: { commission: 'raised' } }));
    expect(over.status).toBe('overcharged');
    expect(over.issues).toEqual([{
      key: 'commission', fee: 'Commission', expected: 70, actual: 72.01, diff: 2.01, overcharged: true, disputeStatus: 'raised',
    }]);
    expect(over).toMatchObject({ feeBase: 700, rateCategoryKey: 'kurta', totalOvercharge: 2.01 });
  });

  it('reports orders without a paid row and orders the card cannot price', async () => {
    expect(auditOrder(card, settledRow({ settled_row_count: 0 })).status).toBe('no_settlement');
    expect(auditOrder(card, settledRow({ rate_category: null })).status).toBe('no_rule');
    expect(auditOrder(card, settledRow({ rate_category: 'Saree' })).status).toBe('no_rule');

    // An unconfigured marketplace has no DB card, and the Flipkart workbook is never used.
    const meesho = await loadRateCard('meesho', 'default');
    expect(meesho).toBeNull();
    expect(auditOrder(meesho, settledRow({ marketplace: 'meesho' })).status).toBe('no_rule');
  });

  it('does not let a generic franchise row hide a category with no rule', () => {
    const withFranchise = {
      ...card,
      franchiseFee: [{ category: 'all', brandName: null, startDate: '2026-01-01', endDate: null, priceMin: 0, priceMax: 999999, rate: 5 }],
    };
    const dupatta = auditOrder(withFranchise, settledRow({ rate_category: 'Dupatta', commission: -10, franchise_fee: 0 }));
    expect(dupatta.status).toBe('no_rule');
    // A category the card does price still compares the generic franchise fee.
    const kurta = auditOrder(withFranchise, settledRow({ franchise_fee: -5 }));
    expect(kurta.status).toBe('ok');
    expect(kurta.lines.map(line => line.key)).toContain('franchise_fee');
  });

  it('compares a category-specific franchise fee even when it is the only rule', () => {
    const franchiseOnly = {
      commission: [], fixedFee: [], collectionFee: [], pickAndPack: [], reverseShipping: [],
      franchiseFee: [{ category: 'kurta', brandName: null, startDate: '2026-01-01', endDate: null, priceMin: 0, priceMax: 999999, rate: 5 }],
    };
    const audit = auditOrder(franchiseOnly, settledRow({ franchise_fee: -8 }));
    expect(audit.status).toBe('overcharged');
    expect(audit.lines.map(line => line.key)).toContain('franchise_fee');
    expect(audit.totalOvercharge).toBe(3);
  });

  it('resolves the shopsy channel marketplace like ORDER_RATE_MARKETPLACE_SQL', () => {
    // Legacy Shopsy orders are stored under flipkart with a shopsy_ category;
    // every engine path must price them from the shopsy card.
    expect(toAuditOrder({ marketplace: 'flipkart', category: 'shopsy_kurta' }).marketplace).toBe('shopsy');
    expect(toAuditOrder({ marketplace: 'flipkart', category: 'shopsy_kurta' }).rateCategory).toBe('shopsy_kurta');
    expect(toAuditOrder({ marketplace: ' Shopsy ', category: 'kurta' }).marketplace).toBe('shopsy');
    expect(toAuditOrder({ marketplace: 'flipkart', category: 'kurta' }).marketplace).toBe('flipkart');
    // The SQL predicate needs a separator after "shopsy".
    expect(toAuditOrder({ marketplace: 'flipkart', category: 'shopsy' }).marketplace).toBe('flipkart');
  });

  it('names the shopsy channel category for a Shopsy order stored unprefixed', () => {
    expect(toAuditOrder({ marketplace: 'shopsy', category: 'kurta' }).rateCategory).toBe('shopsy_kurta');
    const shopsyCard = {
      commission: [{ category: 'shopsy_kurta', brandName: null, startDate: '2026-01-01', endDate: null, priceMin: 0, priceMax: 999999, rate: 0.1 }],
      fixedFee: [], collectionFee: [], pickAndPack: [], reverseShipping: [], franchiseFee: [],
    };
    const audit = auditOrder(shopsyCard, settledRow({ marketplace: 'shopsy', rate_category: 'kurta' }));
    expect(audit.status).toBe('ok');
  });

  it('throws when a card cannot be read instead of calling it not configured', async () => {
    mocks.pool.query.mockImplementation(async (sql, params) => {
      if (/FROM rc_fixed_fee/.test(sql)) throw new Error('Connection terminated unexpectedly');
      return cardQuery(sql, params);
    });
    await expect(loadRateCards([['flipkart', 'default']])).rejects.toThrow('could not be loaded');
    await expect(loadRateCard('meesho', 'default')).rejects.toThrow('could not be loaded');
    // The Exception Inbox fails too rather than flagging every category as missing.
    await expect(missingRateCards({
      rows: [{ marketplace: 'flipkart', seller_account: 'default', category: 'Kurta', count: 9, today: '2026-11-10' }],
    })).rejects.toThrow('could not be loaded');
  });

  it('loads one DB card per marketplace and account, with the default-account fallback', async () => {
    expect((await loadRateCard('flipkart', 'second_store'))?.commission).toHaveLength(2);
    expect(await loadRateCard('meesho', 'default')).toBeNull();
    const accounts = mocks.pool.query.mock.calls
      .filter(([sql, params]) => /FROM rc_commission/.test(sql) && params[0] === 'flipkart')
      .map(([, params]) => params[1]);
    expect(accounts).toContainEqual(['second_store', 'default']);
    // loadFromDb itself still answers for a marketplace with no rows; the audit turns that into "no card".
    expect(await loadFromDb('meesho', 'default')).toMatchObject({ commission: [] });
  });
});

describe('aggregateFeeAudit', () => {
  const rows = () => [
    settledRow({ order_item_id: 'A' }),
    // Three units at ₹2109: commission 210.9 expected, ₹10 overcharged.
    settledRow({
      order_item_id: 'B', final_invoice_amount: 2109, settled_sale_amount: 2109, settled_quantity: 3, qty: 3,
      commission: -220.9, fixed_fee: -90, collection_fee: -42.18, gst_on_mp_fees: -54.16, net_bank: 1600,
    }),
    // RTO only: no paid row, but its reverse shipping and refund are real money.
    settledRow({
      order_item_id: 'C', order_date: '2026-11-02', month: '2026-11', settled_row_count: 0, settled_sale_amount: 0,
      commission: 0, fixed_fee: 0, collection_fee: 0, shipping_fee: 0, gst_on_mp_fees: 0, tcs: 0, tds: 0,
      reverse_shipping: -50, net_bank: -50, refund_amount: 700,
    }),
    // Invoice 0: the paid row still carries a sale amount.
    settledRow({
      order_item_id: 'D', order_date: '2026-11-03', month: '2026-11', final_invoice_amount: 0, settled_sale_amount: 500,
      commission: -50, fixed_fee: -30, collection_fee: -10, gst_on_mp_fees: -14.4, tcs: -5, tds: -0.5, net_bank: 350,
    }),
    settledRow({ order_item_id: 'E', order_date: '2026-11-04', month: '2026-11', rate_category: '', commission: -10 }),
    { order_item_id: 'F', order_date: '2026-11-05', month: '2026-11', marketplace: 'flipkart', seller_account: 'default', rate_category: 'Kurta', final_invoice_amount: 700, has_settlement: false },
    settledRow({ order_item_id: 'G', order_date: '2026-11-06', month: '2026-11', commission: -60, dispute_statuses: { commission: 'raised' } }),
  ];
  const sum = (list, key) => Math.round(list.reduce((total, item) => total + (item[key] || 0), 0) * 100) / 100;

  it('ties the summary, the months and the fee lines together', async () => {
    const cards = await loadRateCards([['flipkart', 'default']]);
    const audit = aggregateFeeAudit(rows(), cards);
    const { summary, byMonth, byFee } = audit;

    expect(summary).toMatchObject({
      totalOrders: 7, ordersWithSettlement: 6, settledOrders: 5, checkedOrders: 4, noRuleOrders: 1,
      overchargedCount: 1, underchargedCount: 1, issueCount: 2, issuePct: 50, returnOrders: 1,
      totalOvercharged: 10, totalUndercharged: 10,
    });
    expect(byMonth.map(m => m.month)).toEqual(['2026-10', '2026-11']);
    expect(sum(byMonth, 'orders')).toBe(summary.totalOrders);
    expect(sum(byMonth, 'checkedOrders')).toBe(summary.checkedOrders);
    expect(sum(byMonth, 'issueCount')).toBe(summary.issueCount);
    expect(sum(byMonth, 'saleValue')).toBe(summary.saleValue);
    expect(sum(byMonth, 'netSettled')).toBe(summary.netSettlement);
    expect(sum(byMonth, 'returnAmount')).toBe(summary.refunds);
    expect(sum(byMonth, 'totalDeducted')).toBe(summary.totalDeducted);
    expect(sum(byFee, 'charged')).toBe(summary.totalDeducted);
    expect(sum(byMonth, 'feeVariance')).toBe(summary.feeVariance);
    expect(sum(byFee.filter(line => line.group === 'mp' && line.compared), 'variance')).toBe(summary.feeVariance);
    expect(summary.feeVariance).toBe(0); // +10 on B, −10 on G
    expect(summary.expectedNet).toBe(Math.round((summary.netSettlement + summary.feeVariance) * 100) / 100);
    for (const month of byMonth) {
      expect(month.expectedNet).toBe(Math.round((month.netSettled + month.feeVariance) * 100) / 100);
    }

    // Actuals include the RTO-only order and the invoice-0 order.
    expect(byFee.find(line => line.key === 'reverse_shipping').charged).toBe(50);
    // Fee base per order with a settlement row: A, B, C (invoice fallback), D (paid-row sale), E, G.
    expect(summary.saleValue).toBe(700 + 2109 + 700 + 500 + 700 + 700);
    expect(summary.invoiceValue).toBe(700 + 2109 + 700 + 0 + 700 + 700);
    expect(summary.netSettlement).toBe(Math.round((520.3 + 1600 - 50 + 350 + 520.3 + 520.3) * 100) / 100);

    expect(audit.issueRows.map(row => row.orderItemId)).toEqual(expect.arrayContaining(['B', 'G']));
    expect(audit.issueRows.find(row => row.orderItemId === 'G').issues[0]).toMatchObject({ diff: -10, disputeStatus: 'raised' });
    expect(audit.noRuleRows.map(row => row.orderItemId)).toEqual(['E']);
  });

  it('marks every settled order no_rule when the marketplace has no rules', () => {
    const audit = aggregateFeeAudit(rows().map(row => ({ ...row, marketplace: 'meesho' })), new Map());
    expect(audit.summary).toMatchObject({ checkedOrders: 0, noRuleOrders: 5, issueCount: 0, issuePct: 0, feeVariance: 0 });
    expect(audit.summary.totalDeducted).toBeGreaterThan(0);
  });
});

describe('fee-audit query marketplace channel', () => {
  it('shopsy scope selects the Shopsy channel, including legacy flipkart rows', () => {
    const { text, values } = buildFeeAuditQuery({ marketplace: 'shopsy' });
    // orderMarketplaceFilterSql: shopsy param matches IS_SHOPSY_ORDER rows.
    expect(text).toContain("= 'shopsy' AND");
    expect(text).toContain("'^shopsy([[:space:]_-]+)'");
    // Rows carry the channel marketplace, so legacy rows price from the
    // shopsy card, not the flipkart card they are stored under.
    expect(text).toContain("THEN 'shopsy' ELSE COALESCE(o.marketplace, 'flipkart') END) AS marketplace");
    expect(values).toEqual(['shopsy']);
  });

  it('falls back to the settlement payment date when order_date is null', () => {
    // A null orderDate would make calculateFees price at today's period.
    // The WHERE inclusion and the date-range filters must use the same
    // effective date, or settled null-order_date rows never reach the SELECT.
    const { text } = buildFeeAuditQuery({ marketplace: 'flipkart', startDate: '2026-01-01', endDate: '2026-01-31' });
    expect(text).toContain("COALESCE(o.order_date, s.payment_date)");
    expect(text).toContain("COALESCE(o.order_date, s.payment_date) IS NOT NULL");
    expect(text).toContain("COALESCE(o.order_date, s.payment_date) >= $2::date");
    expect(text).toContain("COALESCE(o.order_date, s.payment_date) <= $3::date");
  });

  it('flipkart scope keeps the stored-marketplace filter', () => {
    const { text } = buildFeeAuditQuery({ marketplace: 'flipkart' });
    expect(text).toContain("IS DISTINCT FROM 'shopsy'");
    expect(text).toContain("COALESCE(o.marketplace, 'flipkart') = $1");
  });
});

describe('missing rate card exceptions', () => {
  it('uses the audit matcher: normalized category, account rows then default', async () => {
    const result = await missingRateCards({
      rows: [
        { marketplace: 'flipkart', seller_account: 'default', category: 'KURTA', count: 9, today: '2026-11-10' },
        { marketplace: 'flipkart', seller_account: 'second_store', category: 'Kurta', count: 7, today: '2026-11-10' },
        { marketplace: 'flipkart', seller_account: 'default', category: 'Saree', count: 5, today: '2026-11-10' },
        { marketplace: 'meesho', seller_account: 'default', category: 'Kurta', count: 3, today: '2026-11-10' },
        { marketplace: null, seller_account: 'default', category: 'Kurta', count: 2, today: '2026-11-10' },
      ],
    });
    // The null-marketplace group normalizes to flipkart (whose Kurta rule prices it).
    expect(result.rows.map(row => `${row.marketplace}:${row.category}`)).toEqual(['flipkart:Saree', 'meesho:Kurta']);
    expect(hasCommissionRule(card, 'Kurta', '2025-12-31')).toBe(false);
    expect(hasCommissionRuleInRange(card, 'Kurta', '2025-12-01', '2026-02-01')).toBe(true);
    expect(hasCommissionRuleInRange(card, 'Kurta', '2025-01-01', '2025-01-31')).toBe(false);
  });

  it('opens the Payment Check No rule list for the marketplace and account', () => {
    expect(missingRateCardRoute('flipkart', 'default')).toBe('/payments?mp=flipkart&view=issues&status=no_rule');
    expect(missingRateCardRoute('myntra', 'myntra_ej')).toBe('/payments?mp=myntra&account=myntra_ej&view=issues&status=no_rule');
  });

  it('keeps the stored-account exception key, so a saved resolution still hides the item', async () => {
    const gap = { marketplace: 'flipkart', raw_account: null, seller_account: 'default', category: 'Saree', count: 5, today: '2026-11-10' };
    mocks.pool.query.mockImplementation(async (sql, params) => {
      if (/raw_account/.test(sql)) return { rows: [gap, { ...gap, category: 'Dupatta' }] };
      if (/FROM exception_resolutions/.test(sql)) {
        return { rows: [{ exception_key: 'rate:flipkart:null:Saree', status: 'resolved', note: null, resolved_at: null }] };
      }
      return cardQuery(sql, params);
    });
    const app = express();
    app.use((req, res, next) => { req.user = { role: 'viewer' }; next(); });
    app.use('/', exceptionsRouter);
    const server = app.listen(0);
    try {
      const body = await (await fetch(`http://127.0.0.1:${server.address().port}/`)).json();
      const rateItems = body.items.filter(item => item.type === 'missing_rate_card');
      expect(rateItems.map(item => item.key)).toEqual(['rate:flipkart:null:Dupatta']);
      expect(rateItems[0].route).toBe('/payments?mp=flipkart&view=issues&status=no_rule');
    } finally {
      server.close();
    }
    const [sql] = mocks.pool.query.mock.calls.find(([text]) => /raw_account/.test(text));
    expect(sql).toContain('GROUP BY o.marketplace, o.seller_account, o.category');
  });
});
