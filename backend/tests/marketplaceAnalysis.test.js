import { describe, expect, it } from 'vitest';
import {
  analyzeReport,
  buildActionPlan,
  buildPortfolioOverview,
  detectMapping,
  normalizeHeader,
  prepareStoredRows,
  storedHeaders,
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

  it('reads day-first text dates from CSVs once a date settles the order', () => {
    const m = detectMapping(['Order Date', 'SKU', 'Quantity', 'Sales']);
    const rows = [
      { 'Order Date': '01-03-2026', SKU: 'A', Quantity: 1, Sales: 100 },
      { 'Order Date': '15-03-2026', SKU: 'A', Quantity: 1, Sales: 100 },
    ];
    const { summary } = analyzeReport({ rows, mapping: m, reportType: 'sales' });
    expect(summary.periodStart).toBe('2026-03-01');
    expect(summary.periodEnd).toBe('2026-03-15');
    expect(summary.dateOrder).toBe('DMY');
  });
});

// ---------------------------------------------------------------------------
// Regression tests for the review findings (numbers in the describe titles).

const iso = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
function daysFrom(start, count) {
  const out = [];
  const t0 = Date.parse(`${start}T00:00:00Z`);
  for (let i = 0; i < count; i++) out.push(new Date(t0 + i * 86_400_000).toISOString().slice(0, 10));
  return out;
}
/** A stored report as the overview reads it, built by the real engine. */
function storedReport(id, marketplace, reportType, uploadedAt, headers, rows, account = 'default') {
  const mapping = detectMapping(headers, reportType);
  const { summary, insights } = analyzeReport({ rows, mapping, reportType, marketplace });
  return { id, marketplace, seller_account: account, report_type: reportType, uploaded_at: uploadedAt, summary, insights };
}

describe('buildPortfolioOverview — latest report by time (#1, #21)', () => {
  const sales = (id, uploaded_at, revenue) => ({
    id, marketplace: 'amazon', seller_account: 'default', report_type: 'sales', uploaded_at,
    summary: { totals: { revenue, quantity: 10, returnsQty: 1 } }, insights: [],
  });

  it('compares pg Date objects numerically, not as weekday-first strings', () => {
    // SQL order: newest first. 'Wed …' > 'Thu …' as strings.
    const overview = buildPortfolioOverview([
      sales(3, new Date('2026-12-03T10:00:00Z'), 300),
      sales(2, new Date('2026-12-02T10:00:00Z'), 200),
      sales(1, new Date('2026-11-26T10:00:00Z'), 100),
    ]);
    const amazon = overview.marketplaces[0];
    expect(amazon.revenue).toBe(300);
    expect(new Date(amazon.latestUpload).toISOString()).toBe('2026-12-03T10:00:00.000Z');
  });

  it('picks the newest regardless of input order and of Date vs ISO string', () => {
    const overview = buildPortfolioOverview([
      sales(1, '2026-12-01T09:00:00.000Z', 100),
      sales(2, new Date('2026-12-07T09:00:00Z'), 700),
      sales(3, '2026-12-05T09:00:00.000Z', 500),
    ]);
    expect(overview.marketplaces[0].revenue).toBe(700);
  });

  it('reports the library size the caller passes (latest-only rows are fewer)', () => {
    const rows = [sales(1, '2026-12-01', 100)];
    expect(buildPortfolioOverview(rows, { totalReports: 42 }).reportCount).toBe(42);
    expect(buildPortfolioOverview(rows).reportCount).toBe(1);
  });
});

describe('buildPortfolioOverview — one source per metric (#2, #29)', () => {
  const salesHeaders = ['Order Date', 'Order Item ID', 'SKU', 'Quantity', 'Final Invoice Amount', 'Order Status'];
  const salesRows = (withStatus = true) => Array.from({ length: 100 }, (_, i) => ({
    'Order Date': iso(2026, 3, (i % 28) + 1), 'Order Item ID': `OI-${i}`, SKU: `S${i % 4}`, Quantity: 1,
    'Final Invoice Amount': 500, 'Order Status': withStatus && i < 20 ? 'RETURNED' : 'DELIVERED',
  }));
  const returnsReport = id => storedReport(id, 'flipkart', 'returns', '2026-04-02',
    ['Return Date', 'SKU', 'Quantity', 'Item Price'],
    Array.from({ length: 20 }, (_, i) => ({ 'Return Date': iso(2026, 3, (i % 28) + 1), SKU: `S${i % 4}`, Quantity: 1, 'Item Price': 500 })));
  const settlementReport = id => storedReport(id, 'flipkart', 'settlement', '2026-04-03',
    ['Settlement Date', 'Order Item ID', 'SKU', 'Sale Amount', 'Commission'],
    Array.from({ length: 100 }, (_, i) => ({ 'Settlement Date': iso(2026, 3, (i % 28) + 1), 'Order Item ID': `OI-${i}`, SKU: `S${i % 4}`, 'Sale Amount': 500, Commission: -100 })));
  const adsReport = id => storedReport(id, 'flipkart', 'ads', '2026-04-04',
    ['Date', 'SKU', 'Spend', 'Ad Sales'],
    Array.from({ length: 50 }, (_, i) => ({ Date: iso(2026, 3, (i % 28) + 1), SKU: `S${i % 4}`, Spend: 10, 'Ad Sales': 40 })));

  it('takes revenue/units/returns from sales, fees from settlement, ads from ads — never their sum', () => {
    const overview = buildPortfolioOverview([
      storedReport(1, 'flipkart', 'sales', '2026-04-01', salesHeaders, salesRows()),
      returnsReport(2), settlementReport(3), adsReport(4),
    ]);
    const fk = overview.marketplaces[0];
    expect(fk.revenue).toBe(50000);
    expect(fk.quantity).toBe(100);
    expect(fk.returnsQty).toBe(20);
    expect(fk.returnRate).toBe(0.2);
    expect(fk.fees).toBe(10000);
    expect(fk.feeRate).toBe(0.2);
    expect(fk.adSpend).toBe(500);
    expect(fk.adSales).toBe(2000);
    expect(fk.acos).toBe(0.25);
    expect(fk.reports).toBe(4);
    expect(fk.sources).toMatchObject({ revenue: ['sales'], units: ['sales'], returns: ['sales'], fees: ['settlement'], ads: ['ads'] });
  });

  it('uses a returns report against sales units only when the sales file has no return data', () => {
    const overview = buildPortfolioOverview([
      storedReport(1, 'flipkart', 'sales', '2026-04-01', salesHeaders.slice(0, 5), salesRows(false)),
      returnsReport(2),
    ]);
    expect(overview.marketplaces[0]).toMatchObject({ returnsQty: 20, returnRate: 0.2, sources: expect.objectContaining({ returns: ['returns'] }) });
  });

  it('gives no return rate (rather than a guessed one) when sales units are unknown', () => {
    const noQty = salesRows(false).map(({ Quantity, ...row }) => row);
    const overview = buildPortfolioOverview([
      storedReport(1, 'flipkart', 'sales', '2026-04-01', ['Order Date', 'Order Item ID', 'SKU', 'Final Invoice Amount'], noQty),
      returnsReport(2),
    ]);
    expect(overview.marketplaces[0]).toMatchObject({ revenue: 50000, quantity: null, returnsQty: null, returnRate: null });
    expect(overview.portfolioReturnRate).toBeNull();
  });

  it('falls back to settlement revenue when there is no sales report', () => {
    const overview = buildPortfolioOverview([settlementReport(3), adsReport(4)]);
    expect(overview.marketplaces[0]).toMatchObject({ revenue: 50000, quantity: null, fees: 10000, feeRate: 0.2, sources: expect.objectContaining({ revenue: ['settlement'] }) });
  });
});

describe('buildPortfolioOverview — seller accounts (#3)', () => {
  const sales = (id, account, uploaded_at, revenue) => ({
    id, marketplace: 'myntra', seller_account: account, report_type: 'sales', uploaded_at,
    summary: { totals: { revenue, quantity: 100, returnsQty: 10 } },
    insights: [{ id: 'x', severity: 'critical', title: 'X', actions: [{ step: `Fix ${account}`, horizon: 'now' }] }],
  });

  it('keeps the latest report of every account and adds the accounts up', () => {
    const overview = buildPortfolioOverview([
      sales(2, 'ej', '2026-03-02', 2_500_000),
      sales(1, 'vb', '2026-03-01', 4_000_000),
    ]);
    expect(overview.marketplaces).toHaveLength(1);
    const myntra = overview.marketplaces[0];
    expect(myntra.revenue).toBe(6_500_000);
    expect(myntra.quantity).toBe(200);
    expect(myntra.returnRate).toBe(0.1);
    expect(myntra.accounts).toEqual(['ej', 'vb']);
    expect(myntra.criticalInsights).toBe(2);
    expect(overview.actionPlan.now.map(a => a.step)).toEqual(expect.arrayContaining(['myntra (vb): Fix vb', 'myntra (ej): Fix ej']));
  });
});

describe('analyzeReport — returns files count Return Qty (#4)', () => {
  it('uses the returned-units column, not one unit per row', () => {
    const m = detectMapping(['SKU', 'Return Qty'], 'returns');
    const { summary } = analyzeReport({ rows: [{ SKU: 'A', 'Return Qty': 3 }, { SKU: 'B', 'Return Qty': 2 }], mapping: m, reportType: 'returns' });
    expect(summary.totals.returnsQty).toBe(5);
    expect(summary.basis).toMatchObject({ returns: 'returns_qty', returnUnit: 'unit' });
  });

  it('counts rows (and says so) only when the file has no count column at all', () => {
    const m = detectMapping(['SKU', 'Return Reason'], 'returns');
    const { summary } = analyzeReport({ rows: [{ SKU: 'A', 'Return Reason': 'Size' }, { SKU: 'B', 'Return Reason': 'Size' }], mapping: m, reportType: 'returns' });
    expect(summary.totals.returnsQty).toBe(2);
    expect(summary.basis).toMatchObject({ returns: 'rows', returnUnit: 'line' });
  });
});

describe('analyzeReport — one day/month order per date column (#5)', () => {
  const m = detectMapping(['Date', 'SKU', 'Quantity', 'Sales']);

  it('reads a whole MM/DD/YYYY month month-first, including days 1-12', () => {
    const rows = Array.from({ length: 31 }, (_, i) => ({ Date: `03/${String(i + 1).padStart(2, '0')}/2026`, SKU: 'A', Quantity: 1, Sales: 100 }));
    const { summary } = analyzeReport({ rows, mapping: m, reportType: 'sales' });
    expect(summary.dateOrder).toBe('MDY');
    expect(summary.periodStart).toBe('2026-03-01');
    expect(summary.periodEnd).toBe('2026-03-31');
    expect(summary.granularity).toBe('day');
    expect(summary.trend).toHaveLength(31);
  });

  it('does not guess when every date is ambiguous, and says so', () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({ Date: `03/${String(i + 1).padStart(2, '0')}/2026`, SKU: 'A', Quantity: 1, Sales: 100 }));
    const { summary, insights } = analyzeReport({ rows, mapping: m, reportType: 'sales' });
    expect(summary.periodStart).toBeNull();
    expect(summary.trend).toEqual([]);
    expect(insights.find(i => i.id === 'data-coverage').detail).toMatch(/day-first or month-first/);
  });

  it('does not read a column that mixes day-first and month-first dates', () => {
    const rows = [
      { Date: '13/03/2026', SKU: 'A', Quantity: 1, Sales: 100 },
      { Date: '03/14/2026', SKU: 'A', Quantity: 1, Sales: 100 },
    ];
    const { summary, insights } = analyzeReport({ rows, mapping: m, reportType: 'sales' });
    expect(summary.periodStart).toBeNull();
    expect(insights.find(i => i.id === 'data-coverage').detail).toMatch(/mix day-first and month-first/);
  });
});

describe('analyzeReport — month and day columns (#6)', () => {
  it('reads "Mar 2026" as the whole month, not the 20th', () => {
    const m = detectMapping(['Month', 'SKU', 'Quantity', 'Sales']);
    const rows = ['Jan 2026', 'Feb 2026', 'Mar 2026'].map(month => ({ Month: month, SKU: 'A', Quantity: 10, Sales: 1000 }));
    const { summary } = analyzeReport({ rows, mapping: m, reportType: 'sales' });
    expect(summary.periodStart).toBe('2026-01-01');
    expect(summary.periodEnd).toBe('2026-03-31');
    expect(summary.granularity).toBe('month');
    expect(summary.trend.map(p => p.period)).toEqual(['2026-01', '2026-02', '2026-03']);
  });

  it('leaves bare numbers in a Month column undated (not Excel serials from 1900)', () => {
    const m = detectMapping(['Month', 'SKU', 'Sales']);
    const rows = [{ Month: 3, SKU: 'A', Sales: 1 }, { Month: '4', SKU: 'A', Sales: 1 }, { Month: 5, SKU: 'A', Sales: 1 }];
    const { summary } = analyzeReport({ rows, mapping: m, reportType: 'sales' });
    expect(summary.periodStart).toBeNull();
    expect(summary.datedRows).toBe(0);
  });
});

describe('date column follows the report type (#7)', () => {
  it('detectMapping prefers Return Date in returns files and Settlement Date in settlement files', () => {
    expect(detectMapping(['Order Date', 'Return Date', 'SKU', 'Quantity', 'Return Reason'], 'returns').date).toBe('Return Date');
    expect(detectMapping(['Order Date', 'Settlement Date', 'Sale Amount'], 'settlement').date).toBe('Settlement Date');
    expect(detectMapping(['Order Date', 'Return Date', 'SKU'], 'sales').date).toBe('Order Date');
  });

  it('analyzeReport dates a returns file by its return date even with a type-less mapping', () => {
    const headers = ['Order Date', 'Return Date', 'SKU', 'Quantity', 'Return Reason'];
    const rows = [
      { 'Order Date': '2026-10-15', 'Return Date': '2026-12-02', SKU: 'A', Quantity: 1, 'Return Reason': 'Size' },
      { 'Order Date': '2026-11-10', 'Return Date': '2026-12-05', SKU: 'A', Quantity: 1, 'Return Reason': 'Size' },
    ];
    const { summary } = analyzeReport({ rows, mapping: detectMapping(headers), reportType: 'returns' });
    expect(summary.dateColumn).toBe('Return Date');
    expect(summary.periodStart).toBe('2026-12-02');
    expect(summary.periodEnd).toBe('2026-12-05');
  });
});

describe('trend compares complete periods only (#8)', () => {
  const m = detectMapping(['Order Date', 'SKU', 'Quantity', 'Sales']);

  it('does not read a partial first month as growth', () => {
    const rows = daysFrom('2026-01-20', 71).map(date => ({ 'Order Date': date, SKU: 'A', Quantity: 1, Sales: 100 }));
    const { summary, insights } = analyzeReport({ rows, mapping: m, reportType: 'sales' });
    expect(summary.granularity).toBe('month');
    expect(insights.some(i => i.id === 'trend-growth' || i.id === 'trend-decline')).toBe(false);
  });

  it('compares weeks, not single days, in short files', () => {
    // Mon 2026-03-02 … Sun 2026-04-05: weekends sell 3×, every week is the same.
    const rows = daysFrom('2026-03-02', 35).map(date => {
      const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
      return { 'Order Date': date, SKU: 'A', Quantity: 1, Sales: weekday === 0 || weekday === 6 ? 300 : 100 };
    });
    const { summary, insights } = analyzeReport({ rows, mapping: m, reportType: 'sales' });
    expect(summary.granularity).toBe('day');
    expect(insights.some(i => i.id === 'trend-growth' || i.id === 'trend-decline')).toBe(false);
  });

  it('flags a real week-over-week decline', () => {
    const rows = daysFrom('2026-03-01', 22).map((date, i) => ({ 'Order Date': date, SKU: 'A', Quantity: 1, Sales: i < 14 ? 100 : i < 21 ? 50 : 5 }));
    const decline = analyzeReport({ rows, mapping: m, reportType: 'sales' }).insights.find(i => i.id === 'trend-decline');
    expect(decline.title).toBe('Revenue fell 50% (2026-03-08 – 2026-03-14 → 2026-03-15 – 2026-03-21)');
  });
});

describe('fees and refunds stay signed (#9)', () => {
  it('nets a fee reversal instead of adding it as another fee', () => {
    const m = detectMapping(['Settlement Date', 'Order ID', 'SKU', 'Sale Amount', 'Commission'], 'settlement');
    const rows = [
      { 'Settlement Date': '2026-03-01', 'Order ID': 'O1', SKU: 'A', 'Sale Amount': 1000, Commission: -200 },
      { 'Settlement Date': '2026-03-05', 'Order ID': 'O1', SKU: 'A', 'Sale Amount': -1000, Commission: 200 },
      { 'Settlement Date': '2026-03-06', 'Order ID': 'O2', SKU: 'A', 'Sale Amount': 1000, Commission: -200 },
    ];
    const { summary, insights } = analyzeReport({ rows, mapping: m, reportType: 'settlement' });
    expect(summary.totals.revenue).toBe(1000);
    expect(summary.totals.fees).toBe(200);
    expect(summary.ratios.feeRate).toBe(0.2);
    expect(insights.find(i => i.id === 'fee-burden')).toBeUndefined();
  });

  it('reads fees exported as positive charges the same way', () => {
    const m = detectMapping(['SKU', 'Sale Amount', 'Commission']);
    const rows = [{ SKU: 'A', 'Sale Amount': 1000, Commission: 200 }, { SKU: 'A', 'Sale Amount': -1000, Commission: -200 }, { SKU: 'A', 'Sale Amount': 1000, Commission: 200 }];
    expect(analyzeReport({ rows, mapping: m, reportType: 'sales' }).summary.totals.fees).toBe(200);
  });

  it('nets refund reversals too', () => {
    const m = detectMapping(['SKU', 'Sale Amount', 'Refund Amount']);
    const rows = [{ SKU: 'A', 'Sale Amount': 1000, 'Refund Amount': -300 }, { SKU: 'A', 'Sale Amount': 1000, 'Refund Amount': 100 }];
    const { summary } = analyzeReport({ rows, mapping: m, reportType: 'sales' });
    expect(summary.totals.refund).toBe(200);
    expect(summary.topSkus[0].refund).toBe(200);
  });
});

describe('cancellations are not returns (#10)', () => {
  const m = detectMapping(['Order Date', 'SKU', 'Quantity', 'Sales', 'Order Status']);
  const row = status => ({ 'Order Date': '2026-03-01', SKU: 'A', Quantity: 1, Sales: 100, 'Order Status': status });

  it('leaves cancelled units out of both sides of the return rate', () => {
    const rows = [
      ...Array.from({ length: 15 }, () => row('CANCELLED')),
      ...Array.from({ length: 10 }, () => row('RETURNED')),
      ...Array.from({ length: 75 }, () => row('DELIVERED')),
    ];
    const { summary, insights } = analyzeReport({ rows, mapping: m, reportType: 'sales' });
    expect(summary.totals).toMatchObject({ quantity: 100, returnsQty: 10, returnBase: 85, cancelledQty: 15 });
    expect(summary.ratios.returnRate).toBeCloseTo(10 / 85, 4);
    expect(summary.ratios.cancellationRate).toBe(0.15);
    expect(insights.find(i => i.id === 'return-rate')).toBeUndefined();
  });

  it('keeps "Return Cancelled" / "Return Rejected" as sales', () => {
    const rows = [row('Delivered'), row('RETURN_CANCELLED'), row('Return Rejected'), row('RTO')];
    const { summary } = analyzeReport({ rows, mapping: m, reportType: 'sales' });
    expect(summary.totals.returnsQty).toBe(1);
    expect(summary.ratios.returnRate).toBe(0.25);
  });
});

describe('refund value is not a unit return rate (#11)', () => {
  it('reports a refund rate in its own words', () => {
    const m = detectMapping(['SKU', 'Sale Amount', 'Refund Amount']);
    const rows = Array.from({ length: 10 }, (_, i) => ({ SKU: `S${i}`, 'Sale Amount': 100, 'Refund Amount': i < 3 ? 100 : 0 }));
    const { summary, insights } = analyzeReport({ rows, mapping: m, reportType: 'sales' });
    expect(summary.ratios.returnRate).toBeNull();
    expect(summary.ratios.refundRate).toBe(0.3);
    expect(insights.find(i => i.id === 'return-rate')).toBeUndefined();
    const refund = insights.find(i => i.id === 'refund-rate');
    expect(refund.severity).toBe('critical');
    expect(refund.detail).toMatch(/value ratio/);
    expect(refund.detail).not.toMatch(/units came back/);
  });
});

describe('stock cover needs a dated span; stock is the latest snapshot (#12)', () => {
  it('skips stock-out risk when the file has no date range, and says so', () => {
    const m = detectMapping(['SKU', 'Units Sold', 'Available']);
    const rows = ['A', 'B', 'C'].map(sku => ({ SKU: sku, 'Units Sold': 30, Available: 100 }));
    const { insights } = analyzeReport({ rows, mapping: m, reportType: 'inventory' });
    expect(insights.find(i => i.id === 'stock-out-risk')).toBeUndefined();
    expect(insights.find(i => i.id === 'data-coverage').detail).toMatch(/Stock-out risk needs/);
  });

  it('takes the latest dated snapshot per SKU instead of adding snapshots up', () => {
    const m = detectMapping(['Date', 'SKU', 'Units Sold', 'Sellable Quantity']);
    const rows = [
      { Date: '2026-03-01', SKU: 'A', 'Units Sold': 10, 'Sellable Quantity': 100 },
      { Date: '2026-03-07', SKU: 'A', 'Units Sold': 10, 'Sellable Quantity': 90 },
    ];
    const { summary } = analyzeReport({ rows, mapping: m, reportType: 'inventory' });
    expect(summary.totals.stock).toBe(90);
    expect(summary.topSkus[0].stock).toBe(90);
  });
});

describe('no quantity column means no unit totals (#13)', () => {
  it('reads Amazon "Units Ordered"', () => {
    const m = detectMapping(['SKU', 'Units Ordered', 'Ordered Product Sales']);
    const rows = [{ SKU: 'A', 'Units Ordered': 500, 'Ordered Product Sales': 50000 }, { SKU: 'B', 'Units Ordered': 300, 'Ordered Product Sales': 30000 }];
    const { summary } = analyzeReport({ rows, mapping: m, reportType: 'traffic' });
    expect(summary.mappedFields).toContain('quantity');
    expect(summary.totals.quantity).toBe(800);
    expect(detectMapping(['quantity-purchased']).quantity).toBe('quantity-purchased');
  });

  it('leaves units null (not a row count) and says what is missing', () => {
    const m = detectMapping(['Order Date', 'SKU', 'Sales']);
    const rows = ['A', 'B', 'C'].map(sku => ({ 'Order Date': '2026-03-01', SKU: sku, Sales: 100 }));
    const { summary, insights } = analyzeReport({ rows, mapping: m, reportType: 'sales' });
    expect(summary.totals.quantity).toBeNull();
    expect(summary.basis.units).toBeNull();
    expect(summary.topSkus.every(s => s.quantity === null)).toBe(true);
    expect(summary.trend[0].quantity).toBeNull();
    expect(insights.find(i => i.id === 'data-coverage').detail).toMatch(/units\/quantity column/);
  });

  it('measures status returns in order lines when there is no quantity column', () => {
    const m = detectMapping(['SKU', 'Sales', 'Order Status']);
    const rows = Array.from({ length: 10 }, (_, i) => ({ SKU: 'A', Sales: 100, 'Order Status': i < 3 ? 'Returned' : 'Delivered' }));
    const { summary, insights } = analyzeReport({ rows, mapping: m, reportType: 'sales' });
    expect(summary.ratios.returnRate).toBe(0.3);
    expect(summary.basis.returnUnit).toBe('line');
    expect(insights.find(i => i.id === 'return-rate').detail).toMatch(/order lines/);
  });
});

describe('ad spend with no attributed sales (#14)', () => {
  const m = detectMapping(['Date', 'SKU', 'Ad Spend', 'Ad Sales']);
  const rows = ['A', 'B', 'C'].map(sku => ({ Date: '2026-03-01', SKU: sku, 'Ad Spend': 20000, 'Ad Sales': 0 }));

  it('raises a critical insight naming the SKUs', () => {
    const { summary, insights } = analyzeReport({ rows, mapping: m, reportType: 'ads' });
    expect(summary.ratios.acos).toBeNull();
    const noSales = insights.find(i => i.id === 'ads-no-sales');
    expect(noSales.severity).toBe('critical');
    expect(noSales.title).toMatch(/₹60,000/);
    expect(noSales.skus).toEqual(['A', 'B', 'C']);
  });

  it('flags the marketplace in the portfolio too', () => {
    const overview = buildPortfolioOverview([storedReport(1, 'amazon', 'ads', '2026-03-02', ['Date', 'SKU', 'Ad Spend', 'Ad Sales'], rows)]);
    expect(overview.marketplaces[0]).toMatchObject({ adSpend: 60000, acos: null, adsWithoutSales: true });
    expect(overview.insights.map(i => i.id)).toContain('portfolio-ads-no-sales-amazon');
  });
});

describe('revenue rules do not run on returns files (#15)', () => {
  it('reports rising returns as returns, not as revenue growth', () => {
    const m = detectMapping(['Return Date', 'SKU', 'Quantity', 'Item Price'], 'returns');
    const rows = [];
    const sku = i => (i % 10 < 8 ? 'HERO' : `S${i % 6}`);
    // February: 100 returns; March: 130; one return on 5 April (the partial latest month; > 62 days, so monthly).
    daysFrom('2026-02-01', 28).forEach((date, d) => { for (let k = 0; k < (d < 16 ? 4 : 3); k++) rows.push({ 'Return Date': date, SKU: sku(rows.length), Quantity: 1, 'Item Price': 800 }); });
    daysFrom('2026-03-01', 31).forEach((date, d) => { for (let k = 0; k < (d < 6 ? 5 : 4); k++) rows.push({ 'Return Date': date, SKU: sku(rows.length), Quantity: 1, 'Item Price': 800 }); });
    rows.push({ 'Return Date': '2026-04-05', SKU: 'HERO', Quantity: 1, 'Item Price': 800 });
    const { insights } = analyzeReport({ rows, mapping: m, reportType: 'returns' });
    const ids = insights.map(i => i.id);
    expect(ids).not.toContain('trend-growth');
    expect(ids).not.toContain('concentration');
    expect(insights.find(i => i.id === 'returns-trend').title).toBe('Returns rose 30% (2026-02 → 2026-03)');
  });
});

describe('NUL characters never reach storage (#18)', () => {
  it('strips U+0000 from cells, header names and search text', () => {
    const [row] = prepareStoredRows([{ SKU: 'SK\u0000U1', 'Note\u0000': 'a\u0000b' }], ['SKU', 'Note\u0000']);
    expect(JSON.stringify(row)).not.toContain('\\u0000');
    expect(row.data).toEqual({ SKU: 'SKU1', Note: 'ab' });
    expect(row.searchText).toBe('sku1 | ab');
  });

  it('never leaves half an emoji at the cell cap (invalid in JSONB)', () => {
    const [row] = prepareStoredRows([{ Title: `${'x'.repeat(499)}😀` }], ['Title']);
    expect(/[\ud800-\udbff]$/.test(row.data.Title)).toBe(false);
    expect(row.data.Title).toHaveLength(499);
  });

  it('maps a NUL-bearing header by its clean name and still reads its values', () => {
    const mapping = detectMapping(['SKU\u0000', 'Quantity', 'Sales']);
    expect(mapping.sku).toBe('SKU');
    const { summary } = analyzeReport({ rows: [{ 'SKU\u0000': 'A\u0000', Quantity: 2, Sales: 100 }], mapping, reportType: 'sales' });
    expect(summary.topSkus[0]).toMatchObject({ sku: 'A', quantity: 2 });
    expect(JSON.stringify(summary)).not.toContain('\\u0000');
  });

  // JSON.stringify writes a NUL as \u0000 and a lone surrogate as \udXXX;
  // PostgreSQL rejects both in JSONB (22P05), failing the whole import.
  const UNSAFE_JSON = /\\u0000|\\ud[89a-f][0-9a-f]{2}/i;

  it('gives the header list to store: clean, de-duplicated, the keys of every stored row', () => {
    const headers = ['SKU', 'Note\u0000', 'Note', 'Ti\ud800tle'];
    const names = storedHeaders(headers);
    expect(names).toEqual(['SKU', 'Note', 'Title']);
    expect(JSON.stringify(names)).not.toMatch(UNSAFE_JSON);
    const [row] = prepareStoredRows([{ SKU: 'A', 'Note\u0000': 'n', Note: 'm', 'Ti\ud800tle': 't' }], headers);
    expect(Object.keys(row.data)).toEqual(names);
  });

  it('keeps date samples quoted in the data-coverage note clean (round 2 regression)', () => {
    const m = detectMapping(['Date', 'SKU', 'Quantity', 'Sales']);
    for (const date of ['03/04/2026 \u0000', '03/04/2026 \ud800', '03/04/2026 x\udfff']) {
      const rows = [{ Date: date, SKU: 'A', Quantity: 1, Sales: 100 }, { Date: '05/06/2026', SKU: 'A', Quantity: 1, Sales: 100 }];
      const out = analyzeReport({ rows, mapping: m, reportType: 'sales' });
      expect(JSON.stringify(out)).not.toMatch(UNSAFE_JSON);
      expect(out.insights.find(i => i.id === 'data-coverage').detail).toMatch(/such as 03\/04\/2026/);
    }
    const mixed = [
      { Date: '13/03/2026 \ud800', SKU: 'A', Quantity: 1, Sales: 100 },
      { Date: '03/14/2026 \u0000', SKU: 'A', Quantity: 1, Sales: 100 },
    ];
    const out = analyzeReport({ rows: mixed, mapping: m, reportType: 'sales' });
    expect(JSON.stringify(out)).not.toMatch(UNSAFE_JSON);
    expect(out.insights.find(i => i.id === 'data-coverage').detail).toMatch(/\(13\/03\/2026 and 03\/14\/2026\)/);
  });

  it('quotes only a short excerpt of a date cell with a long suffix', () => {
    const m = detectMapping(['Date', 'SKU', 'Quantity', 'Sales']);
    const rows = [{ Date: `03/04/2026 ${'x'.repeat(600)}`, SKU: 'A', Quantity: 1, Sales: 100 }];
    const detail = analyzeReport({ rows, mapping: m, reportType: 'sales' }).insights.find(i => i.id === 'data-coverage').detail;
    expect(detail).toContain('03/04/2026 xxx');
    expect(detail).toContain('…');
    expect(detail).not.toContain('x'.repeat(100));
  });

  it('reads a date with a stray NUL as the stored row shows it', () => {
    const m = detectMapping(['Date', 'SKU', 'Quantity', 'Sales']);
    const rows = [{ Date: '13/03/2026\u0000', SKU: 'A', Quantity: 1, Sales: 100 }, { Date: '03/04/2026', SKU: 'A', Quantity: 1, Sales: 100 }];
    const { summary } = analyzeReport({ rows, mapping: m, reportType: 'sales' });
    expect(prepareStoredRows(rows, ['Date', 'SKU', 'Quantity', 'Sales'])[0].data.Date).toBe('13/03/2026');
    expect(summary).toMatchObject({ dateOrder: 'DMY', periodStart: '2026-03-13', periodEnd: '2026-04-03' });
  });

  it('cleans a caller-built mapping before the summary is stored', () => {
    const mapping = { date: 'Da\u0000te', sku: 'SKU' };
    const out = analyzeReport({ rows: [{ 'Da\u0000te': '2026-03-01', SKU: 'A' }], mapping, reportType: 'sales' });
    expect(out.summary.dateColumn).toBe('Date');
    expect(out.summary.periodStart).toBe('2026-03-01');
    expect(JSON.stringify(out)).not.toMatch(UNSAFE_JSON);
  });
});

describe('buildPortfolioOverview — ACoS and fee rate across accounts and reports', () => {
  const adsRows = (spend, adSales) => Array.from({ length: 10 }, (_, i) => ({
    Date: iso(2026, 3, i + 1), SKU: `S${i % 2}`, Spend: spend / 10, ...(adSales == null ? {} : { 'Ad Sales': adSales / 10 }),
  }));
  const ads = (id, account, spend, adSales) => storedReport(id, 'amazon', 'ads', '2026-04-01',
    adSales == null ? ['Date', 'SKU', 'Spend'] : ['Date', 'SKU', 'Spend', 'Ad Sales'], adsRows(spend, adSales), account);

  it('leaves spend of an account without an ad-sales column out of ACoS', () => {
    const amazon = buildPortfolioOverview([ads(1, 'a', 100, 1000), ads(2, 'b', 900, null)]).marketplaces[0];
    expect(amazon).toMatchObject({ adSpend: 1000, adSales: 1000, acos: 0.1, adsWithoutSales: false });
  });

  it('flags an account whose spend converted nothing even when another account sold', () => {
    const overview = buildPortfolioOverview([ads(1, 'a', 100, 0), ads(2, 'b', 50, 500)]);
    expect(overview.marketplaces[0]).toMatchObject({ adSpend: 150, adSales: 500, acos: 0.3, adsWithoutSales: true });
    expect(overview.insights.find(i => i.id === 'portfolio-ads-no-sales-amazon').title).toBe('amazon spent ₹100 on ads with no attributed sales');
  });

  it('takes fees and fee rate from one report: sales, when settlement has fees but no revenue', () => {
    const settlement = storedReport(1, 'flipkart', 'settlement', '2026-04-02',
      ['Settlement Date', 'Order Item ID', 'SKU', 'Commission', 'Net Payout'],
      Array.from({ length: 100 }, (_, i) => ({ 'Settlement Date': iso(2026, 3, (i % 28) + 1), 'Order Item ID': `OI-${i}`, SKU: 'A', Commission: -20, 'Net Payout': 80 })));
    const sales = storedReport(2, 'flipkart', 'sales', '2026-04-01',
      ['Order Date', 'Order Item ID', 'SKU', 'Quantity', 'Final Invoice Amount', 'Commission'],
      Array.from({ length: 100 }, (_, i) => ({ 'Order Date': iso(2026, 3, (i % 28) + 1), 'Order Item ID': `OI-${i}`, SKU: 'A', Quantity: 1, 'Final Invoice Amount': 100, Commission: 15 })));
    const fk = buildPortfolioOverview([settlement, sales]).marketplaces[0];
    expect(fk).toMatchObject({ revenue: 10000, fees: 1500, feeRate: 0.15 });
    expect(fk.sources.fees).toEqual(['sales']);
    // Without a sales report the settlement fees still show, with no rate.
    expect(buildPortfolioOverview([settlement]).marketplaces[0]).toMatchObject({ fees: 2000, feeRate: null, sources: expect.objectContaining({ fees: ['settlement'] }) });
  });
});

describe('search text keeps the key fields of wide rows (#34)', () => {
  it('puts order ID, SKU and state first so long cells cannot push them out', () => {
    const headers = [];
    const source = {};
    for (let i = 0; i < 60; i++) {
      headers.push(`Col ${i}`);
      source[`Col ${i}`] = `long text ${i} `.repeat(30);
    }
    headers.push('Seller SKU', 'Order ID', 'Delivery State');
    Object.assign(source, { 'Seller SKU': 'SKU-NEEDLE', 'Order ID': 'OD-123', 'Delivery State': 'Kerala' });
    const [row] = prepareStoredRows([source], headers);
    expect(row.searchText.startsWith('od-123 | sku-needle | kerala')).toBe(true);
    expect(row.data['Col 59']).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// Round 3 engine findings (numbers in the describe titles).

const coverageOf = insights => insights.find(i => i.id === 'data-coverage')?.detail ?? '';

describe('Myntra 1970 placeholder dates mean no date (round 3 #1)', () => {
  const headers = ['order_created_date', 'return_created_date', 'order_rto_date', 'sku_id', 'return_type', 'return_reason'];
  const ret = (returnDate, extra = {}) => ({
    order_created_date: '2026-02-20 10:00:00', return_created_date: returnDate, order_rto_date: '',
    sku_id: 'A', return_type: 'Return', return_reason: 'Size', ...extra,
  });

  it('leaves placeholder rows out of the period and trend, and says so', () => {
    const rows = [
      ...daysFrom('2026-03-01', 31).map(date => ret(`${date} 10:00:00`)),
      ...daysFrom('2026-04-01', 5).map(date => ret(`${date} 10:00:00`)),
      ...Array.from({ length: 6 }, () => ret('1970-01-01 05:30:00', { sku_id: 'B', return_type: 'RTO', return_reason: '', order_rto_date: '2026-03-25 10:00:00' })),
    ];
    const { summary, insights } = analyzeReport({ rows, mapping: detectMapping(headers, 'returns'), reportType: 'returns' });
    expect(summary.dateColumn).toBe('return_created_date');
    expect(summary).toMatchObject({ periodStart: '2026-03-01', periodEnd: '2026-04-05', datedRows: 36 });
    expect(summary.trend.some(p => p.period.startsWith('1970'))).toBe(false);
    expect(insights.find(i => i.id === 'returns-trend')).toBeUndefined();
    // Still returns: only their date is unknown.
    expect(summary.totals.returnsQty).toBe(42);
    expect(coverageOf(insights)).toMatch(/6 rows have the 1-Jan-1970 placeholder in "return_created_date"/);
  });

  it('treats an epoch Date cell and 1970-01-05 as placeholders, 1970-01-06 as a date', () => {
    const m = detectMapping(['Order Date', 'SKU', 'Quantity', 'Sales']);
    const row = date => ({ 'Order Date': date, SKU: 'A', Quantity: 1, Sales: 100 });
    const { summary } = analyzeReport({ rows: [row(new Date(1970, 0, 1)), row('1970-01-05'), row('2026-03-01')], mapping: m, reportType: 'sales' });
    expect(summary).toMatchObject({ periodStart: '2026-03-01', datedRows: 1 });
    expect(analyzeReport({ rows: [row('1970-01-06')], mapping: m, reportType: 'sales' }).summary.periodStart).toBe('1970-01-06');
  });
});

describe('cancelled or rejected return requests are not returns (round 3 #2)', () => {
  const headers = ['Return Date', 'Order Item ID', 'SKU', 'Quantity', 'Return Status', 'Return Reason'];
  // 20 Flipkart "return_cancelled", 5 Amazon Flex "Cancelled pick-up", 75 completed.
  const returnRows = Array.from({ length: 100 }, (_, i) => ({
    'Return Date': iso(2026, 3, (i % 28) + 1), 'Order Item ID': `OI-${i}`, SKU: `S${i % 4}`, Quantity: 1,
    'Return Status': i < 20 ? 'return_cancelled' : i < 25 ? 'Cancelled pick-up' : 'completed',
    'Return Reason': i < 25 ? 'Changed my mind' : `Reason ${i % 5}`,
  }));

  it('counts them out of returned units, SKUs and reasons, and records how many', () => {
    const { summary, insights } = analyzeReport({ rows: returnRows, mapping: detectMapping(headers, 'returns'), reportType: 'returns' });
    expect(summary.totals).toMatchObject({ returnsQty: 75, withdrawnReturns: 25 });
    expect(summary.returnReasons.map(r => r.reason)).not.toContain('Changed my mind');
    expect(summary.topSkus.reduce((sum, s) => sum + s.returns, 0)).toBe(75);
    expect(coverageOf(insights)).toMatch(/25 rows are cancelled or rejected return requests/);
  });

  it('keeps them out of the portfolio return rate', () => {
    const sales = storedReport(1, 'flipkart', 'sales', '2026-04-01',
      ['Order Date', 'Order ID', 'SKU', 'Quantity', 'Final Invoice Amount', 'Order Status'],
      Array.from({ length: 1000 }, (_, i) => ({ 'Order Date': iso(2026, 3, (i % 28) + 1), 'Order ID': `O-${i}`, SKU: `S${i % 4}`, Quantity: 1, 'Final Invoice Amount': 500, 'Order Status': 'Delivered' })));
    const overview = buildPortfolioOverview([sales, storedReport(2, 'flipkart', 'returns', '2026-04-02', headers, returnRows)]);
    expect(overview.marketplaces[0]).toMatchObject({ returnsQty: 75, returnBase: 1000, returnRate: 0.075 });
  });

  it('reads the return status, not the original order status, in a returns file', () => {
    const both = ['Return Date', 'SKU', 'Quantity', 'Order Status', 'Return Status'];
    expect(detectMapping(both, 'returns').status).toBe('Return Status');
    expect(detectMapping(both, 'sales').status).toBe('Order Status');
    // RTO rows: the order was cancelled, the goods did come back.
    const rows = Array.from({ length: 4 }, () => ({ 'Return Date': '2026-03-01', SKU: 'A', Quantity: 1, 'Order Status': 'Cancelled', 'Return Status': 'Completed' }));
    expect(analyzeReport({ rows, mapping: detectMapping(both, 'returns'), reportType: 'returns' }).summary.totals.returnsQty).toBe(4);
  });

  it('keeps a "Cancelled" order status as a return when the file has no return status (round 3 verify)', () => {
    for (const statusHeader of ['Order Status', 'Item Status', 'Status']) {
      const headers = ['Return Date', 'SKU', 'Quantity', statusHeader];
      const row = status => ({ 'Return Date': '2026-03-01', SKU: 'A', Quantity: 1, [statusHeader]: status });
      // RTO / cancelled before dispatch: the goods came back. "Return Cancelled" names the return itself.
      const { totals } = analyzeReport({
        rows: [row('Cancelled'), row('RTO Delivered'), row('Return Cancelled')],
        mapping: detectMapping(headers, 'returns'), reportType: 'returns',
      }).summary;
      expect(totals).toMatchObject({ returnsQty: 2, withdrawnReturns: 1 });
    }
  });

  it('does not tell a fully recognised file to rename a column (round 3 verify)', () => {
    const coverage = analyzeReport({ rows: returnRows, mapping: detectMapping(headers, 'returns'), reportType: 'returns' })
      .insights.find(i => i.id === 'data-coverage');
    expect(coverage.title).toBe('How this file was read');
    expect(coverage.recommendation).not.toMatch(/Rename/);
    const missingSku = analyzeReport({ rows: [{ Foo: 1 }], mapping: {}, reportType: 'sales' }).insights.find(i => i.id === 'data-coverage');
    expect(missingSku).toMatchObject({ title: 'Some analysis was skipped', recommendation: expect.stringMatching(/^Rename the column/) });
  });
});

describe('"M/D/YYYY, h:mm:ss AM" dates are settled per column (round 3 #3)', () => {
  const m = detectMapping(['Order Date', 'SKU', 'Quantity', 'Sales']);
  const usTime = date => {
    const [y, mo, d] = date.split('-').map(Number);
    return `${mo}/${d}/${y}, 9:15:00 AM`;
  };

  it('reads a comma-time MM/DD column month-first, including days 1-12', () => {
    const rows = [...daysFrom('2026-02-01', 28), ...daysFrom('2026-03-01', 31)].map(date => ({ 'Order Date': usTime(date), SKU: 'A', Quantity: 1, Sales: 100 }));
    const { summary } = analyzeReport({ rows, mapping: m, reportType: 'sales' });
    expect(summary).toMatchObject({ dateOrder: 'MDY', periodStart: '2026-02-01', periodEnd: '2026-03-31', granularity: 'day' });
    expect(summary.trend).toHaveLength(59);
    expect(summary.trend.every(p => p.revenue === 100)).toBe(true);
  });

  it('does not guess when every comma-time date is ambiguous, and says so', () => {
    const rows = daysFrom('2026-03-01', 12).map(date => ({ 'Order Date': usTime(date), SKU: 'A', Quantity: 1, Sales: 100 }));
    const { summary, insights } = analyzeReport({ rows, mapping: m, reportType: 'sales' });
    expect(summary.periodStart).toBeNull();
    expect(coverageOf(insights)).toMatch(/such as 3\/1\/2026, 9:15:00 AM could be day-first or month-first/);
  });
});

describe('orders are counted on an order-level ID (round 3 #5)', () => {
  const lines = (headers, row) => {
    const rows = [];
    for (let o = 0; o < 10; o++) for (let l = 0; l < 3; l++) rows.push(row(o, l));
    return analyzeReport({ rows, mapping: detectMapping(headers, 'sales'), reportType: 'sales' });
  };

  it('uses "order_id" over "order_line_id" for the order count and order value', () => {
    const headers = ['order_id', 'order_line_id', 'SKU', 'Sale Amount'];
    expect(detectMapping(headers).order_id).toBe('order_id');
    const { summary, insights } = lines(headers, (o, l) => ({ order_id: `O${o}`, order_line_id: `O${o}-${l}`, SKU: `S${l}`, 'Sale Amount': 100 }));
    expect(summary.totals.orders).toBe(10);
    expect(summary.ratios.avgOrderValue).toBe(300);
    expect(coverageOf(insights)).not.toMatch(/order lines/);
  });

  it('gives no order count when the file has only a line ID, and says why', () => {
    const { summary, insights } = lines(['Order Item ID', 'SKU', 'Sale Amount'], (o, l) => ({ 'Order Item ID': `O${o}-${l}`, SKU: `S${l}`, 'Sale Amount': 100 }));
    expect(summary.mappedFields).toContain('order_id');
    expect(summary.totals.orders).toBeNull();
    expect(summary.ratios.avgOrderValue).toBeNull();
    expect(coverageOf(insights)).toMatch(/"Order Item ID" numbers order lines, not orders, so the order count and average order value were not computed/);
  });
});

describe('the monthly trend never skips a month with no rows (round 3 #6)', () => {
  const m = detectMapping(['Order Date', 'SKU', 'Quantity', 'Sales']);
  const rowsFor = (start, n, sales) => daysFrom(start, n).map(date => ({ 'Order Date': date, SKU: 'A', Quantity: 1, Sales: sales }));

  it('does not compare the two months before an empty one, and says why', () => {
    const rows = [...rowsFor('2026-01-01', 31, 100), ...rowsFor('2026-02-01', 28, 150), ...rowsFor('2026-04-01', 10, 100)];
    const { summary, insights } = analyzeReport({ rows, mapping: m, reportType: 'sales' });
    expect(summary.granularity).toBe('month');
    expect(insights.some(i => i.id === 'trend-growth' || i.id === 'trend-decline')).toBe(false);
    expect(coverageOf(insights)).toMatch(/No rows are dated in 2026-03, so the two latest complete months were not compared/);
  });

  it('still compares the two calendar months before the latest', () => {
    const rows = [...rowsFor('2026-01-01', 31, 100), ...rowsFor('2026-02-01', 28, 100), ...rowsFor('2026-03-01', 31, 200), ...rowsFor('2026-04-01', 10, 100)];
    const growth = analyzeReport({ rows, mapping: m, reportType: 'sales' }).insights.find(i => i.id === 'trend-growth');
    expect(growth.title).toBe('Revenue grew 121% (2026-02 → 2026-03)');
  });
});

describe('the refund-rate note names what the file lacks (round 3 #7)', () => {
  const refundDetail = (headers, row) => {
    const rows = Array.from({ length: 10 }, (_, i) => row(i));
    return analyzeReport({ rows, mapping: detectMapping(headers), reportType: 'sales' }).insights.find(i => i.id === 'refund-rate').detail;
  };

  it('says there is no units-sold column when returned units exist', () => {
    const detail = refundDetail(['SKU', 'Sale Amount', 'Refund Amount', 'Returned Units'],
      i => ({ SKU: `S${i}`, 'Sale Amount': 100, 'Refund Amount': i < 3 ? 100 : 0, 'Returned Units': i < 3 ? 1 : 0 }));
    expect(detail).toMatch(/returned units but no units-sold column/);
    expect(detail).not.toMatch(/no returned-units or order-status column/);
  });

  it('says no return status was found when the status column has none', () => {
    const detail = refundDetail(['SKU', 'Sale Amount', 'Refund Amount', 'Order Status'],
      i => ({ SKU: `S${i}`, 'Sale Amount': 100, 'Refund Amount': i < 3 ? 100 : 0, 'Order Status': 'Delivered' }));
    expect(detail).toMatch(/no row of the status column has a return status/);
    expect(detail).not.toMatch(/no returned-units or order-status column/);
  });
});

describe('portfolio fee rate when fees are known to be zero', () => {
  it('reports 0%, not an unknown fee rate', () => {
    const headers = ['Payment Date', 'Order ID', 'SKU', 'Sale Amount', 'Marketplace Fee', 'Bank Settlement'];
    const mapping = detectMapping(headers, 'settlement');
    const rows = [
      { 'Payment Date': '2026-03-01', 'Order ID': 'O1', SKU: 'A', 'Sale Amount': 1000, 'Marketplace Fee': 0, 'Bank Settlement': 1000 },
      { 'Payment Date': '2026-03-02', 'Order ID': 'O2', SKU: 'B', 'Sale Amount': 500, 'Marketplace Fee': 0, 'Bank Settlement': 500 },
    ];
    const { summary, insights } = analyzeReport({ rows, mapping, reportType: 'settlement', marketplace: 'shopsy' });
    const overview = buildPortfolioOverview([
      { id: 1, marketplace: 'shopsy', seller_account: 'default', report_type: 'settlement', uploaded_at: '2026-03-03', summary, insights },
    ]);
    expect(overview.marketplaces[0].feeRate).toBe(0);
  });
});
