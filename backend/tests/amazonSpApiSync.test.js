import { describe, expect, it, vi } from 'vitest';
import { buildWindows, dropOrdersBefore, createSyncEngine, invokeUploadHandler, lastScheduledAt, paymentMethodOf, parseReimbursements, rowCount, startAmazonSyncScheduler, paymentsCatchUpDue, syncIsDue } from '../services/amazonSpApi/sync.js';
import { AMAZON_SPAPI_SCHEMA_VERSION, applyAmazonSpApiSchema } from '../db/amazonSpApiMigration.js';

const DAY = 86_400_000;

// In-memory stand-in for the three sync tables, enough to exercise resume logic.
function fakePool() {
  const chunks = new Map(); const cursors = new Map(); const runs = [];
  const lockClient = { query: vi.fn(async sql => (/pg_try_advisory_lock/.test(sql) ? { rows: [{ locked: lockClient.locked !== false }] } : { rows: [] })), release: vi.fn(), locked: true };
  const pool = {
    lockClient, chunks, cursors, runs,
    connect: async () => lockClient,
    async query(sql, p = []) {
      if (/INSERT INTO amazon_sync_runs/.test(sql)) { runs.push({ id: runs.length + 1, trigger: p[0], status: 'running' }); return { rows: [{ id: runs.length }] }; }
      if (/UPDATE amazon_sync_runs SET status = 'error'/.test(sql)) { const n = runs.filter(r => r.status === 'running').length; runs.filter(r => r.status === 'running').forEach(r => { r.status = 'error'; r.reaped = true; }); pool.reaped = (pool.reaped || 0) + n; return { rows: [] }; }
      if (/UPDATE amazon_sync_runs/.test(sql)) { const r = runs.find(x => x.id === p[0]); r.status = p[1]; if (p[2]) r.summary = JSON.parse(p[2]); return { rows: [] }; }
      if (/SELECT status FROM amazon_sync_chunks/.test(sql)) { const c = chunks.get(`${p[0]}|${+p[1]}|${+p[2]}`); return { rows: c ? [{ status: c.status }] : [] }; }
      if (/INSERT INTO amazon_sync_chunks/.test(sql)) { chunks.set(`${p[0]}|${+p[1]}|${+p[2]}`, { status: p[3], rowsOut: p[5], error: p[8] ?? p[9] }); return { rows: [] }; }
      if (/INSERT INTO amazon_sync_cursors/.test(sql)) { cursors.set(p[0], new Date(Math.max(+(cursors.get(p[0]) || 0), +p[1]))); return { rows: [] }; }
      if (/SELECT synced_through FROM amazon_sync_cursors/.test(sql)) return { rows: cursors.has(p[0]) ? [{ synced_through: cursors.get(p[0]) }] : [] };
      if (/^\s*UPDATE orders o/.test(sql)) { (pool.reconciled ||= []).push(/SET return_type/.test(sql) ? 'flags' : 'fnsku'); return { rows: [] }; }
      if (/FROM amazon_settlements WHERE filename LIKE/.test(sql)) return { rows: pool.financesBuilt?.(p) ?? [] };
      if (/DELETE FROM amazon_settlement/.test(sql)) { (pool.deleted ||= []).push(p[0]); return { rows: [] }; }
      if (/FROM amazon_settlements WHERE/.test(sql)) return { rows: pool.storedSettlements?.(p) ?? [] };
      throw new Error(`unexpected sql: ${sql.slice(0, 60)}`);
    },
  };
  return pool;
}

const TSV = 'amazon-order-id\tsku\n111-1\tA\n';
const makeEngine = (pool, overrides = {}) => {
  const fetchReport = vi.fn(async () => ({ status: 'DONE', buffer: Buffer.from(TSV), reportId: 'R' }));
  const handlers = { amazonOrderReportsHandler: vi.fn(async (req, res) => res.json({ inserted: 1, updated: 0 })), amazonFbaReturnsHandler: vi.fn(async (req, res) => res.json({ inserted: 0, updated: 0 })) };
  const engine = createSyncEngine({ pool, client: { fetchReport, ...overrides.client }, handlers, log: { error() {} }, env: { AMAZON_SYNC_FLOOR: '2026-04-01' }, now: () => new Date('2026-12-16T12:00:00Z') });
  return { engine, fetchReport, handlers };
};

describe('engine run start', () => {
  it('marks runs left running by a dead process as interrupted once it holds the lock', async () => {
    const pool = fakePool();
    pool.runs.push({ id: 1, trigger: 'schedule', status: 'running' });
    const { engine } = makeEngine(pool);
    await engine.run({ trigger: 'manual', streams: [], until: new Date('2026-05-01T00:00:00Z') });
    expect(pool.runs[0]).toMatchObject({ status: 'error', reaped: true });
  });
});

describe('dropOrdersBefore', () => {
  it('drops lines purchased before the floor, keeps later and unreadable dates', () => {
    const tsv = Buffer.from(['amazon-order-id\tpurchase-date', 'A\t2026-03-31T10:00:00+00:00', 'B\t2026-04-01T00:00:00+05:30', 'C\tnot a date', ''].join('\n'));
    const out = dropOrdersBefore(tsv, new Date('2026-04-01T00:00:00+05:30'));
    expect(out.dropped).toBe(1);
    expect(out.buffer.toString().trim().split('\n').map(l => l.split('\t')[0])).toEqual(['amazon-order-id', 'B', 'C']);
  });
});

describe('sync helpers', () => {
  it('builds contiguous windows and drops a sub-minute tail', () => {
    const w = buildWindows(new Date('2026-04-01T00:00:00Z'), new Date('2026-05-05T00:00:00Z'), 30);
    expect(w).toHaveLength(2);
    expect(+w[0].end).toBe(+w[1].start);
    expect(buildWindows(new Date(0), new Date(30 * DAY + 5_000), 30)).toHaveLength(1);
  });

  it('classifies COD vs prepaid and leaves unknown payment as null', () => {
    expect(paymentMethodOf({ payment: { paymentExecutions: [{ paymentMethod: 'CashOnDelivery' }] } })).toBe('COD');
    expect(paymentMethodOf({ payment: { paymentExecutions: [{ paymentMethod: 'Standard' }] } })).toBe('PREPAID');
    expect(paymentMethodOf({ payment: { paymentExecutions: [{ paymentMethod: 'Standard' }, { paymentMethod: 'CashOnDelivery' }] } })).toBe('COD');
    expect(paymentMethodOf({})).toBeNull();
  });

  it('parses reimbursements, keeps several per order and skips rows without an id', () => {
    const text = [
      'approval-date\treimbursement-id\tcase-id\tamazon-order-id\treason\tsku\tfnsku\tasin\tproduct-name\tcondition\tcurrency-unit\tamount-per-unit\tamount-total\tquantity-reimbursed-cash\tquantity-reimbursed-inventory\tquantity-reimbursed-total\toriginal-reimbursement-id\toriginal-reimbursement-type',
      '2026-04-05T10:00:00+00:00\tR1\tC1\t111-1\tLOST\tA\tX1\tB0\tName\tSellable\tINR\t100.5\t201.0\t2\t0\t2\t\t',
      '2026-04-06T10:00:00+00:00\tR1\tC1\t111-1\tLOST\tB\tX2\tB1\tName2\tSellable\tINR\t50\t50\t1\t0\t1\t\t',
      '2026-04-06T10:00:00+00:00\t\tC1\t111-2\tLOST\tB\t\t\t\t\tINR\t50\t50\t1\t0\t1\t\t',
    ].join('\n');
    const { rows, skipped } = parseReimbursements(text);
    expect(rows).toHaveLength(2);
    expect(skipped).toBe(1);
    expect(rows[0]).toMatchObject({ reimbursement_id: 'R1', sku: 'A', amount_total: 201, quantity_total: 2 });
  });

  it('computes the last weekly slot in IST', () => {
    // Monday 03:00 IST = Sunday 21:30 UTC
    expect(lastScheduledAt(new Date('2026-12-16T12:00:00Z'), 1, 3).toISOString()).toBe('2026-12-13T21:30:00.000Z');
    expect(lastScheduledAt(new Date('2026-12-13T21:00:00Z'), 1, 3).toISOString()).toBe('2026-12-06T21:30:00.000Z');
  });

  it('counts data rows and raises on a handler error', async () => {
    expect(rowCount(Buffer.from('h\n'))).toBe(0);
    expect(rowCount(Buffer.from('h\na\nb\n'))).toBe(2);
    await expect(invokeUploadHandler(async (req, res) => res.status(400).json({ error: 'bad file' }), Buffer.from('x'), 'f.tsv')).rejects.toThrow('bad file');
  });
});

describe('sync engine', () => {
  it('imports each window once, advances the cursor, and a second run fetches nothing already done', async () => {
    const pool = fakePool();
    const { engine, fetchReport, handlers } = makeEngine(pool);
    const until = new Date('2026-06-01T00:00:00Z');
    const first = await engine.run({ trigger: 'manual', streams: ['orders'], until });
    expect(first.status).toBe('ok');
    expect(pool.reconciled).toEqual(['flags', 'fnsku']); // return flags + FNSKU re-applied once per run
    const calls = fetchReport.mock.calls.length;
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(handlers.amazonOrderReportsHandler).toHaveBeenCalledTimes(calls);
    expect(+pool.cursors.get('orders')).toBe(+until);

    const second = await engine.run({ trigger: 'manual', streams: ['orders'], until });
    expect(second.status).toBe('ok');
    expect(fetchReport).toHaveBeenCalledTimes(calls); // nothing refetched
    // a later run only asks for the new slice
    await engine.run({ trigger: 'manual', streams: ['orders'], until: new Date('2026-06-09T00:00:00Z') });
    expect(fetchReport).toHaveBeenCalledTimes(calls + 1);
    expect(new Date(fetchReport.mock.calls.at(-1)[0].dataStartTime)).toEqual(until);
  });

  it('stops a stream at the first failed window, keeps the cursor behind it, and resumes there', async () => {
    const pool = fakePool();
    let n = 0;
    const { engine, fetchReport } = makeEngine(pool);
    fetchReport.mockImplementation(async () => { n += 1; if (n === 2) throw new Error('quota'); return { status: 'DONE', buffer: Buffer.from(TSV), reportId: 'R' }; });
    const until = new Date('2026-07-01T00:00:00Z'); // 4 windows of 30 days from the 1 April floor
    const first = await engine.run({ streams: ['orders'], until });
    expect(first.status).toBe('partial');
    expect(first.summary.orders.failed).toMatch(/quota/);
    expect(+pool.cursors.get('orders')).toBeLessThan(+until); // behind the failed window
    expect(+pool.cursors.get('orders')).toBeGreaterThan(+new Date('2026-04-01T00:00:00Z'));
    const afterFail = fetchReport.mock.calls.length;
    const second = await engine.run({ streams: ['orders'], until });
    expect(second.status).toBe('ok');
    expect(fetchReport.mock.calls.length - afterFail).toBe(3); // the failed window and the two after it; window 1 is not refetched
    expect(+pool.cursors.get('orders')).toBe(+until);
  });

  it('treats a CANCELLED (no data) report as an empty, completed window', async () => {
    const pool = fakePool(); pool.cursors.set('orders', new Date('2026-04-20T00:00:00Z'));
    const fetchReport = vi.fn(async () => ({ status: 'CANCELLED', buffer: null, reportId: 'R' }));
    const { engine, handlers } = makeEngine(pool, { client: { fetchReport } });
    const r = await engine.run({ streams: ['returns_fba'], until: new Date('2026-04-20T00:00:00Z') });
    expect(r.status).toBe('ok');
    expect(fetchReport).toHaveBeenCalled(); // the window was really requested
    expect(+pool.cursors.get('returns_fba')).toBe(+new Date('2026-04-20T00:00:00Z')); // and counted as done
    expect(handlers.amazonFbaReturnsHandler).not.toHaveBeenCalled();
  });

  it('keeps a dependent stream behind the stored orders cursor even when orders is not in the run', async () => {
    const pool = fakePool(); // no orders cursor yet: nothing may be written onto orders that do not exist
    const { engine, fetchReport } = makeEngine(pool);
    const r = await engine.run({ streams: ['returns_fba'], until: new Date('2026-04-20T00:00:00Z') });
    expect(r.status).toBe('ok');
    expect(fetchReport).not.toHaveBeenCalled();
  });

  it('does not let returns run past the orders that failed to sync', async () => {
    const pool = fakePool();
    const seen = [];
    const fetchReport = vi.fn(async ({ reportType, dataStartTime }) => {
      seen.push(`${reportType.includes('ALL_ORDERS') ? 'orders' : 'returns'}@${dataStartTime.slice(0, 10)}`);
      if (reportType.includes('ALL_ORDERS')) throw new Error('outage');
      return { status: 'DONE', buffer: Buffer.from(TSV), reportId: 'R' };
    });
    const { engine } = makeEngine(pool, { client: { fetchReport } });
    const r = await engine.run({ streams: ['orders', 'returns_fba'], until: new Date('2026-05-20T00:00:00Z') });
    expect(r.status).toBe('partial');
    expect(seen.every(s => s.startsWith('orders'))).toBe(true); // returns never fetched while the orders cursor is behind
    expect(pool.cursors.has('returns_fba')).toBe(false);
  });

  it('does not run twice at once', async () => {
    const pool = fakePool(); pool.lockClient.locked = false;
    const { engine, fetchReport } = makeEngine(pool);
    expect(await engine.run({ streams: ['orders'] })).toMatchObject({ skipped: expect.any(String) });
    expect(fetchReport).not.toHaveBeenCalled();
    expect(pool.lockClient.release).toHaveBeenCalled();
  });
});

describe('settlement history from Finances events', () => {
  const amt = n => ({ CurrencyCode: 'INR', CurrencyAmount: n });
  const GROUP = { FinancialEventGroupId: 'G1', ProcessingStatus: 'Closed', FinancialEventGroupStart: '2026-04-02T05:00:00Z', FinancialEventGroupEnd: '2026-04-09T05:00:00Z', FundTransferDate: '2026-04-09T05:00:00Z', OriginalTotal: amt(525) };
  const EVENTS = { ShipmentEventList: [{ AmazonOrderId: '171-1-2', PostedDate: '2026-04-03T00:00:00Z', ShipmentItemList: [{ SellerSKU: 'A', OrderItemId: '1', QuantityShipped: 1, ItemChargeList: [{ ChargeType: 'Principal', ChargeAmount: amt(500) }, { ChargeType: 'Tax', ChargeAmount: amt(25) }] }] }] };
  const build = ({ reports = [], stored = [{ settlement_id: '28000000001', filename: 'spapi-finances-28000000001.tsv' }], group = GROUP } = {}) => {
    const pool = fakePool(); pool.storedSettlements = () => stored;
    const processAmazonSettlementWorkbook = vi.fn(async () => ({ linesInserted: 2, total: 2 }));
    const client = {
      reports: { list: vi.fn(async () => ({ reports })) },
      finances: { groups: vi.fn(async () => ({ payload: { FinancialEventGroupList: [group] } })), eventsByGroup: vi.fn(async () => ({ payload: { FinancialEvents: EVENTS } })) },
    };
    const engine = createSyncEngine({ pool, client, handlers: { processAmazonSettlementWorkbook }, log: { error() {} }, env: { AMAZON_SYNC_FLOOR: '2026-04-01' }, now: () => new Date('2026-12-16T12:00:00Z') });
    return { pool, engine, client, processAmazonSettlementWorkbook };
  };

  it('rebuilds a settlement it built itself earlier, in place, from the events', async () => {
    const { engine, processAmazonSettlementWorkbook, pool } = build();
    const r = await engine.run({ streams: ['settlements_history'] });
    expect(r.status).toBe('ok');
    const call = processAmazonSettlementWorkbook.mock.calls[0][0];
    expect(call.filename).toContain('28000000001');
    const text = call.buffer.toString('utf8');
    expect(text).toContain('28000000001	');
    expect(text).toContain('Principal');
    expect(pool.cursors.has('settlements_history')).toBe(true);
  });

  it('leaves a settlement alone when Amazon still lists its V2 report (that exact file is used instead)', async () => {
    const { engine, processAmazonSettlementWorkbook } = build({ reports: [{ dataStartTime: '2026-04-02T05:00:00+00:00' }] });
    expect((await engine.run({ streams: ['settlements_history'] })).status).toBe('ok');
    expect(processAmazonSettlementWorkbook).not.toHaveBeenCalled();
  });

  it('keeps a settlement that came from a real V2 file: verified, never replaced', async () => {
    const { engine, processAmazonSettlementWorkbook, pool } = build({ stored: [{ settlement_id: '28000000001', filename: 'Settlement_April.txt' }] });
    expect((await engine.run({ streams: ['settlements_history'] })).status).toBe('ok');
    expect(processAmazonSettlementWorkbook).not.toHaveBeenCalled();
    expect(pool.cursors.has('settlements_history')).toBe(true);
  });

  it("fills a period nobody uploaded under Amazon's own group id", async () => {
    const { engine, processAmazonSettlementWorkbook } = build({ stored: [] });
    expect((await engine.run({ streams: ['settlements_history'] })).status).toBe('ok');
    const call = processAmazonSettlementWorkbook.mock.calls[0][0];
    expect(call.filename).toBe('spapi-finances-G1.tsv');
    expect(call.buffer.toString('utf8')).toContain('G1\t');
  });

  it('refuses an ambiguous match and keeps the cursor behind it', async () => {
    const { engine, processAmazonSettlementWorkbook, pool } = build({ stored: [{ settlement_id: 'a', filename: 'x' }, { settlement_id: 'b', filename: 'y' }] });
    const r = await engine.run({ streams: ['settlements_history'] });
    expect(r.status).toBe('partial');
    expect(r.summary.settlements_history.failed).toMatch(/ambiguous/);
    expect(processAmazonSettlementWorkbook).not.toHaveBeenCalled();
    expect(pool.cursors.has('settlements_history')).toBe(false);
  });

  it('refuses lines that do not add up to the group total', async () => {
    const { engine, processAmazonSettlementWorkbook } = build({ group: { ...GROUP, OriginalTotal: amt(999) } });
    const r = await engine.run({ streams: ['settlements_history'] });
    expect(r.summary.settlements_history.failed).toMatch(/refusing to ingest/);
    expect(processAmazonSettlementWorkbook).not.toHaveBeenCalled();
  });

  it('a real V2 report removes the Finances-built settlement for the same period first', async () => {
    const pool = fakePool(); pool.financesBuilt = () => [{ settlement_id: 'G1' }];
    const processAmazonSettlementWorkbook = vi.fn(async () => ({ linesInserted: 1, total: 1 }));
    const client = { reports: { list: vi.fn(async () => ({ reports: [{ reportId: 'R9', reportDocumentId: 'D9', dataStartTime: '2026-04-02T05:00:00+00:00', dataEndTime: '2026-04-09T05:00:00+00:00' }] })) }, downloadReport: vi.fn(async () => Buffer.from('x')) };
    const engine = createSyncEngine({ pool, client, handlers: { processAmazonSettlementWorkbook }, log: { error() {} }, env: { AMAZON_SYNC_FLOOR: '2026-04-01' }, now: () => new Date('2026-12-16T12:00:00Z') });
    expect((await engine.run({ streams: ['settlements'] })).status).toBe('ok');
    expect(pool.deleted).toEqual(['G1', 'G1']); // lines, then the header row
    expect(processAmazonSettlementWorkbook).toHaveBeenCalledTimes(1);
  });
});

describe('scheduler', () => {
  const poolWith = rows => ({ query: vi.fn(async () => ({ rows })) });
  const now = new Date('2026-12-16T12:00:00Z'); // after Monday 03:00 IST of that week

  it('is due when the weekly slot passed with no run, not when one ok/running run exists, and retries errors after 2 hours', async () => {
    expect(await syncIsDue(poolWith([]), now)).toBe(true);
    expect(await syncIsDue(poolWith([{ status: 'ok', started_at: '2026-12-14T00:00:00Z' }]), now)).toBe(false);
    expect(await syncIsDue(poolWith([{ status: 'running', started_at: '2026-12-16T11:00:00Z' }]), now)).toBe(false);
    expect(await syncIsDue(poolWith([{ status: 'error', started_at: '2026-12-16T11:00:00Z' }]), now)).toBe(false);
    // a run left 'running' by a process that died more than 12 h ago must not block the week's slot
    expect(await syncIsDue(poolWith([{ status: 'running', started_at: '2026-12-15T17:00:00Z' }]), now)).toBe(true);
    expect(await syncIsDue(poolWith([{ status: 'error', started_at: '2026-12-16T09:00:00Z' }]), now)).toBe(true);
  });

  it('stays off unless AMAZON_SYNC_ENABLED is set', () => {
    expect(startAmazonSyncScheduler({ pool: {}, engine: {}, runInBackground: vi.fn(), env: {} })).toBeNull();
    const timer = startAmazonSyncScheduler({ pool: poolWith([{ status: 'ok', started_at: '2026-12-14T00:00:00Z' }]), engine: {}, runInBackground: vi.fn(), env: { AMAZON_SYNC_ENABLED: 'true' } });
    expect(timer).not.toBeNull();
    clearInterval(timer);
  });
});

describe('schema migration', () => {
  it('is additive and idempotent SQL', async () => {
    const sql = [];
    await applyAmazonSpApiSchema({ query: async s => { sql.push(s); } });
    const text = sql.join('\n');
    expect(AMAZON_SPAPI_SCHEMA_VERSION).toBe('2026.12.amazon-spapi-1');
    expect(text).not.toMatch(/DROP |TRUNCATE|DELETE FROM/i);
    expect(text).toMatch(/UNIQUE \(stream, window_start, window_end\)/);
    expect(text).toMatch(/ADD COLUMN IF NOT EXISTS payment_method/);
  });
});

describe('payments catch-up scheduling', () => {
  const now = new Date('2026-12-16T12:00:00Z');
  const ago = ms => new Date(+now - ms);
  const poolWith = row => ({ query: vi.fn(async () => ({ rows: [{ payments_through: null, orders_through: ago(DAY), running: 0, last_status: null, last_at: null, ...row }] })) });

  it('starts when payments is far behind and nothing else is running', async () => {
    expect(await paymentsCatchUpDue(poolWith({}), now)).toBe(true);
    expect(await paymentsCatchUpDue(poolWith({ payments_through: ago(10 * DAY) }), now)).toBe(true);
  });
  it('stays quiet once caught up, while running, or before orders have ever synced', async () => {
    expect(await paymentsCatchUpDue(poolWith({ payments_through: ago(2 * DAY) }), now)).toBe(false);
    expect(await paymentsCatchUpDue(poolWith({ running: 1 }), now)).toBe(false);
    expect(await paymentsCatchUpDue(poolWith({ orders_through: null }), now)).toBe(false);
  });
  it('waits 15 minutes after a good pass and 2 hours after a failed one', async () => {
    expect(await paymentsCatchUpDue(poolWith({ last_status: 'ok', last_at: ago(5 * 60_000) }), now)).toBe(false);
    expect(await paymentsCatchUpDue(poolWith({ last_status: 'ok', last_at: ago(20 * 60_000) }), now)).toBe(true);
    expect(await paymentsCatchUpDue(poolWith({ last_status: 'partial', last_at: ago(3_600_000) }), now)).toBe(false);
    expect(await paymentsCatchUpDue(poolWith({ last_status: 'partial', last_at: ago(3 * 3_600_000) }), now)).toBe(true);
  });
});
