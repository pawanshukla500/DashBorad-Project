// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Statements and Sales link into Payment Check's fee audit instead of keeping
// their own charged-vs-rate-card comparisons.
const api = vi.hoisted(() => ({
  fetchSaleStatement: vi.fn(),
  fetchMonthlyStatement: vi.fn(),
  commitStatement: vi.fn(),
  uploadStatement: vi.fn(),
  fetchSummary: vi.fn(),
  fetchSalesTrend: vi.fn(),
  fetchTopProducts: vi.fn(),
  fetchOrders: vi.fn(),
  fetchAllOrders: vi.fn(),
  fetchBrandSales: vi.fn(),
  fetchBrandTopSkus: vi.fn(),
  fetchOrderDetail: vi.fn(),
  invalidateApiReadCache: vi.fn(),
}));
const session = vi.hoisted(() => ({ filters: {}, role: 'admin' }));

vi.mock('../api/client', () => api);
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { role: session.role, email: 'admin@example.test' } }) }));
vi.mock('../context/FilterContext', () => ({ useFilters: () => ({ filters: session.filters, refreshKey: 0 }) }));
vi.mock('recharts', async () => {
  const { createElement: h } = await import('react');
  const Wrap = ({ children }) => h('div', null, children);
  const Nothing = () => null;
  return {
    ResponsiveContainer: Wrap, ComposedChart: Wrap, BarChart: Wrap, Bar: Nothing, Line: Nothing, Area: Nothing,
    CartesianGrid: Nothing, XAxis: Nothing, YAxis: Nothing, Tooltip: Nothing, Legend: Nothing, Cell: Nothing,
  };
});

const { default: StatementPage } = await import('../pages/StatementPage');
const { default: SalesPage } = await import('../pages/SalesPage');
const { default: OrderDetailDrawer } = await import('../components/OrderDetailDrawer');

// Illustrative figures only.
const SALE_ROW = {
  saleMonth: 'Oct-2026', monthKey: '2026-10', monthSort: '2026-10-01', orderCount: 13, grossSale: 10000,
  returnAmount: 500, returnCount: 1, netSale: 9500, totalMpFees: 1234.5, bankReceived: 7000,
  settledCount: 8, pendingCount: 2, pendingInvoice: 2000, pendingVbFees: 300, pendingExpectedNet: 1700, settlementPct: 70,
};

const renderPage = page => render(<MemoryRouter useTransitions={false}>{page}</MemoryRouter>);

beforeEach(() => {
  window.matchMedia = query => ({
    matches: String(query).includes('prefers-reduced-motion'),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent() { return false; },
  });
  session.filters = { marketplace: 'flipkart' };
  session.role = 'admin';
  api.fetchSaleStatement.mockResolvedValue({ saleData: [SALE_ROW], cashFlow: [] });
  api.fetchMonthlyStatement.mockResolvedValue({ months: [], data: [] });
  api.fetchSummary.mockResolvedValue({ totalOrders: 1 });
  api.fetchSalesTrend.mockResolvedValue([]);
  api.fetchTopProducts.mockResolvedValue([]);
  api.fetchBrandSales.mockResolvedValue({ combined: [], byMarketplace: [] });
  api.fetchBrandTopSkus.mockResolvedValue({});
  api.fetchOrders.mockResolvedValue({
    data: [{
      orderItemId: 'OI-TEST-1', orderDate: '2026-10-05', category: 'Kurta', qty: 1, finalInvoiceAmount: 1000,
      commission: 300, rcCommission: 100, rcCommissionRate: 10, rcTotalFees: 150, rcFixedFee: 30, rcCollectionFee: 20,
      rcGstOnFees: 27, rcNetToSeller: 850, rcProfit: 100, rcMarginPct: 10,
    }],
    total: 1,
  });
  api.fetchAllOrders.mockResolvedValue([]);
  api.fetchOrderDetail.mockResolvedValue(null);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('Statements', () => {
  it('has no Reconciliation tab and is titled Statements', async () => {
    renderPage(<StatementPage />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Statements' })).toBeTruthy();
    expect(screen.queryByRole('tab', { name: 'Reconciliation' })).toBeNull();
    expect(screen.getAllByRole('tab').map(tab => tab.textContent)).toEqual(['Sale statement', 'Monthly summary']);
  });

  it('links a Flipkart month to the fee audit for that month', async () => {
    renderPage(<StatementPage />);
    const link = await screen.findByRole('link', { name: 'Fee audit' });
    expect(link.getAttribute('href')).toBe('/payments?mp=flipkart&view=monthly&month=2026-10');
    expect(screen.getByRole('link', { name: 'Fee audit (Payment Check)' }).getAttribute('href')).toBe('/payments?mp=flipkart&view=monthly');
  });

  it.each(['', 'amazon', 'cocoblu'])('hides the row link for marketplace "%s"', async marketplace => {
    session.filters = { marketplace };
    renderPage(<StatementPage />);
    await screen.findByText('Oct-2026');
    expect(screen.queryByRole('link', { name: 'Fee audit' })).toBeNull();
  });

  it.each([['operator', true], ['analyst', false], ['viewer', false]])('shows a %s the Return Tracking link: %s', async (role, shown) => {
    session.role = role;
    renderPage(<StatementPage />);
    await screen.findByText('Oct-2026');
    expect(Boolean(screen.queryByRole('link', { name: 'Return Tracking' }))).toBe(shown);
  });

  it('renders MP Fees from totalMpFees and the pending invoice in Carry Forward', async () => {
    renderPage(<StatementPage />);
    await screen.findByText('Oct-2026');
    expect(document.body.textContent).not.toContain('NaN');
    expect(screen.getAllByText(/1,234\.5/).length).toBeGreaterThan(0);
    expect(screen.getByText(/2 orders pending · ₹2,000/)).toBeTruthy();
    // 13 ordered = 8 settled + 2 awaiting payment + 3 cancelled, returned or in transit.
    expect(screen.getByText('3 not payable')).toBeTruthy();
  });
});

describe('Sales', () => {
  it('shows the rate-card estimate without a charged-vs-expected marker and links to the fee audit', async () => {
    renderPage(<SalesPage />);
    await screen.findByText('OI-TEST-1');
    fireEvent.click(screen.getByTitle('Rate-card estimate'));
    expect(document.body.textContent).not.toMatch(/[▲▼]/);
    expect(screen.getByRole('link', { name: 'Audit fees' }).getAttribute('href')).toBe('/payments?mp=flipkart&view=issues');
  });
});

describe('Order drawer', () => {
  it('renders the server rate-card check (±₹2, fee base, rate-card category)', async () => {
    api.fetchOrderDetail.mockResolvedValue({
      order: { orderItemId: 'OI-TEST-1', category: 'Kurta Sets', qty: 1, finalInvoiceAmount: 1200, marketplace: 'flipkart' },
      returnInfo: null,
      settlementRows: [],
      bankReceived: 0,
      refundAmount: 0,
      settlementStatus: 'Settled',
      rcAudit: {
        status: 'overcharged', configured: true, feeBase: 1000, quantity: 1, invoiceAmount: 1200,
        rateCategoryKey: 'kurta', tolerance: 2, totalOvercharge: 100, totalUndercharge: 0,
        lines: [
          { key: 'commission', fee: 'Commission', expected: 100, actual: 200, diff: 100 },
          { key: 'fixed_fee', fee: 'Fixed fee', expected: 30, actual: 31.5, diff: 1.5 },
        ],
        issues: [{ key: 'commission', fee: 'Commission', expected: 100, actual: 200, diff: 100, overcharged: true }],
      },
    });
    renderPage(<OrderDetailDrawer orderItemId="OI-TEST-1" onClose={() => {}} />);
    expect(await screen.findByText(/Charged ₹100\.00 above the rate card/)).toBeTruthy();
    expect(screen.getByText('+₹100.00')).toBeTruthy();
    expect(screen.getByText('within ±₹2')).toBeTruthy();
    expect(screen.getByText('kurta')).toBeTruthy();
    expect(screen.getByText('₹1000.00')).toBeTruthy();
  });

  it('shows ₹0.00 for a cycle whose lines cancel and — for a cycle with no lines in the group', async () => {
    api.fetchOrderDetail.mockResolvedValue({
      order: { orderItemId: 'OI-TEST-3', category: 'Kurta Sets', qty: 1, finalInvoiceAmount: 1000, marketplace: 'flipkart' },
      returnInfo: null, bankReceived: 0, refundAmount: 0, settlementStatus: 'Settled', rcAudit: null,
      settlementRows: [
        { neftId: 'N-1', neftType: 'Forward', paymentDate: '2026-11-01', saleAmount: 1000, commission: -40, fixedFee: 40 },
        { neftId: 'N-2', neftType: 'Reverse', paymentDate: '2026-11-08', saleAmount: 0, commission: -20, fixedFee: 0 },
      ],
    });
    renderPage(<OrderDetailDrawer orderItemId="OI-TEST-3" onClose={() => {}} />);
    const cells = async label => Array.from((await screen.findByText(label)).closest('tr').querySelectorAll('td'))
      .slice(1).map(td => td.textContent.trim());
    expect(await cells('Marketplace fees')).toEqual(['₹0.00', '−₹20.00', '−₹20.00']);
    // The reverse cycle has no sale, offer or share, so Seller price is a dash, not ₹0.00.
    expect(await cells('Seller price')).toEqual(['+₹1000.00', '—', '+₹1000.00']);
  });

  it('shows a zero bank settlement unsigned, even a float residue in the total', async () => {
    api.fetchOrderDetail.mockResolvedValue({
      order: { orderItemId: 'OI-TEST-4', category: 'Kurta Sets', qty: 1, finalInvoiceAmount: 1000, marketplace: 'flipkart' },
      returnInfo: null, bankReceived: 0, refundAmount: 0, settlementStatus: 'Settled', rcAudit: null,
      // 0.3 - 0.1 - 0.2 sums to about -2.8e-17 in floating point.
      settlementRows: [
        { neftId: 'N-1', neftType: 'Forward', paymentDate: '2026-11-01', saleAmount: 1000, bankSettlement: 0.3 },
        { neftId: 'N-2', neftType: 'Reverse', paymentDate: '2026-11-08', saleAmount: 0, bankSettlement: -0.1 },
        { neftId: 'N-3', neftType: 'Reverse', paymentDate: '2026-11-15', saleAmount: 0, bankSettlement: -0.2 },
        { neftId: 'N-4', neftType: 'Reverse', paymentDate: '2026-11-22', saleAmount: 0, bankSettlement: 0 },
      ],
    });
    renderPage(<OrderDetailDrawer orderItemId="OI-TEST-4" onClose={() => {}} />);
    const tds = Array.from((await screen.findByText('Bank settlement')).closest('tr').querySelectorAll('td')).slice(1);
    expect(tds.map(td => td.textContent.trim())).toEqual(['+₹0.30', '−₹0.10', '−₹0.20', '₹0.00', '₹0.00']);
    expect(tds.at(-1).querySelector('span').className).not.toContain('rose');
  });

  it('says so when the rate card is not configured', async () => {
    api.fetchOrderDetail.mockResolvedValue({
      order: { orderItemId: 'OI-TEST-2', category: 'Kurta Sets' }, returnInfo: null, settlementRows: [],
      bankReceived: 0, refundAmount: 0, settlementStatus: 'Pending', rcAudit: { status: 'no_rule', configured: false, lines: [] },
    });
    renderPage(<OrderDetailDrawer orderItemId="OI-TEST-2" onClose={() => {}} />);
    expect(await screen.findByText('Rate card not configured')).toBeTruthy();
  });
});

describe('Order drawer: switching and signs', () => {
  const detail = (id, extra = {}) => ({
    order: { orderItemId: id, orderId: `ORDER-${id}`, category: 'Kurta', qty: 1, marketplace: 'myntra' },
    returnInfo: null, settlementRows: [], bankReceived: 0, refundAmount: 0, settlementStatus: 'Unsettled', rcAudit: null,
    ...extra,
  });

  it('never shows the answer of an order that is no longer open', async () => {
    const answers = {};
    api.fetchOrderDetail.mockImplementation(id => new Promise(resolve => { answers[id] = () => resolve(detail(id)); }));
    const drawer = id => <MemoryRouter useTransitions={false}><OrderDetailDrawer orderItemId={id} onClose={() => {}} /></MemoryRouter>;
    const view = render(drawer('A'));
    view.rerender(drawer('B'));
    await act(async () => answers.B());
    await act(async () => answers.A());
    expect(screen.getByText('ORDER-B')).toBeTruthy();
    expect(screen.queryByText('ORDER-A')).toBeNull();
  });

  it('colours and signs the statement and the cycle table the same way on every marketplace', async () => {
    const commission = { key: 'commission', label: 'Commission fee', expected: -100, actual: -130, difference: -30, unverified: false };
    const tcs = { key: 'tcs', label: 'TCS', expected: -5, actual: -5, difference: 0, unverified: true };
    const pair = { expected: 0, actual: 0 };
    api.fetchOrderDetail.mockResolvedValue(detail('C', {
      settlementRows: [{ neftId: 'N-1', paymentDate: '01-Nov-2026', saleAmount: 1000, commission: 130, bankSettlement: 870 }],
      statement: {
        status: 'overcharged', statusLabel: 'Overcharged', lines: [commission, tcs],
        summary: { grossSales: pair, salesReturns: pair, netSales: pair, adjustments: 0, deductions: pair, credits: pair, net: pair, variance: -30, outstanding: 30, excess: 0 },
      },
    }));
    renderPage(<OrderDetailDrawer orderItemId="C" onClose={() => {}} />);
    const [statementRow, cycleRow] = [(await screen.findByText('Commission fee', { selector: 'th' })).closest('tr'), screen.getByText('Commission').closest('tr')];
    const cells = row => Array.from(row.querySelectorAll('td span'));
    expect(cells(statementRow).map(span => span.textContent)).toEqual(['−₹100.00', '−₹130.00', '−₹30.00']);
    expect(cells(statementRow).every(span => span.className.includes('text-rose-700'))).toBe(true);
    expect(cells(cycleRow).at(-1).textContent).toBe('−₹130.00');
    // A line no rule checked is amber and shows no difference.
    const tcsRow = screen.getByText('Not verified', { selector: 'span' }).closest('tr');
    expect(cells(tcsRow)[0].className).toContain('text-amber-800');
  });
});
