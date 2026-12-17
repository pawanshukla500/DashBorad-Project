// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spies = vi.hoisted(() => ({
  fetchProfitAnalysis: vi.fn(), fetchCharges: vi.fn(),
  fetchVbExportSkus: vi.fn(), fetchSkuMaster: vi.fn(), fetchUnmergedSkus: vi.fn(),
}));
const session = vi.hoisted(() => ({ role: 'admin', filters: {} }));

vi.mock('../api/client', () => new Proxy({}, {
  get(_target, name) {
    if (name === '__esModule') return true;
    if (name === 'then') return undefined;
    if (name in spies) return spies[name];
    return () => Promise.resolve({ rows: [] });
  },
  has: () => true,
}));
vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ user: { role: session.role, email: `${session.role}@example.test` } }),
}));
vi.mock('../context/FilterContext', () => ({
  useFilters: () => ({ filters: session.filters, refreshKey: 0 }),
}));
vi.mock('../hooks/useAnimatedDisplayValue', () => ({ useAnimatedDisplayValue: value => value }));
vi.mock('recharts', async () => {
  const { createElement: h } = await import('react');
  const Wrap = ({ children }) => h('div', null, children);
  const Series = kind => ({ dataKey }) => h('span', { 'data-testid': kind }, dataKey);
  const Nothing = () => null;
  return {
    ResponsiveContainer: Wrap, ComposedChart: Wrap, PieChart: Wrap, Pie: Wrap,
    Bar: Series('bar'), Line: Series('line'),
    CartesianGrid: Nothing, XAxis: Nothing, YAxis: Nothing, Tooltip: Nothing, Legend: Nothing, Cell: Nothing,
  };
});

const { default: ProfitAnalysisPage } = await import('../pages/ProfitAnalysisPage');
const { default: ChargesConfigPage } = await import('../pages/ChargesConfigPage');
const { PROFIT_FEE_COMPONENTS } = await import('../utils/exportXlsx');

const ADJUSTMENT = {
  applied: true, available: true,
  hiddenFees: [{ key: 'tcs', label: 'TCS', amount: 300 }], hiddenAmount: 300,
  customByType: [{ customType: 'per_order', count: 1, amount: 500 }], customCount: 1, customAmount: 500,
  feeTotal: 23700, netBank: 89800, netMarginPct: 59.87, grossProfit: 59800, profitMarginPct: 39.87,
};
const report = (chargesAdjustment = { applied: false, available: true }) => ({
  summary: {
    totalOrders: 100, grossRevenue: 150000, bankReceived: 100000, totalRefunds: 20000, netBank: 90000,
    netMarginPct: 60, totalCogs: 30000, fkTotalFees: 23500, grossProfit: 60000, profitMarginPct: 40,
    returnCount: 20, returnRate: 20, cogsConfigured: true,
    fees: { commission: 10000, fixedFee: 1000, collectionFee: 2000, pickPack: 3000, shipping: 4000, reverseShipping: 500, franchiseFee: 700, tcs: 300, tds: 200, gstOnFees: 1800 },
    chargesAdjustment,
  },
  trend: [{ period: '2026-11', revenue: 150000, bankReceived: 100000, fkTotalFees: 23500, refunds: 20000, netBank: 90000, cogs: 30000, grossProfit: 60000 }],
  byCategory: [
    { category: 'Kurtas', orders: 60, returns: 12, returnRate: 20, revenue: 90000, bankReceived: 60000, fkTotalFees: 14000, refunds: 12000, netBank: 54000, cogs: 18000, grossProfit: 36000 },
    { category: 'Dresses', orders: 40, returns: 8, returnRate: 20, revenue: 60000, bankReceived: 40000, fkTotalFees: 9500, refunds: 8000, netBank: 36000, cogs: 12000, grossProfit: 24000 },
  ],
  byVbSku: [{
    vbExportSku: 'EJ1201-16001', category: 'Kurtas', units: 60, orders: 60, revenue: 90000, bankReceived: 60000,
    fkTotalFees: 14000, refunds: 12000, netBank: 54000, cogs: 18000, grossProfit: 36000, returns: 12,
    returnRate: 20, marginPct: 40, gpPerUnit: 600, cogsPerUnit: 300, hasCogs: true, listingCount: 1, listingSkus: ['EJ1201-16001-M'],
  }],
  bySkuTop: [],
  byAccount: [{
    sellerAccount: 'default', orders: 100, returns: 20, returnRate: 20, revenue: 150000, bankReceived: 100000,
    fkTotalFees: 23500, cogs: 30000, grossProfit: 60000,
  }],
  byZone: [{
    shippingZone: 'Local', orders: 100, returns: 20, returnRate: 20, revenue: 150000, bankReceived: 100000,
    fkTotalFees: 23500, cogs: 30000, grossProfit: 60000,
  }],
  unmergedSummary: { unmergedSkuCount: 0 },
});

const renderPage = () => render(
  <MemoryRouter useTransitions={false} initialEntries={['/profit-analysis']}><ProfitAnalysisPage /></MemoryRouter>,
);
const settlementKpis = () => screen.findByRole('region', { name: 'Settlement KPIs' });

beforeEach(() => {
  session.role = 'admin';
  session.filters = {};
  spies.fetchProfitAnalysis.mockResolvedValue(report());
  spies.fetchCharges.mockResolvedValue([]);
  spies.fetchVbExportSkus.mockResolvedValue({ data: [{ vb_export_sku: 'EJ1201-16001', category: 'Kurtas', cogs: 300, listings_count: 1 }], total: 1 });
  spies.fetchSkuMaster.mockResolvedValue({ data: [{ id: 1, listing_sku: 'EJ1201-16001-M', master_sku: 'EJ1201-16001', marketplace: 'flipkart', cogs: 300 }], total: 1 });
  spies.fetchUnmergedSkus.mockResolvedValue({ unmerged: [{ sku: 'NEW-LISTING-1', marketplace: 'flipkart', order_count: 3, total_revenue: 1500 }] });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('Profit & Loss page layout', () => {
  it('keeps exactly the six Profit Analysis tabs', async () => {
    renderPage();
    await settlementKpis();
    const tablist = screen.getByRole('tablist', { name: 'Profit & Loss views' });
    expect(within(tablist).getAllByRole('tab').map(tab => tab.textContent)).toEqual([
      'Overview', 'By category', 'By SKU', 'By account', 'By zone', 'COGS & weight slabs',
    ]);
    expect(screen.getByRole('heading', { name: 'Profit & Loss' })).toBeTruthy();
  });

  it('links the selected tab to its panel and moves between tabs with arrows, Home and End', async () => {
    renderPage();
    await settlementKpis();
    const tablist = screen.getByRole('tablist', { name: 'Profit & Loss views' });
    const tab = name => within(tablist).getByRole('tab', { name });
    const expectSelected = name => {
      const tabs = within(tablist).getAllByRole('tab');
      expect(tabs.filter(t => t.getAttribute('aria-selected') === 'true')).toEqual([tab(name)]);
      expect(tabs.filter(t => t.tabIndex === 0)).toEqual([tab(name)]);
      expect(document.activeElement).toBe(tab(name));
      const panel = screen.getByRole('tabpanel', { name });
      expect(panel.getAttribute('aria-labelledby')).toBe(tab(name).id);
      expect(tab(name).getAttribute('aria-controls')).toBe(panel.id);
    };

    tab('Overview').focus();
    fireEvent.keyDown(tab('Overview'), { key: 'ArrowRight' });
    expectSelected('By category');
    fireEvent.keyDown(document.activeElement, { key: 'End' });
    expectSelected('COGS & weight slabs');
    fireEvent.keyDown(document.activeElement, { key: 'ArrowRight' });
    expectSelected('Overview');
    fireEvent.keyDown(document.activeElement, { key: 'ArrowLeft' });
    expectSelected('COGS & weight slabs');
    fireEvent.keyDown(document.activeElement, { key: 'Home' });
    expectSelected('Overview');
  });

  it('shows four settlement and three profit KPIs, with Net Bank Receipt and Refund Debited', async () => {
    renderPage();
    const settlement = await settlementKpis();
    const profit = screen.getByRole('region', { name: 'Profit KPIs' });
    expect(settlement.children).toHaveLength(4);
    expect(profit.children).toHaveLength(3);
    expect(within(settlement).getByText('Refund debited')).toBeTruthy();
    expect(within(settlement).getByText('Net bank receipt')).toBeTruthy();
    expect(within(settlement).getByText('₹90.0K')).toBeTruthy();
    expect(within(settlement).getByText(/Myntra refunds are deducted separately/)).toBeTruthy();
    expect(within(settlement).getByText('20.0% return rate · High')).toBeTruthy();
    expect(within(profit).getByText(/franchise fee included/)).toBeTruthy();
  });

  it('deducts only Myntra refunds in the profit flow', async () => {
    renderPage();
    await settlementKpis();
    expect(screen.getByText('− Myntra refunds')).toBeTruthy();
    expect(screen.getByText('−₹10,000')).toBeTruthy();
    expect(screen.getByText('= Net bank receipt')).toBeTruthy();
    expect(screen.queryByText('− Refund debited')).toBeNull();
  });
});

describe('Charges adjustment', () => {
  it('shows nothing adjusted while no charge setting changes a figure', async () => {
    renderPage();
    await settlementKpis();
    expect(screen.queryByText('Charges adjustment:')).toBeNull();
    expect(screen.queryAllByText(/^Adjusted:/)).toHaveLength(0);
    expect(screen.queryByText('= Adjusted gross profit')).toBeNull();
    expect(screen.queryByText('Charges settings unavailable')).toBeNull();
  });

  it('adds a banner and adjusted lines but keeps the settlement figures primary', async () => {
    spies.fetchProfitAnalysis.mockResolvedValue(report(ADJUSTMENT));
    renderPage();
    const settlement = await settlementKpis();
    const profit = screen.getByRole('region', { name: 'Profit KPIs' });
    const banner = screen.getByText('Charges adjustment:').closest('[role="status"]');
    expect(banner.textContent).toContain('1 hidden fee type (₹300) added back');
    expect(banner.textContent).toContain('adjusted net bank ₹89.8K');
    expect(banner.textContent).not.toContain('Fixed monthly charges are not split per account');
    expect(within(settlement).getByText('₹90.0K')).toBeTruthy();
    expect(within(settlement).getByText('Adjusted: ₹89.8K (59.9% net margin)')).toBeTruthy();
    expect(within(profit).getByText('₹60.0K')).toBeTruthy();
    expect(within(profit).getByText('Adjusted: ₹59.8K (39.9% margin)')).toBeTruthy();
    expect(within(profit).getByText('Adjusted: ₹23.7K')).toBeTruthy();
    expect(screen.getByText('= Adjusted gross profit')).toBeTruthy();
    expect(screen.getByRole('link', { name: '1 hidden · Configure' }).getAttribute('href')).toBe('/charges');
    expect(screen.getByText('Custom charges (per order)')).toBeTruthy();
  });

  it('says when the charges settings could not be read', async () => {
    spies.fetchProfitAnalysis.mockResolvedValue(report({ applied: false, available: false }));
    renderPage();
    await settlementKpis();
    expect(screen.getByText('Charges settings unavailable')).toBeTruthy();
    expect(screen.queryByText('Charges adjustment:')).toBeNull();
  });
});

describe('Role gates', () => {
  it('shows Configure Charges to admins only', async () => {
    renderPage();
    await settlementKpis();
    expect(screen.getByRole('link', { name: 'Configure charges' }).getAttribute('href')).toBe('/charges');
    cleanup();

    session.role = 'analyst';
    spies.fetchProfitAnalysis.mockResolvedValue(report(ADJUSTMENT));
    renderPage();
    await settlementKpis();
    expect(screen.queryByRole('link', { name: 'Configure charges' })).toBeNull();
    expect(screen.queryByRole('link', { name: /hidden · Configure/ })).toBeNull();
    expect(screen.getByText('1 fee type hidden')).toBeTruthy();
  });

  it('lets analysts export the P&L and tells viewers who can', async () => {
    session.role = 'analyst';
    renderPage();
    await settlementKpis();
    expect(screen.getByRole('button', { name: 'Export P&L' }).disabled).toBe(false);
    cleanup();

    session.role = 'viewer';
    renderPage();
    await settlementKpis();
    expect(screen.queryByRole('button', { name: 'Export P&L' })).toBeNull();
    expect(screen.getByText('Export (analyst+)')).toBeTruthy();
  });

  // /api/upload lets operator+ POST/PUT and only admins DELETE.
  const cogsWriteControls = async () => {
    fireEvent.click(screen.getByRole('tab', { name: 'By SKU' }));
    const skuEdit = screen.queryAllByRole('button', { name: /Edit/ }).length;
    const skuConfigColumn = !!screen.queryByRole('columnheader', { name: 'Config' });
    fireEvent.click(screen.getByRole('tab', { name: 'COGS & weight slabs' }));
    await screen.findByText('EJ1201-16001');
    const catalogEdit = screen.queryAllByRole('button', { name: /Edit/ }).length;
    const upload = !!screen.queryByText(/or click to browse/);
    fireEvent.click(screen.getByRole('button', { name: 'Marketplace SKU mappings' }));
    await screen.findByText('EJ1201-16001-M');
    const addMapping = !!screen.queryByRole('button', { name: '+ Add mapping' });
    const removeMapping = !!screen.queryByRole('button', { name: '✕' });
    fireEvent.click(screen.getByRole('button', { name: 'Unmerged listings (trigger)' }));
    await screen.findAllByText('NEW-LISTING-1');
    const merge = !!screen.queryByRole('button', { name: 'Merge now' });
    return { skuEdit, skuConfigColumn, catalogEdit, upload, addMapping, removeMapping, merge };
  };

  it.each(['viewer', 'analyst'])('hides every COGS write control from a %s', async role => {
    session.role = role;
    spies.fetchProfitAnalysis.mockResolvedValue({ ...report(), summary: { ...report().summary, cogsConfigured: false } });
    renderPage();
    await settlementKpis();
    expect(screen.queryByText('Upload SKU master')).toBeNull();
    expect(await cogsWriteControls()).toEqual({
      skuEdit: 0, skuConfigColumn: false, catalogEdit: 0, upload: false, addMapping: false, removeMapping: false, merge: false,
    });
  });

  it('shows operators the COGS write controls but not the admin-only mapping delete', async () => {
    session.role = 'operator';
    renderPage();
    await settlementKpis();
    expect(await cogsWriteControls()).toEqual({
      skuEdit: 1, skuConfigColumn: true, catalogEdit: 1, upload: true, addMapping: true, removeMapping: false, merge: true,
    });
  });

  it('shows admins the mapping delete', async () => {
    renderPage();
    await settlementKpis();
    expect((await cogsWriteControls()).removeMapping).toBe(true);
  });
});

describe('Overview links and trend', () => {
  it.each([
    [{ marketplace: 'flipkart' }, '/outstanding-payments?channel=flipkart'],
    [{ marketplace: 'myntra_vb' }, '/outstanding-payments?channel=myntra&account=myntra_vb'],
  ])('links unsettled orders for %j to %s', async (filters, href) => {
    session.filters = filters;
    renderPage();
    await settlementKpis();
    const link = screen.getByRole('link', { name: /Unsettled orders & ageing → Outstanding Payments/ });
    expect(link.getAttribute('href')).toBe(href);
    // Outstanding Payments reads no date range yet, so the note must say so.
    expect(screen.getByText(/does not apply the date range, category, region, status and brand filters/)).toBeTruthy();
  });

  it('toggles the trend between profit and settlement views', async () => {
    renderPage();
    await settlementKpis();
    const series = kind => screen.getAllByTestId(kind).map(node => node.textContent);
    expect(series('bar')).toEqual(['revenue', 'fkTotalFees', 'cogs']);
    expect(series('line')).toEqual(['grossProfit']);

    const settlementButton = screen.getByRole('button', { name: 'Settlement' });
    expect(settlementButton.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(settlementButton);
    expect(settlementButton.getAttribute('aria-pressed')).toBe('true');
    expect(series('bar')).toEqual(['revenue', 'bankReceived', 'refunds']);
    expect(series('line')).toEqual(['netBank']);
    expect(screen.getByText('Trend — Revenue / bank received / refunds / net bank')).toBeTruthy();
  });
});

describe('Tables', () => {
  it('shows refunds, net bank and net margin by category with a total row', async () => {
    renderPage();
    await settlementKpis();
    fireEvent.click(screen.getByRole('tab', { name: 'By category' }));
    for (const header of ['Refunds', 'Net bank', 'Net %', 'Return %', 'Gross profit']) {
      expect(screen.getByRole('columnheader', { name: header })).toBeTruthy();
    }
    const total = screen.getByText('Total').closest('tr');
    const cells = within(total).getAllByRole('cell').map(cell => cell.textContent);
    expect(cells).toEqual([
      'Total', '100', '20', '20.0%', '₹1,50,000', '₹1,00,000', '₹23,500', '₹20,000', '₹90,000', '60.0%', '₹30,000', '₹60,000', '40.0%',
    ]);
  });

  it('shows refunds and net bank on the VB EXPORT SKU table', async () => {
    renderPage();
    await settlementKpis();
    fireEvent.click(screen.getByRole('tab', { name: 'By SKU' }));
    expect(screen.getByText('EJ1201-16001')).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Refunds' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Net bank' })).toBeTruthy();
  });

  it('names every field of the VB EXPORT SKU edit form by its visible label', async () => {
    renderPage();
    await settlementKpis();
    fireEvent.click(screen.getByRole('tab', { name: 'By SKU' }));
    fireEvent.click(screen.getAllByRole('button', { name: /Edit/ })[0]);
    for (const label of ['COGS (₹ / unit)', 'Weight slab', 'Product category', 'Product name / title']) {
      expect(screen.getByLabelText(label), label).toBeTruthy();
    }
    expect(screen.getByLabelText('Weight slab').tagName).toBe('SELECT');
  });

  it('sorts VB EXPORT SKU columns with header buttons and announces the sort', async () => {
    renderPage();
    await settlementKpis();
    fireEvent.click(screen.getByRole('tab', { name: 'By SKU' }));
    const header = screen.getByRole('columnheader', { name: 'Net bank' });
    expect(header.hasAttribute('aria-sort')).toBe(false);
    const sortButton = within(header).getByRole('button', { name: 'Net bank' });
    expect(sortButton.getAttribute('type')).toBe('button');
    fireEvent.click(sortButton);
    expect(header.getAttribute('aria-sort')).toBe('descending');
    fireEvent.click(sortButton);
    expect(header.getAttribute('aria-sort')).toBe('ascending');
  });

  it('sorts COGS / unit by the per-unit cost it shows, not total COGS', async () => {
    const base = report().byVbSku[0];
    spies.fetchProfitAnalysis.mockResolvedValue({
      ...report(),
      byVbSku: [
        { ...base, vbExportSku: 'EJ1201-16001', units: 60, cogs: 18000, cogsPerUnit: 300 },
        { ...base, vbExportSku: 'EJ1201-16002', units: 10, cogs: 5000, cogsPerUnit: 500 },
      ],
    });
    renderPage();
    await settlementKpis();
    fireEvent.click(screen.getByRole('tab', { name: 'By SKU' }));
    const header = screen.getByRole('columnheader', { name: 'COGS / unit' });
    const order = () => within(header.closest('table')).getAllByText(/^EJ1201-1600[12]$/).map(el => el.textContent);
    fireEvent.click(within(header).getByRole('button', { name: 'COGS / unit' }));
    expect(header.getAttribute('aria-sort')).toBe('descending');
    expect(order()).toEqual(['EJ1201-16002', 'EJ1201-16001']);
  });

  it('sorts the weight slab numerically, not as text (pg NUMERIC arrives as a string)', async () => {
    const base = report().byVbSku[0];
    spies.fetchProfitAnalysis.mockResolvedValue({
      ...report(),
      byVbSku: [
        { ...base, vbExportSku: 'EJ1201-16001', weightSlab: '10.00' },
        { ...base, vbExportSku: 'EJ1201-16002', weightSlab: '2.00' },
      ],
    });
    renderPage();
    await settlementKpis();
    fireEvent.click(screen.getByRole('tab', { name: 'By SKU' }));
    const header = screen.getByRole('columnheader', { name: 'Weight slab' });
    const order = () => within(header.closest('table')).getAllByText(/^EJ1201-1600[12]$/).map(el => el.textContent);
    const sort = within(header).getByRole('button', { name: 'Weight slab' });
    fireEvent.click(sort);
    expect(header.getAttribute('aria-sort')).toBe('descending');
    expect(order()).toEqual(['EJ1201-16001', 'EJ1201-16002']);
    fireEvent.click(sort);
    expect(header.getAttribute('aria-sort')).toBe('ascending');
    expect(order()).toEqual(['EJ1201-16002', 'EJ1201-16001']);
  });

  it('colours margins with 700 shades that keep 4.5:1 contrast', async () => {
    renderPage();
    await settlementKpis();
    fireEvent.click(screen.getByRole('tab', { name: 'By category' }));
    const total = screen.getByText('Total').closest('tr');
    const netPct = within(total).getByText('60.0%');
    expect(netPct.className).toContain('text-emerald-700');
    expect(within(total).getByText('₹60,000').className).toContain('text-emerald-700');
  });
});

describe('Return risk', () => {
  it('gives the same return rate the same risk band on every P&L tab', async () => {
    renderPage();
    await settlementKpis();
    const band = (tabName, rowText) => {
      fireEvent.click(screen.getByRole('tab', { name: tabName }));
      const cell = within(screen.getByText(rowText).closest('tr')).getByText('20.0%');
      return [cell.getAttribute('title'), cell.className];
    };
    const category = band('By category', 'Kurtas');
    expect(category).toEqual(['High', expect.stringContaining('bg-orange-100 text-orange-800')]);
    expect(band('By SKU', 'EJ1201-16001')).toEqual(category);
    expect(band('By account', 'default')).toEqual(category);
    expect(band('By zone', 'Local')).toEqual(category);
  });
});

describe('Charges page', () => {
  it('names the settlement fees that change the P&L', async () => {
    render(<MemoryRouter useTransitions={false}><ChargesConfigPage /></MemoryRouter>);
    const note = await screen.findByText(/^Only enabled custom charges and these settlement fees change the P&L/);
    for (const { label } of PROFIT_FEE_COMPONENTS) expect(note.textContent).toContain(label);
    expect(note.textContent).toContain('Other settings have no settlement column');
  });
});

describe('KPI cards', () => {
  it('hides decorative icons from screen readers', async () => {
    renderPage();
    const settlement = await settlementKpis();
    const icons = settlement.querySelectorAll('svg[aria-hidden="true"]');
    expect(icons.length).toBeGreaterThan(0);
    for (const icon of icons) expect(icon.getAttribute('aria-hidden')).toBe('true');
  });
});
