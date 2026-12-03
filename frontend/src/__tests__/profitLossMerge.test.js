import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';
import { buildProfitAnalysisExport } from '../utils/exportXlsx';
import { returnRiskBand } from '../utils/returnRisk';
import { outstandingHref } from '../utils/outstandingLinks';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = (file) => fs.readFileSync(path.join(here, '..', file), 'utf8');

describe('P&L Summary merged into Profit & Loss', () => {
  it('redirects /profit-loss to /profit-analysis and no longer ships the old page', () => {
    const app = src('App.jsx');
    expect(app).toMatch(/<Route path="\/profit-loss" element=\{<Navigate to="\/profit-analysis" replace \/>\} \/>/);
    expect(app).not.toContain('ProfitLossPage');
    expect(fs.existsSync(path.join(here, '..', 'pages', 'ProfitLossPage.jsx'))).toBe(false);
  });

  it('links Statements and Charges to the merged page', () => {
    const statement = src('pages/StatementPage.jsx');
    expect(statement).toContain('to="/profit-analysis"');
    expect(statement).not.toContain('/profit-loss');
    expect(src('pages/ChargesConfigPage.jsx')).toContain('Analytics › Profit &amp; Loss');
  });
});

describe('buildProfitAnalysisExport', () => {
  const data = {
    summary: {
      totalOrders: 10, grossRevenue: 15000, bankReceived: 10000, totalRefunds: 2000, netBank: 9000,
      netMarginPct: 60, fkTotalFees: 2350, totalCogs: 3000, grossProfit: 6000, profitMarginPct: 40,
      returnCount: 2, returnRate: 20,
      fees: { commission: 1000, fixedFee: 100, collectionFee: 200, pickPack: 300, shipping: 400, reverseShipping: 50, franchiseFee: 70, tcs: 30, tds: 20, gstOnFees: 180 },
      chargesAdjustment: {
        applied: true, available: true, hiddenFees: [{ key: 'tcs', label: 'TCS', amount: 30 }], hiddenAmount: 30,
        customByType: [{ customType: 'per_order', count: 1, amount: 50 }], customCount: 1, customAmount: 50,
        feeTotal: 2370, netBank: 8980, netMarginPct: 59.87, grossProfit: 5980, profitMarginPct: 39.87,
      },
    },
    trend: [{ period: '2026-11', revenue: '15000', bankReceived: 10000, fkTotalFees: '2350', refunds: 2000, netBank: 9000, cogs: '3000', grossProfit: 6000 }],
    byCategory: [{ category: 'Kurtas', orders: '10', returns: '2', returnRate: 20, revenue: '15000', bankReceived: 10000, fkTotalFees: '2350', refunds: 2000, netBank: 9000, cogs: '3000', grossProfit: 6000 }],
  };

  it('fills four sheets with the report numbers', () => {
    const { filename, sheets } = buildProfitAnalysisExport(data);
    expect(filename.startsWith('Profit_Analysis_')).toBe(true);
    expect(sheets.map(sheet => sheet.sheetName)).toEqual(['Summary', 'Fee Breakdown', 'Category P&L', 'Monthly Trend']);
    const [summary, fees, category, trend] = sheets;
    expect(category.rows).toEqual([['Kurtas', 10, 2, 20, 15000, 10000, 2350, 2000, 9000, 3000, 6000]]);
    expect(trend.rows).toEqual([['2026-11', 15000, 10000, 2350, 2000, 9000, 3000, 6000]]);
    expect(summary.rows).toContainEqual(['Net Bank Receipt (₹)', 9000]);
    expect(summary.rows).toContainEqual(['Adjusted Net Bank Receipt (₹)', 8980]);
    expect(summary.rows).toContainEqual(['Adjusted Gross Profit (₹)', 5980]);
    expect(fees.rows).toContainEqual(['TCS', 30, 'Hidden in Charges settings']);
    expect(fees.rows).toContainEqual(['Franchise Fee', 70, 'Included']);
    expect(fees.rows).toContainEqual(['Custom charges (per order)', 50, 'Custom charge']);
    expect(JSON.stringify(sheets)).not.toMatch(/unsettled/i);
  });

  it('says when the charges settings could not be read', () => {
    const { sheets } = buildProfitAnalysisExport({
      ...data, summary: { ...data.summary, chargesAdjustment: { applied: false, available: false } },
    });
    expect(sheets[0].rows).toContainEqual(['Charges settings', 'Unavailable: figures are not charges-adjusted']);
    expect(sheets[0].rows.map(row => row[0])).not.toContain('Adjusted Net Bank Receipt (₹)');
  });
});

describe('returnRiskBand', () => {
  it.each([
    [7.99, 'Healthy'], [8, 'Watch'], [14.99, 'Watch'], [15, 'High'],
    [24.99, 'High'], [25, 'Critical'], [NaN, 'Healthy'], [null, 'Healthy'], [undefined, 'Healthy'],
  ])('%s%% is %s', (rate, label) => {
    expect(returnRiskBand(rate).label).toBe(label);
  });

  it('uses readable colour pairs', () => {
    expect(returnRiskBand(30).className).toBe('bg-rose-700 text-white');
    expect(returnRiskBand(20).className).toBe('bg-orange-100 text-orange-800');
    expect(returnRiskBand(10).className).toBe('bg-amber-100 text-amber-800');
    expect(returnRiskBand(1).className).toBe('bg-emerald-50 text-emerald-700');
  });
});

describe('outstandingHref', () => {
  it.each([
    [{}, undefined, '/outstanding-payments'],
    [{ marketplace: 'all' }, 'all', '/outstanding-payments'],
    [{ marketplace: 'flipkart' }, 'all', '/outstanding-payments?channel=flipkart'],
    [{ marketplace: 'myntra_vb' }, 'all', '/outstanding-payments?channel=myntra&account=myntra_vb'],
    [{ marketplace: 'myntra_ej' }, undefined, '/outstanding-payments?channel=myntra&account=myntra_ej'],
    [{ marketplace: 'flipkart' }, 'VB Exports & Co', '/outstanding-payments?channel=flipkart&account=VB+Exports+%26+Co'],
  ])('%j with account %s links to %s', (filters, account, href) => {
    expect(outstandingHref(filters, { account })).toBe(href);
  });
});
