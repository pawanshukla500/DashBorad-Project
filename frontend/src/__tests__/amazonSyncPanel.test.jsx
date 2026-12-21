// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spies = vi.hoisted(() => ({
  fetchAmazonSyncStatus: vi.fn(),
  runAmazonSync: vi.fn(),
  fetchAmazonOrderTrail: vi.fn(),
  fetchOrderDetail: vi.fn(),
  role: { current: 'operator' },
}));
vi.mock('../api/client', () => ({
  fetchAmazonSyncStatus: spies.fetchAmazonSyncStatus,
  runAmazonSync: spies.runAmazonSync,
  fetchAmazonOrderTrail: spies.fetchAmazonOrderTrail,
  fetchOrderDetail: spies.fetchOrderDetail,
}));
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { role: spies.role.current } }) }));

const { default: AmazonSyncPanel } = await import('../components/AmazonSyncPanel');
const { default: AmazonOrderTrail } = await import('../components/AmazonOrderTrail');
const { default: OrderDetailDrawer } = await import('../components/OrderDetailDrawer');

const STREAMS = ['orders', 'shipments', 'returns_fba', 'reimbursements', 'settlements', 'settlements_history', 'payments'];
const status = (over = {}) => ({
  enabled: true, runs: [], cursors: [], failingChunks: [],
  firstFetch: {
    state: 'in_progress', percent: 40, running: false, floor: '2026-04-01T00:00:00.000Z',
    streams: STREAMS.map((stream, i) => ({
      stream, label: `Label ${stream}`, syncedThrough: i === 0 ? '2026-12-16T09:00:00.000Z' : null, lastSuccessAt: null,
      percent: i === 0 ? 100 : 0, state: i === 0 ? 'complete' : 'waiting', chunksDone: 0, chunksFailing: 0, lastError: null,
    })),
  },
  notes: [], ...over,
});

beforeEach(() => { spies.role.current = 'operator'; });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('Amazon sync panel', () => {
  it('shows per-stream first-fetch progress, says Flex stays manual without recounting its rows, and shows the order-link metrics', async () => {
    spies.fetchAmazonSyncStatus.mockResolvedValue(status({ notes: ['QWHF is typed FBA.'] }));
    render(<AmazonSyncPanel linkage={{ amazonLinks: { paymentMethodPct: 80, warehousePct: 70, reimbursements: 5, reimbursementsLinkedPct: 60 } }} />);
    expect(await screen.findByText('Label orders')).toBeTruthy();
    expect(screen.getAllByRole('progressbar')).toHaveLength(STREAMS.length);
    expect(screen.getByText('40%')).toBeTruthy();
    expect(screen.getByText(/Flex returns stay a manual upload/)).toBeTruthy();
    expect(screen.queryByText(/12 stored/)).toBeNull(); // row counts and last upload belong to the coverage tiles
    expect(screen.getByText('QWHF is typed FBA.')).toBeTruthy();
    expect(screen.getByText(/of 5 reimbursements match an order line/)).toBeTruthy();
  });

  it('starts the first fetch for an operator, and refreshes the status', async () => {
    spies.fetchAmazonSyncStatus.mockResolvedValue(status());
    spies.runAmazonSync.mockResolvedValue({ ok: true });
    render(<AmazonSyncPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Run first fetch now' }));
    await waitFor(() => expect(spies.runAmazonSync).toHaveBeenCalledWith({ mode: 'first-fetch' }));
    expect(await screen.findByText(/Started\. Progress updates here/)).toBeTruthy();
    expect(spies.fetchAmazonSyncStatus).toHaveBeenCalledTimes(2);
  });

  it('shows the server answer when a run is refused, and hides the button from a viewer', async () => {
    spies.fetchAmazonSyncStatus.mockResolvedValue(status());
    spies.runAmazonSync.mockRejectedValue({ response: { data: { error: 'A sync run is already in progress' } } });
    render(<AmazonSyncPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Run first fetch now' }));
    expect(await screen.findByText('A sync run is already in progress')).toBeTruthy();
    cleanup();
    spies.role.current = 'viewer';
    render(<AmazonSyncPanel />);
    await screen.findByText('Label orders');
    expect(screen.queryByRole('button', { name: 'Run first fetch now' })).toBeNull();
  });

  it('says the sync is not set up only when the sync feature answers 503, and shows no button when complete', async () => {
    spies.fetchAmazonSyncStatus.mockRejectedValueOnce({ response: { status: 503, data: { error: 'x', feature: 'amazon-sync' } } });
    render(<AmazonSyncPanel />);
    expect((await screen.findByRole('alert')).textContent).toContain('not set up on this server');
    cleanup();
    spies.fetchAmazonSyncStatus.mockRejectedValueOnce({ response: { status: 503, data: { error: 'Database is unavailable' } } });
    render(<AmazonSyncPanel />);
    expect((await screen.findByRole('alert')).textContent).toContain('Database is unavailable'); // a real outage keeps its own message
    cleanup();
    const done = status(); done.firstFetch.state = 'complete'; done.firstFetch.percent = 100;
    spies.fetchAmazonSyncStatus.mockResolvedValueOnce(done);
    render(<AmazonSyncPanel />);
    await screen.findByText(/Everything from 1 April is fetched/);
    expect(screen.queryByRole('button', { name: 'Run first fetch now' })).toBeNull();
  });

  it('does not keep showing the old Secret Manager error once the server has the credentials', async () => {
    const failed = status({ credentialsConfigured: true });
    failed.firstFetch.streams[0] = { ...failed.firstFetch.streams[0], state: 'failing', chunksFailing: 1, lastError: 'Secret Manager could not read secret "amazon-spapi-lwa-client-id" (ENOENT)' };
    spies.fetchAmazonSyncStatus.mockResolvedValue(failed);
    render(<AmazonSyncPanel />);
    expect(await screen.findByText(/Failed before the Amazon credentials were stored on this server/)).toBeTruthy();
    expect(screen.queryByText(/Secret Manager/)).toBeNull();
  });

  it('says so when the server has no Amazon credentials', async () => {
    spies.fetchAmazonSyncStatus.mockResolvedValue(status({ credentialsConfigured: false }));
    render(<AmazonSyncPanel />);
    expect((await screen.findByRole('alert')).textContent).toContain('Amazon credentials are not set on this server');
    expect(screen.getByRole('button', { name: 'Run first fetch now' }).disabled).toBe(true);
  });
});

const TRAIL = {
  found: true, orderId: '171-1111111-2222222',
  lines: [{ sku: 'SKU-A', qty: 1, item_status: 'Shipped', fulfilment_type: 'Flex', warehouse_id: 'QWHF', payment_method: 'COD', final_invoice_amount: 999 },
    { sku: 'SKU-B', qty: 2, item_status: 'Shipped', fulfilment_type: 'FBA', warehouse_id: null, payment_method: null, final_invoice_amount: 500 }],
  returns: [{ fulfilment_type: 'Flex', sku: 'SKU-A', quantity: 1, return_type: 'CUSTOMER_RETURN', return_date: '2026-10-09', return_reason: 'DEFECTIVE', return_id: 'RMA1' }],
  reimbursements: [{ sku: 'SKU-B', reason: 'LOST', quantity_total: 1, amount_total: 250.5, approval_date: '2026-11-01' }],
  reimbursementTotal: 250.5,
  settlements: [{ settlementId: 'S1', depositDate: '2026-10-16', net: 849, lines: [{ sku: 'SKU-A', transactionType: 'Order', amountType: 'ItemPrice', amountDescription: 'Principal', amount: 999 }] }],
  settlementTotals: { sale: 999, refunds: 0, fees: -150, other: 0, net: 849 },
  timeline: [{ at: '2026-10-01T04:00:00.000Z', type: 'ordered', label: 'Order placed (2 lines)' }, { at: '2026-10-09T05:00:00.000Z', type: 'returned', label: 'Flex return', ref: 'RMA1' }],
  flags: [{ code: 'payment_method_missing', message: '1 line(s) have no COD / prepaid value yet.' }],
  syncedThrough: { orders: '2026-12-16T09:00:00.000Z' },
};

describe('Amazon sync panel, refresh and run behaviour', () => {
  it('keeps the last progress on screen and says so when a later refresh fails', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      spies.fetchAmazonSyncStatus.mockResolvedValueOnce(status()); // behind: polls every minute
      render(<AmazonSyncPanel />);
      await screen.findByText('Label orders');
      spies.fetchAmazonSyncStatus.mockRejectedValueOnce({ response: { status: 500, data: { error: 'Internal error' } } });
      await vi.advanceTimersByTimeAsync(61_000);
      expect((await screen.findByRole('alert')).textContent).toContain('Showing the last known state');
      expect(screen.getByText('Label orders')).toBeTruthy();
    } finally { vi.useRealTimers(); }
  });

  it('explains a refused start in plain words and keeps the button usable', async () => {
    spies.fetchAmazonSyncStatus.mockResolvedValue(status());
    spies.runAmazonSync.mockRejectedValue({ response: { status: 409, data: { error: 'A sync run is already in progress; poll GET /api/amazon-sync/status.' } } });
    render(<AmazonSyncPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Run first fetch now' }));
    expect(await screen.findByText('A sync run is already in progress.')).toBeTruthy();
    expect(screen.queryByText(/poll GET/)).toBeNull();
  });

  it('says automatic fetching is off instead of promising it continues', async () => {
    spies.fetchAmazonSyncStatus.mockResolvedValue(status({ enabled: false }));
    render(<AmazonSyncPanel />);
    expect(await screen.findByText(/Automatic fetching is off on this server/)).toBeTruthy();
    expect(screen.queryByText(/continue on their own/)).toBeNull();
  });
});

describe('Amazon sync panel, first load retry', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('retries a failed first load after a minute, so a blip does not leave the panel empty', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    spies.fetchAmazonSyncStatus.mockRejectedValueOnce({ response: { status: 502, data: { error: 'Bad gateway' } } });
    spies.fetchAmazonSyncStatus.mockResolvedValue(status());
    render(<AmazonSyncPanel />);
    expect((await screen.findByRole('alert')).textContent).toContain('Bad gateway');
    await vi.advanceTimersByTimeAsync(61_000);
    expect(await screen.findByText('Label orders')).toBeTruthy();
    expect(spies.fetchAmazonSyncStatus).toHaveBeenCalledTimes(2);
  });

  it('does not keep polling when the sync feature itself is not set up', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    spies.fetchAmazonSyncStatus.mockRejectedValue({ response: { status: 503, data: { error: 'x', feature: 'amazon-sync' } } });
    render(<AmazonSyncPanel />);
    await screen.findByRole('alert');
    await vi.advanceTimersByTimeAsync(180_000);
    expect(spies.fetchAmazonSyncStatus).toHaveBeenCalledTimes(1);
  });
});

describe('Amazon sync panel, bad answer', () => {
  it('does not crash on a status answer without first-fetch data', async () => {
    spies.fetchAmazonSyncStatus.mockResolvedValue({ rows: [] });
    render(<AmazonSyncPanel />);
    expect((await screen.findByRole('alert')).textContent).toContain('not in the expected shape');
  });
});

describe('Amazon order trail', () => {
  it('shows lines, a Flex return, reimbursement, settlement, timeline and the missing links for one order id', async () => {
    spies.fetchAmazonOrderTrail.mockResolvedValue(TRAIL);
    render(<AmazonOrderTrail orderId="171-1111111-2222222" />);
    expect(await screen.findByText('Order lines (2)')).toBeTruthy();
    expect(spies.fetchAmazonOrderTrail).toHaveBeenCalledWith('171-1111111-2222222');
    expect(screen.getByText('Flex (manual upload)')).toBeTruthy();
    expect(screen.getByText('Reimbursements (₹250.50)')).toBeTruthy();
    expect(screen.getByText(/Net ₹849\.00/)).toBeTruthy();
    expect(screen.getByText('1 line(s) have no COD / prepaid value yet.')).toBeTruthy();
    expect(screen.getByText('Ordered')).toBeTruthy();
  });

  it('renders two timeline events with the same type, time and reference (one RMA, two SKUs) without a duplicate-key warning', async () => {
    const same = { at: '2026-10-09T05:00:00.000Z', type: 'returned', label: 'Flex return', ref: 'RMA1' };
    spies.fetchAmazonOrderTrail.mockResolvedValue({ ...TRAIL, timeline: [same, { ...same }] });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<AmazonOrderTrail orderId="171-1111111-2222222" />);
    await screen.findByText('Order lines (2)');
    expect(screen.getAllByText(/Flex return \(RMA1\)/)).toHaveLength(2);
    expect(err.mock.calls.some(c => /same key/i.test(String(c[0])))).toBe(false);
    err.mockRestore();
  });

  it('never shows the previous order when the id changes or turns invalid', async () => {
    spies.fetchAmazonOrderTrail.mockResolvedValueOnce(TRAIL);
    const { rerender } = render(<AmazonOrderTrail orderId="171-1111111-2222222" />);
    await screen.findByText('Order lines (2)');
    spies.fetchAmazonOrderTrail.mockReturnValueOnce(new Promise(() => {})); // the next order is still loading
    rerender(<AmazonOrderTrail orderId="171-3333333-4444444" />);
    expect(screen.queryByText('Order lines (2)')).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('Loading');
    rerender(<AmazonOrderTrail orderId="not-an-amazon-id" />);
    expect(screen.queryByTestId('amazon-order-trail')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('shows business dates as the IST day, not the UTC day of the instant', async () => {
    spies.fetchAmazonOrderTrail.mockResolvedValue({ ...TRAIL, timeline: [{ at: '2026-10-01T02:00:00.000Z', type: 'ordered', label: 'Order placed' }, { at: '2026-10-08T20:30:00.000Z', type: 'returned', label: 'Flex return', ref: 'RMA1' }] });
    render(<AmazonOrderTrail orderId="171-1111111-2222222" />);
    await screen.findByText('Order lines (2)');
    const row = text => screen.getByText(text).closest('li');
    expect(row('Order placed').textContent).toContain('2026-10-01'); // 07:30 IST on the 1st
    expect(row(/Flex return/).textContent).toContain('2026-10-09'); // 02:00 IST on the 9th: the UTC day would be the 8th
    expect(row(/Flex return/).textContent).not.toContain('2026-10-08');
  });

  it('puts the content in the section the caller wraps it with, and never renders an empty wrapper', async () => {
    const wrap = vi.fn(content => <section aria-label="trail section">{content}</section>);
    spies.fetchAmazonOrderTrail.mockRejectedValueOnce({ response: { status: 404 } });
    const none = render(<AmazonOrderTrail orderId="171-1111111-2222222" wrap={wrap} />);
    await waitFor(() => expect(spies.fetchAmazonOrderTrail).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByText('Loading the order trail…')).toBeNull());
    expect(none.container.querySelector('section')).toBeNull(); // nothing stored: no heading over an empty body
    cleanup();
    spies.fetchAmazonOrderTrail.mockResolvedValue(TRAIL);
    render(<AmazonOrderTrail orderId="171-1111111-2222222" wrap={wrap} />);
    expect(await screen.findByLabelText('trail section')).toBeTruthy();
    cleanup();
    const bad = render(<AmazonOrderTrail orderId="FK-1" wrap={wrap} />);
    expect(bad.container.querySelector('section')).toBeNull();
  });

  it('treats a database-outage 503 as an error, but the sync-not-set-up 503 as nothing to show', async () => {
    spies.fetchAmazonOrderTrail.mockRejectedValueOnce({ response: { status: 503, data: { error: 'Database is unavailable' } } });
    render(<AmazonOrderTrail orderId="171-1111111-2222222" />);
    expect((await screen.findByRole('alert')).textContent).toContain('Database is unavailable');
    cleanup();
    spies.fetchAmazonOrderTrail.mockRejectedValueOnce({ response: { status: 503, data: { feature: 'amazon-sync', error: 'x' } } });
    const none = render(<AmazonOrderTrail orderId="171-1111111-2222222" />);
    await waitFor(() => expect(none.container.textContent).toBe(''));
  });

  it('renders nothing for an id that is not an Amazon order id, and for an order the sync does not hold', async () => {
    const { container } = render(<AmazonOrderTrail orderId="FK-123" />);
    expect(container.textContent).toBe('');
    expect(spies.fetchAmazonOrderTrail).not.toHaveBeenCalled();
    cleanup();
    spies.fetchAmazonOrderTrail.mockRejectedValueOnce({ response: { status: 404 } });
    const none = render(<AmazonOrderTrail orderId="171-1111111-2222222" />);
    await waitFor(() => expect(none.container.textContent).toBe(''));
  });

  it('reports a real failure', async () => {
    spies.fetchAmazonOrderTrail.mockRejectedValueOnce({ response: { status: 500, data: { error: 'Internal error' } } });
    render(<AmazonOrderTrail orderId="171-1111111-2222222" />);
    expect((await screen.findByRole('alert')).textContent).toContain('Internal error');
  });
});

describe('Order drawer', () => {
  const detail = (marketplace, orderId) => ({ order: { marketplace, orderId, category: 'c', finalInvoiceAmount: 1, myShare: 1 }, returnInfo: null, settlementRows: [], bankReceived: 0, refundAmount: 0, settlementStatus: 'Unsettled', rcAudit: null });

  it('adds the trail section for an Amazon order only', async () => {
    spies.fetchOrderDetail.mockResolvedValueOnce(detail('amazon', '171-1111111-2222222'));
    spies.fetchAmazonOrderTrail.mockResolvedValue(TRAIL);
    render(<OrderDetailDrawer orderItemId="9001" onClose={() => {}} />);
    expect(await screen.findByText('Amazon order trail')).toBeTruthy();
    await screen.findByText('Order lines (2)');
    cleanup();
    spies.fetchAmazonOrderTrail.mockClear();
    spies.fetchOrderDetail.mockResolvedValueOnce(detail('flipkart', 'OD123'));
    render(<OrderDetailDrawer orderItemId="9002" onClose={() => {}} />);
    await screen.findByText('Order information');
    expect(screen.queryByText('Amazon order trail')).toBeNull();
    expect(spies.fetchAmazonOrderTrail).not.toHaveBeenCalled();
    cleanup();
    // an Amazon order the sync holds nothing for: no heading over an empty body
    spies.fetchOrderDetail.mockResolvedValueOnce(detail('amazon', '171-9999999-9999999'));
    spies.fetchAmazonOrderTrail.mockRejectedValueOnce({ response: { status: 404 } });
    render(<OrderDetailDrawer orderItemId="9003" onClose={() => {}} />);
    await screen.findByText('Order information');
    await waitFor(() => expect(spies.fetchAmazonOrderTrail).toHaveBeenCalledWith('171-9999999-9999999'));
    await waitFor(() => expect(screen.queryByText('Amazon order trail')).toBeNull());
  });
});
