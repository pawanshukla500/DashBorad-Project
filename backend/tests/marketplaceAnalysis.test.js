import { describe, expect, it } from 'vitest';
import {
  analyzeReport,
  buildActionPlan,
  buildPortfolioOverview,
  detectMapping,
  normalizeHeader,
  prepareStoredRows,
} from '../services/marketplaceAnalysis.js';

function salesRow(date, sku, qty, revenue, extra = {}) {
  return { 'Order Date': date, 'Order Item ID': `${sku}-${date}-${Math.random()}`, 'Seller SKU': sku, Quantity: qty, 'Final Invoice Amount': revenue, ...extra };
}

describe('detectMapping', () => {
  it('matches marketplace headers case/punctuation-insensitively', () => {
    expect(normalizeHeader('  Final_Invoice-Amount (₹) ')).toBe('final invoice amount');
    const mapping = detectMapping(['Order Date', 'order_item_id', 'Seller SKU', 'Qty', 'Final Invoice Amount', 'Return Reason']);
    expect(mapping).toEqual({
      date: 'Order Date',
      order_id: 'order_item_id',
      sku: 'Seller SKU',
      quantity: 'Qty',
      revenue: 'Final Invoice Amount',
      return_reason: 'Return Reason',
    });
  });

  it('never maps one header to two fields and keeps ad sales apart from sales', () => {
    const mapping = detectMapping(['Date', 'SKU', 'Spend', 'Ad Sales', 'Sales', 'Impressions', 'Clicks']);
    expect(mapping.ad_sales).toBe('Ad Sales');
    expect(mapping.revenue).toBe('Sales');
    expect(mapping.ad_spend).toBe('Spend');
    expect(new Set(Object.values(mapping)).size).toBe(Object.values(mapping).length);
  });

  it('does not guess unknown headers', () => {
    expect(detectMapping(['Foo', 'Bar baz'])).toEqual({});
  });
});

describe('prepareStoredRows', () => {
  it('stores text cells, caps length and builds a lower-case search string', () => {
    // SheetJS date cells are local-midnight Dates.
    const [row] = prepareStoredRows([{ SKU: 'EJ1201-16001', Amount: 499, Note: 'x'.repeat(900), Day: new Date(2026, 2, 5) }], ['SKU', 'Amount', 'Note', 'Day']);
    expect(row.rowNo).toBe(1);
    expect(row.data.SKU).toBe('EJ1201-16001');
    expect(row.data.Amount).toBe('499');
    expect(row.data.Note).toHaveLength(500);
    expect(row.data.Day).toBe('2026-03-05');
    expect(row.searchText.startsWith('ej1201-16001 | 499')).toBe(true);
  });
});

describe('analyzeReport — sales', () => {
  const headers = ['Order Date', 'Order Item ID', 'Seller SKU', 'Quantity', 'Final Invoice Amount', 'Returned Units', 'Return Reason'];
  const mapping = detectMapping(headers);

  it('computes totals, ratios and a monthly trend', () => {
    const rows = [
      salesRow('2026-01-10', 'A', 10, 5000, { 'Returned Units': 1 }),
      salesRow('2026-02-10', 'A', 10, 5000, { 'Returned Units': 1 }),
      salesRow('2026-03-10', 'B', 5, '₹2,500', { 'Returned Units': 0 }),
      salesRow('2026-04-10', 'B', 5, 2500, { 'Returned Units': 0 }),
    ];
    const { summary } = analyzeReport({ rows, mapping, reportType: 'sales', marketplace: 'flipkart' });
    expect(summary.totals.revenue).toBe(15000);
    expect(summary.totals.quantity).toBe(30);
    expect(summary.totals.returnsQty).toBe(2);
    expect(summary.ratios.returnRate).toBeCloseTo(2 / 30, 4);
    expect(summary.periodStart).toBe('2026-01-10');
    expect(summary.periodEnd).toBe('2026-04-10');
    expect(summary.granularity).toBe('month');
    expect(summary.trend.map(p => p.period)).toEqual(['2026-01', '2026-02', '2026-03', '2026-04']);
    expect(summary.topSkus[0]).toMatchObject({ sku: 'A', revenue: 10000, quantity: 20, returns: 2 });
  });

  it('flags a high return rate, SKU hotspots and the dominant reason with actions', () => {
    const rows = [];
    for (let i = 0; i < 20; i++) rows.push(salesRow('2026-03-01', 'KURTA-L', 1, 800, { 'Returned Units': i < 9 ? 1 : 0, 'Return Reason': i < 9 ? 'Size too small' : '' }));
    for (let i = 0; i < 20; i++) rows.push(salesRow('2026-03-02', 'DUPATTA', 1, 300, { 'Returned Units': i < 2 ? 1 : 0, 'Return Reason': i < 2 ? 'Damaged' : '' }));
    const { summary, insights, actionPlan } = analyzeReport({ rows, mapping, reportType: 'sales' });
    expect(summary.ratios.returnRate).toBeCloseTo(11 / 40, 4);
    const ids = insights.map(i => i.id);
    expect(ids).toContain('return-rate');
    expect(ids).toContain('return-hotspots');
    expect(ids).toContain('return-reason');
    expect(insights.find(i => i.id === 'return-hotspots').skus).toEqual(['KURTA-L']);
    expect(insights.find(i => i.id === 'return-reason').recommendation).toMatch(/size chart/i);
    expect(actionPlan.now.length).toBeGreaterThan(0);
    // Most severe first.
    const order = { critical: 0, warning: 1, opportunity: 2, info: 3 };
    expect(insights.map(i => order[i.severity])).toEqual([...insights.map(i => order[i.severity])].sort((a, b) => a - b));
  });

  it('compares the last complete period with the one before (ignoring the possibly partial latest)', () => {
    const rows = [
      salesRow('2026-01-15', 'A', 10, 10000),
      salesRow('2026-02-15', 'A', 10, 10000),
      salesRow('2026-03-15', 'A', 6, 6000),
      salesRow('2026-04-02', 'A', 1, 100),
    ];
    const { insights } = analyzeReport({ rows, mapping, reportType: 'sales' });
    const decline = insights.find(i => i.id === 'trend-decline');
    expect(decline).toBeTruthy();
    expect(decline.title).toContain('2026-02 → 2026-03');
  });

  it('flags revenue concentration only when there is a tail', () => {
    const rows = [salesRow('2026-03-01', 'HERO', 1, 9000)];
    for (let i = 0; i < 6; i++) rows.push(salesRow('2026-03-01', `TAIL-${i}`, 1, 100));
    const { insights } = analyzeReport({ rows, mapping, reportType: 'sales' });
    expect(insights.find(i => i.id === 'concentration')?.title).toMatch(/Top 5 SKUs make/);
  });

  it('reports what it could not analyse instead of inventing values', () => {
    const { summary, insights } = analyzeReport({ rows: [{ Foo: 1 }], mapping: {}, reportType: 'sales' });
    expect(summary.ratios.returnRate).toBeNull();
    expect(summary.ratios.feeRate).toBeNull();
    expect(summary.trend).toEqual([]);
    const coverage = insights.find(i => i.id === 'data-coverage');
    expect(coverage.detail).toMatch(/date column/);
    expect(coverage.detail).toMatch(/SKU column/);
    expect(coverage.detail).toMatch(/revenue/);
  });

  it('derives returns from an order status column when there is no returns column', () => {
    const m = detectMapping(['Order Date', 'SKU', 'Quantity', 'Sales', 'Order Status']);
    const rows = [
      { 'Order Date': '2026-03-01', SKU: 'A', Quantity: 1, Sales: 500, 'Order Status': 'Delivered' },
      { 'Order Date': '2026-03-01', SKU: 'A', Quantity: 1, Sales: 500, 'Order Status': 'RTO' },
      { 'Order Date': '2026-03-01', SKU: 'A', Quantity: 1, Sales: 500, 'Order Status': 'Customer Return' },
      { 'Order Date': '2026-03-01', SKU: 'A', Quantity: 1, Sales: 500, 'Order Status': 'Delivered' },
    ];
    const { summary } = analyzeReport({ rows, mapping: m, reportType: 'sales' });
    expect(summary.totals.returnsQty).toBe(2);
    expect(summary.ratios.returnRate).toBe(0.5);
    expect(summary.granularity).toBe('day');
  });
});

describe('analyzeReport — settlement, ads, inventory, returns', () => {
  it('flags fee burden and low realisation from a settlement export', () => {
    const m = detectMapping(['Payment Date', 'Order ID', 'SKU', 'Sale Amount', 'Marketplace Fee', 'Bank Settlement']);
    const rows = [
      { 'Payment Date': '2026-03-01', 'Order ID': 'O1', SKU: 'A', 'Sale Amount': 1000, 'Marketplace Fee': -450, 'Bank Settlement': 550 },
      { 'Payment Date': '2026-03-02', 'Order ID': 'O2', SKU: 'A', 'Sale Amount': 1000, 'Marketplace Fee': -450, 'Bank Settlement': -100 },
    ];
    const { summary, insights } = analyzeReport({ rows, mapping: m, reportType: 'settlement' });
    expect(summary.ratios.feeRate).toBe(0.45);
    expect(summary.totals.negativeSettlementRows).toBe(1);
    const fee = insights.find(i => i.id === 'fee-burden');
    expect(fee.severity).toBe('critical');
    expect(insights.find(i => i.id === 'realisation').detail).toMatch(/1 rows were clawbacks/);
  });

  it('flags high ACoS and names the SKUs burning spend', () => {
    const m = detectMapping(['Date', 'SKU', 'Impressions', 'Clicks', 'Spend', 'Ad Sales']);
    const rows = [
      { Date: '2026-03-01', SKU: 'A', Impressions: 50000, Clicks: 100, Spend: 3000, 'Ad Sales': 4000 },
      { Date: '2026-03-01', SKU: 'B', Impressions: 50000, Clicks: 40, Spend: 2000, 'Ad Sales': 0 },
    ];
    const { summary, insights } = analyzeReport({ rows, mapping: m, reportType: 'ads' });
    expect(summary.ratios.acos).toBe(1.25);
    expect(summary.ratios.ctr).toBeCloseTo(0.0014, 4);
    const acos = insights.find(i => i.id === 'acos');
    expect(acos.severity).toBe('critical');
    expect(acos.detail).toMatch(/B/);
    expect(insights.find(i => i.id === 'ctr')).toBeTruthy();
  });

  it('finds dead stock and stock-out risk in an inventory report', () => {
    const m = detectMapping(['Date', 'SKU', 'Units Sold', 'Sellable Quantity']);
    const rows = [
      { Date: '2026-03-01', SKU: 'SLOW', 'Units Sold': 0, 'Sellable Quantity': 40 },
      { Date: '2026-03-07', SKU: 'FAST', 'Units Sold': 70, 'Sellable Quantity': 5 },
    ];
    const { insights } = analyzeReport({ rows, mapping: m, reportType: 'inventory' });
    expect(insights.find(i => i.id === 'dead-stock').detail).toContain('SLOW');
    expect(insights.find(i => i.id === 'stock-out-risk').detail).toContain('FAST');
  });

  it('treats every row of a returns file as a return and ranks reasons', () => {
    const m = detectMapping(['Return Date', 'SKU', 'Quantity', 'Return Reason']);
    const rows = Array.from({ length: 12 }, (_, i) => ({ 'Return Date': '2026-03-01', SKU: 'A', Quantity: 1, 'Return Reason': i < 8 ? 'Colour different from image' : 'Other' }));
    const { summary, insights } = analyzeReport({ rows, mapping: m, reportType: 'returns' });
    expect(summary.totals.returnsQty).toBe(12);
    expect(summary.ratios.returnRate).toBeNull();
    expect(summary.returnReasons[0]).toEqual({ reason: 'Colour different from image', count: 8 });
    expect(insights.find(i => i.id === 'return-reason').recommendation).toMatch(/images/);
  });
});

describe('buildActionPlan', () => {
  it('groups by horizon, keeps the most severe first and de-duplicates', () => {
    const plan = buildActionPlan([
      { id: 'b', severity: 'warning', title: 'B', actions: [{ step: 'Do X', horizon: 'now' }, { step: 'Do Y', horizon: 'month' }] },
      { id: 'a', severity: 'critical', title: 'A', actions: [{ step: 'Do Z', horizon: 'now' }, { step: 'do x', horizon: 'week' }] },
    ]);
    // "Do X" appears twice; the copy from the more severe insight wins.
    expect(plan.now.map(a => a.step)).toEqual(['Do Z']);
    expect(plan.week.map(a => a.step)).toEqual(['do x']);
    expect(plan.week[0].severity).toBe('critical');
    expect(plan.month.map(a => a.step)).toEqual(['Do Y']);
  });
});

describe('buildPortfolioOverview', () => {
  const report = (id, marketplace, uploaded_at, totals, insights = []) => ({
    id, marketplace, report_type: 'sales', uploaded_at, summary: { totals }, insights,
  });

  it('uses only the latest report per marketplace and type, and compares channels', () => {
    const overview = buildPortfolioOverview([
      report(1, 'myntra', '2026-02-01', { revenue: 1, quantity: 100, returnsQty: 90, fees: 0 }),
      report(2, 'myntra', '2026-03-01', { revenue: 50000, quantity: 100, returnsQty: 40, fees: 20000 }),
      report(3, 'flipkart', '2026-03-01', { revenue: 80000, quantity: 200, returnsQty: 20, fees: 16000 }),
      report(4, 'amazon', '2026-03-01', { revenue: 60000, quantity: 200, returnsQty: 20, fees: 6000 }, [
        { id: 'acos', severity: 'critical', title: 'ACoS', actions: [{ step: 'Pause campaigns', horizon: 'now' }] },
      ]),
    ]);
    expect(overview.marketplaces.map(m => m.marketplace)).toEqual(['flipkart', 'amazon', 'myntra']);
    const myntra = overview.marketplaces.find(m => m.marketplace === 'myntra');
    expect(myntra.returnRate).toBe(0.4);
    expect(myntra.feeRate).toBe(0.4);
    expect(overview.insights.map(i => i.id)).toEqual(expect.arrayContaining(['portfolio-returns-myntra', 'portfolio-fees']));
    expect(overview.actionPlan.now[0].step).toBe('amazon: Pause campaigns');
    expect(overview.reportCount).toBe(4);
  });

  it('handles an empty library', () => {
    expect(buildPortfolioOverview([])).toMatchObject({ marketplaces: [], insights: [], reportCount: 0 });
  });
});

describe('spreadsheet dates', () => {
  it('reads local-midnight Date cells as their calendar day (no UTC shift)', () => {
    const m = detectMapping(['Order Date', 'SKU', 'Quantity', 'Sales']);
    const rows = [{ 'Order Date': new Date(2026, 2, 1), SKU: 'A', Quantity: 1, Sales: 100 }];
    expect(analyzeReport({ rows, mapping: m, reportType: 'sales' }).summary.periodStart).toBe('2026-03-01');
  });

  it('reads day-first text dates from CSVs', () => {
    const m = detectMapping(['Order Date', 'SKU', 'Quantity', 'Sales']);
    const rows = [{ 'Order Date': '01-03-2026', SKU: 'A', Quantity: 1, Sales: 100 }];
    expect(analyzeReport({ rows, mapping: m, reportType: 'sales' }).summary.periodStart).toBe('2026-03-01');
  });
});
