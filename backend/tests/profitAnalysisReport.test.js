import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// GET /api/profit-analysis against a mocked pool. The mock evaluates the money
// expression each query selects (SUM over one fixture order), so these tests
// check the SQL the route really sends (NET_CASH_SQL, SETT_FEE_SQL), not
// numbers the mock invents.
const mocks = vi.hoisted(() => ({ sql: [], order: null, charges: [], chargesError: null, answer: null }));

vi.mock('../db/index.js', async (importOriginal) => ({
  ...(await importOriginal()),
  isDbConfigured: async () => true,
  getPool: () => {
    const query = async (sql) => mocks.answer(sql);
    return { query, connect: async () => ({ query, release: () => {} }) };
  },
}));

const { default: dataRouter, PUSH_REPORT_SQL } = await import('../routes/data.js');
const { CHARGE_FEE_KEYS, COGS_JOINS, COGS_TOTAL_SQL, NET_CASH_SQL, applyChargesConfig } = await import('../services/settlementSql.js');
const { invalidateReportCache } = await import('../services/reportCache.js');

const MONEY_ALIASES = [
  'bankReceived', 'refunds', 'netBank', 'fkTotalFees', 'franchiseFee', 'commission', 'fixedFee', 'collectionFee',
  'pickPack', 'shipping', 'reverseShipping', 'tcs', 'tds', 'gstOnFees',
];
// GROUPING() numbers of the totals query: summary, trend, category, zone, account. The SKU query names its rows by kind.
const PNL_SETS = [15, 7, 11, 13, 30];

// The SELECT-list expression a query aliases AS <alias> (SQL comments removed); `last` takes the innermost one.
function selectedExpression(sql, alias, last = false) {
  const matches = [...sql.matchAll(new RegExp(`\\bAS\\s+"?${alias}"?(?=[\\s,]|$)`, 'g'))];
  const match = last ? matches.at(-1) : matches[0];
  if (!match) return null;
  let depth = 0;
  for (let i = match.index - 1; i >= 0; i -= 1) {
    const ch = sql[i];
    if (ch === ')') depth += 1;
    if (ch === '(') depth -= 1;
    if (depth === 0 && ch === ',') return sql.slice(i + 1, match.index);
    if (depth === 0 && /SELECT$/i.test(sql.slice(Math.max(0, i - 5), i + 1))) return sql.slice(i + 1, match.index);
  }
  return null;
}

// SUM over one order is the order's own value; only COALESCE, CASE WHEN
// o.marketplace = '...', s.<column>, + and - are understood.
function evaluate(expr, order) {
  const js = expr
    .replace(/CASE\s+WHEN\s+o\.marketplace\s*=\s*'(\w+)'\s+THEN\s+([\s\S]+?)\s+ELSE\s+([\s\S]+?)\s+END/g,
      "(o.marketplace === '$1' ? ($2) : ($3))")
    .replace(/\bCOALESCE\(/g, 'coalesce(')
    .replace(/\bSUM\(/g, '(');
  if (!/^[\s\w.()+\-*,'?:=]*$/.test(js)) throw new Error(`Cannot evaluate SQL: ${expr}`);
  const coalesce = (...values) => values.find(value => value != null) ?? null;
  return Function('s', 'o', 'coalesce', `return (${js});`)(order.s, order.o, coalesce);
}

function staticColumns(order) {
  const revenue = String(order.o.final_invoice_amount);
  const cogs = String(order.cogs);
  return {
    totalOrders: '1', orders: '1', units: '1', returns: '0',
    grossRevenue: revenue, revenue, totalRevenue: revenue, totalSaleAmount: revenue,
    cogs, cogsPerUnit: cogs,
    period: '2026-11', category: 'Kurtas', sku: 'SKU-1', masterSku: 'VB-1', vbExportSku: 'VB-1',
    sellerAccount: 'default', shippingZone: 'local', weightSlab: '0.5', listingCount: '1', listingSkus: ['SKU-1'],
    commission: '0', fixedFee: '0', collectionFee: '0',
    unmergedSkuCount: '0', unmergedOrderCount: '0', unmergedRevenue: '0',
    unsettledCount: '0', unsettledAmount: '0',
  };
}

mocks.answer = async (rawSql) => {
  const sql = String(rawSql).replace(/--[^\n]*/g, '');
  mocks.sql.push(sql);
  if (/pg_stat_user_tables/.test(sql)) return { rows: [{ version: '1' }] };
  if (/FROM charges_config/.test(sql)) {
    if (mocks.chargesError) throw mocks.chargesError;
    return { rows: mocks.charges };
  }
  const row = staticColumns(mocks.order);
  if (/grain AS \(/.test(sql)) {
    // The money expressions are the ones the grain (the first select) adds up from order rows.
    for (const alias of MONEY_ALIASES) row[alias] = String(evaluate(selectedExpression(sql, alias), mocks.order));
    return { rows: /AS set_id/.test(sql) ? PNL_SETS.map(set_id => ({ ...row, set_id })) : ['sku', 'vbSku'].map(kind => ({ ...row, kind })) };
  }
  // /summary adds up grouped subqueries: read the money expression the innermost one selects.
  for (const alias of ['totalCommission', 'totalFees', 'bankReceived', 'totalRefunds']) {
    const outer = selectedExpression(sql, alias);
    const inner = /^\s*COALESCE\(SUM\((\w+)\), 0\)\s*$/.exec(outer || '');
    const expr = inner ? selectedExpression(sql, inner[1], true) : outer;
    if (expr != null) row[alias] = String(evaluate(expr, mocks.order));
  }
  return { rows: [row] };
};

const FEES = {
  commission: 100, fixed_fee: 10, collection_fee: 20, pick_pack_fee: 30, shipping_fee: 40,
  reverse_shipping: 5, franchise_fee: 7, tcs: 3, tds: 2, gst_on_mp_fees: 18, other_fee: 4,
};
const FEE_TOTAL = 239;
const order = (marketplace, s = {}) => ({
  o: { marketplace, final_invoice_amount: 1500 },
  s: { net_bank: 1000, refund_amount: 200, ...FEES, ...s },
  cogs: 300,
});
const seeded = (key, enabled = true) => ({ key, label: key, source: 'data', enabled, custom_type: null, custom_value: null });
const custom = (key, customType, value, enabled = true) => ({
  key, label: `Secret label ${key}`, source: 'custom', enabled, custom_type: customType, custom_value: value,
});

let server;
let base;

beforeAll(async () => {
  const app = express();
  app.use('/api', dataRouter);
  server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;
});

afterAll(() => new Promise(resolve => server.close(resolve)));

beforeEach(() => {
  invalidateReportCache();
  mocks.sql = [];
  mocks.order = order('flipkart');
  mocks.charges = [seeded('commission'), seeded('tcs')];
  mocks.chargesError = null;
});

async function report(query = '') {
  const res = await fetch(`${base}/profit-analysis${query}`);
  return { res, body: await res.json() };
}

describe('NET_CASH_SQL', () => {
  it('deducts refunds for Myntra only: Flipkart and Amazon bank already nets them', () => {
    expect(evaluate(NET_CASH_SQL, order('flipkart'))).toBe(1000);
    expect(evaluate(NET_CASH_SQL, order('amazon'))).toBe(1000);
    expect(evaluate(NET_CASH_SQL, order('myntra'))).toBe(800);
    expect(evaluate(NET_CASH_SQL, order('myntra', { refund_amount: null }))).toBe(1000);
    expect(evaluate(NET_CASH_SQL, { o: { marketplace: 'myntra' }, s: {} })).toBe(0);
  });

  it('push-report stores the same Net Bank in reconciliation_reports.net_settlement', () => {
    const netSettlement = selectedExpression(PUSH_REPORT_SQL, 'net_settlement');
    expect(evaluate(netSettlement, order('flipkart'))).toBe(1000);
    expect(evaluate(netSettlement, order('myntra'))).toBe(800);
  });

  it('no backend SQL subtracts refund_amount from net_bank for every marketplace', () => {
    const bankLessRefund = /net_bank\s*,\s*0\s*\)\s*-\s*COALESCE\(\s*(?:\w+\.)?refund_amount/;
    for (const dir of ['routes', 'services', 'db']) {
      for (const file of fs.readdirSync(path.resolve(dir)).filter(name => name.endsWith('.js'))) {
        expect(fs.readFileSync(path.resolve(dir, file), 'utf8'), `${dir}/${file}`).not.toMatch(bankLessRefund);
      }
    }
  });
});

describe('GET /profit-analysis money', () => {
  it('sums the 10 settlement fee components, franchise included, in every grouping', async () => {
    const { res, body } = await report();
    expect(res.status).toBe(200);
    expect(body.summary.fkTotalFees).toBe(FEE_TOTAL);
    expect(body.summary.fees.franchiseFee).toBe(7);
    expect(body.summary.fees).not.toHaveProperty('gstOnMpFees');
    expect(body).not.toHaveProperty('fees');
    for (const group of ['trend', 'byCategory', 'bySkuTop', 'byVbSku', 'byAccount', 'byZone']) {
      expect(+body[group][0].fkTotalFees, group).toBe(FEE_TOTAL);
    }
    const feeQueries = mocks.sql.filter(sql => /AS "fkTotalFees"/.test(sql));
    expect(feeQueries).toHaveLength(2);
    for (const sql of feeQueries) expect(selectedExpression(sql, 'fkTotalFees')).toContain('franchise_fee');

    const data = fs.readFileSync(path.resolve('routes/data.js'), 'utf8');
    expect(data).not.toMatch(/const SETT_FEE_SQL/);
    expect(data).toMatch(/import \{[^}]*\bSETT_FEE_SQL\b[^}]*\} from '\.\.\/services\/settlementSql\.js'/);
  });

  it('a Flipkart order keeps its full bank settlement as Net Bank: refunds are already netted', async () => {
    const { body } = await report();
    expect(body.summary).toMatchObject({ bankReceived: 1000, totalRefunds: 200, netBank: 1000, grossProfit: 700 });
    for (const group of ['trend', 'byCategory', 'bySkuTop', 'byVbSku', 'byAccount', 'byZone']) {
      expect(body[group][0], group).toMatchObject({ bankReceived: 1000, refunds: 200, netBank: 1000, grossProfit: 700 });
    }
  });

  it('a Myntra order deducts its refund once: net bank 800, gross profit 500', async () => {
    mocks.order = order('myntra');
    const { body } = await report();
    expect(body.summary).toMatchObject({ bankReceived: 1000, netBank: 800, grossProfit: 500 });
    for (const group of ['trend', 'byCategory', 'bySkuTop', 'byVbSku', 'byAccount', 'byZone']) {
      expect(body[group][0], group).toMatchObject({ bankReceived: 1000, refunds: 200, netBank: 800, grossProfit: 500 });
    }
    expect(body.byVbSku[0]).toMatchObject({ units: 1, gpPerUnit: 500, cogsPerUnit: 300, listingCount: 1, listingSkus: ['SKU-1'] });
    expect(body.bySkuTop[0]).toMatchObject({ gpPerUnit: 500, cogsPerUnit: 300, hasCogs: true });
    const netBankQueries = mocks.sql.filter(sql => /AS "netBank"/.test(sql));
    expect(netBankQueries).toHaveLength(2);
    for (const sql of netBankQueries) expect(sql).toContain(`SUM(${NET_CASH_SQL})`);
  });

  it('gives one row per VB EXPORT SKU whose unit COGS is its total COGS / units', async () => {
    const answer = mocks.answer;
    mocks.answer = async (sql) => {
      const res = await answer(sql);
      // Two units of one VB SKU; a stale per-row unit COGS must not be used.
      if (/AS "vbExportSku"/.test(sql)) res.rows = res.rows.map(row => ({ ...row, units: '2', cogsPerUnit: '999' }));
      return res;
    };
    try {
      const { body } = await report();
      expect(body.byVbSku).toHaveLength(1);
      expect(body.byVbSku[0]).toMatchObject({ units: 2, cogs: 300, cogsPerUnit: 150 });
      const vbSql = mocks.sql.find(sql => /AS "vbExportSku"/.test(sql));
      expect(vbSql).not.toMatch(/AS "cogsPerUnit"/);
      const groupBys = vbSql.match(/GROUP BY .*/g);
      expect(groupBys).toEqual(['GROUP BY 1, 2', expect.stringMatching(/^GROUP BY "masterSku" ORDER BY/)]);
    } finally {
      mocks.answer = answer;
    }
  });

  it('resolves COGS with the shared COGS_TOTAL_SQL in every grouping, as order_items_summary does', async () => {
    await report();
    // order_items_summary.net_profit uses the same constants (schemaInitLocking.test.js), so the two cannot drift.
    const cogsQueries = mocks.sql.filter(sql => /AS "?cogs"?[\s,]/.test(sql));
    expect(cogsQueries).toHaveLength(2);
    for (const sql of cogsQueries) {
      expect(sql).toContain(`SUM(${COGS_TOTAL_SQL})`);
      expect(sql).toContain(COGS_JOINS);
    }
  });

  it('reports net margin as net bank over revenue', async () => {
    const { body } = await report();
    expect(body.summary.netMarginPct).toBe(66.67);
    expect(body.summary.profitMarginPct).toBe(46.67);
  });

  it('matches the Dashboard fee total: /summary totalCommission + totalFees', async () => {
    const { body: profit } = await report();
    const summary = await (await fetch(`${base}/summary`)).json();
    expect(+summary.totalCommission + +summary.totalFees).toBe(profit.summary.fkTotalFees);
  });
});

describe('GET /profit-analysis charges adjustment', () => {
  it('adds back hidden fees and deducts custom charges, without custom labels', async () => {
    mocks.charges = [
      seeded('commission'),
      seeded('tcs', false),
      custom('pack', 'per_order', '5'),
      custom('ads', 'pct_revenue', '2'),
      custom('rent', 'fixed_monthly', '1000'),
      custom('legacy', null, '300'),
      custom('off', 'per_order', '999', false),
    ];
    const { res, body } = await report();
    expect(res.status).toBe(200);
    const adjustment = body.summary.chargesAdjustment;
    expect(adjustment).toMatchObject({
      applied: true,
      available: true,
      hiddenFees: [{ key: 'tcs', label: 'tcs', amount: 3 }],
      hiddenAmount: 3,
      customCount: 4,
      customAmount: 5 + 30 + 1000 + 300,
      feeTotal: FEE_TOTAL - 3 + 1335,
      netBank: 1000 + 3 - 1335,
      grossProfit: 1000 + 3 - 1335 - 300,
    });
    expect(adjustment.customByType).toEqual(expect.arrayContaining([
      { customType: 'per_order', count: 1, amount: 5 },
      { customType: 'pct_revenue', count: 1, amount: 30 },
      { customType: 'fixed_monthly', count: 1, amount: 1000 },
      { customType: 'flat', count: 1, amount: 300 },
    ]));
    expect(JSON.stringify(body)).not.toContain('Secret label');
    // Primary figures stay settlement figures.
    expect(body.summary.netBank).toBe(1000);
    expect(body.summary.fkTotalFees).toBe(FEE_TOTAL);
  });

  it('is not applied when nothing is hidden and no custom charge counts', async () => {
    const { body } = await report();
    expect(body.summary.chargesAdjustment).toMatchObject({ applied: false, available: true, hiddenAmount: 0, customAmount: 0 });
  });

  it('a failed charges read still answers 200, marks the adjustment unavailable and is not cached', async () => {
    mocks.chargesError = new Error('relation "charges_config" does not exist');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const first = await report('?probe=charges');
    expect(first.res.status).toBe(200);
    expect(first.body.summary.chargesAdjustment).toEqual({ applied: false, available: false });
    expect(first.body.summary.netBank).toBe(1000);
    const second = await report('?probe=charges');
    expect(second.res.headers.get('x-report-cache')).toBe('MISS');
    warn.mockRestore();
  });
});

describe('removed P&L endpoints', () => {
  it('GET /profit-loss and /settlement/month-pl no longer exist', async () => {
    expect((await fetch(`${base}/profit-loss`)).status).toBe(404);
    expect((await fetch(`${base}/settlement/month-pl`)).status).toBe(404);
  });
});

describe('applyChargesConfig', () => {
  const totals = { totalOrders: 2, grossRevenue: 0, netBank: 500, totalCogs: 100, fkTotalFees: 50, fees: { tcs: 10 } };

  it('returns 0 margins, not NaN, when revenue is zero', () => {
    const result = applyChargesConfig(totals, [seeded('tcs', false)]);
    expect(result).toMatchObject({ applied: true, netBank: 510, grossProfit: 410, netMarginPct: 0, profitMarginPct: 0 });
  });

  it('ignores seeded keys without a settlement column', () => {
    const result = applyChargesConfig(totals, [seeded('fk_ads', false), seeded('no_cost_emi', false)]);
    expect(result).toMatchObject({ applied: false, hiddenFees: [], hiddenAmount: 0 });
  });

  it('hides exactly the fees the Charges page lists as changing the P&L (PROFIT_FEE_COMPONENTS)', () => {
    const source = fs.readFileSync(new URL('../../frontend/src/utils/exportXlsx.js', import.meta.url), 'utf8');
    const components = [...source.matchAll(/chargeKey: '(\w+)',\s*feeKey: '(\w+)'/g)].map(([, chargeKey, feeKey]) => ({ chargeKey, feeKey }));
    expect(components).toHaveLength(10);
    // Both directions: a key added on only one side fails here.
    expect(Object.fromEntries(components.map(({ chargeKey, feeKey }) => [chargeKey, feeKey]))).toEqual(CHARGE_FEE_KEYS);
    const fees = Object.fromEntries(components.map(({ feeKey }) => [feeKey, 1]));
    const result = applyChargesConfig({ ...totals, fees }, components.map(({ chargeKey }) => seeded(chargeKey, false)));
    expect(result.hiddenFees.map(fee => fee.key)).toEqual(components.map(({ chargeKey }) => chargeKey));
  });

  it('ignores negative, zero and null custom values and disabled custom rows', () => {
    const result = applyChargesConfig(totals, [
      custom('neg', null, '-5'), custom('zero', 'fixed_monthly', '0'), custom('none', 'per_order', null),
      custom('off', null, '40', false),
    ]);
    expect(result).toMatchObject({ applied: false, customCount: 0, customAmount: 0, netBank: 500 });
  });

  it('applies a NULL-type custom charge as a flat amount, once', () => {
    const result = applyChargesConfig(totals, [custom('legacy', null, '300')]);
    expect(result.customByType).toEqual([{ customType: 'flat', count: 1, amount: 300 }]);
    expect(result).toMatchObject({ applied: true, customAmount: 300, netBank: 200, feeTotal: 350 });
  });
});
