/**
 * Read-only SP-API probe: `node scripts/amazon-spapi-probe.js [--only=auth,finances,orders,reports] [--since=2026-04-01]`
 *
 * Settles what the Amazon docs leave unverified (retention, report columns, fee
 * vocabulary, COD fields). It prints STRUCTURE only: field names, counts, date
 * ranges and fee labels. It never prints order ids, buyer data, amounts or
 * credentials, so its output can be pasted into a ticket.
 */
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSpApiClient, DEFAULT_ENDPOINT } from '../services/amazonSpApi/client.js';
import { createCredentialProvider } from '../services/amazonSpApi/secrets.js';

const here = path.dirname(fileURLToPath(import.meta.url));
for (const p of [path.join(here, '../.env'), path.join(here, '../../.env')]) dotenv.config({ path: p });

const args = Object.fromEntries(process.argv.slice(2).map(a => a.replace(/^--/, '').split('=')));
const only = new Set(String(args.only || 'auth,finances,orders,reports').split(','));
const since = new Date(`${args.since || '2026-04-01'}T00:00:00+05:30`);
const DAY = 86_400_000;

const client = createSpApiClient({
  getCredentials: createCredentialProvider(),
  endpoint: process.env.SP_API_ENDPOINT || DEFAULT_ENDPOINT,
});

/** Key tree with leaf types; values are never included. */
function shape(value, depth = 0) {
  if (Array.isArray(value)) return value.length ? [shape(value[0], depth + 1)] : [];
  if (value && typeof value === 'object') {
    if (depth > 4) return '{…}';
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, shape(value[k], depth + 1)]));
  }
  return value === null ? 'null' : typeof value;
}
const out = (title, data) => console.log(`\n=== ${title}\n${typeof data === 'string' ? data : JSON.stringify(data, null, 1)}`);
const safe = async (title, fn) => {
  try { await fn(); } catch (e) { out(`${title} — FAILED`, `${e.name}: ${e.message}`); }
};
const windows = (from, to, days) => {
  const list = [];
  for (let s = +from; s < +to; s += days * DAY) list.push([new Date(s), new Date(Math.min(s + days * DAY, +to))]);
  return list;
};
const headerOf = buffer => buffer.toString('utf8').split(/\r?\n/, 1)[0].split('\t');
const rowCount = buffer => Math.max(0, buffer.toString('utf8').split(/\r?\n/).filter(Boolean).length - 1);

if (only.has('auth')) {
  await safe('auth', async () => {
    const r = await client.reports.list({ reportTypes: 'GET_V2_SETTLEMENT_REPORT_DATA_FLAT_FILE_V2', pageSize: 100 });
    const dates = (r.reports || []).map(x => x.dataStartTime).filter(Boolean).sort();
    out('auth OK; settlement V2 reports listable via getReports', { count: (r.reports || []).length, oldest: dates[0], newest: dates.at(-1), hasNextPage: Boolean(r.nextToken) });
  });
}

if (only.has('finances')) {
  await safe('finances', async () => {
    const now = new Date(Date.now() - 5 * 60_000);
    let groups = [];
    for (const [from, to] of windows(since, now, 170)) {
      let token = null;
      do {
        const r = await client.finances.groups(token ? { NextToken: token } : { FinancialEventGroupStartedAfter: from.toISOString(), FinancialEventGroupStartedBefore: to.toISOString(), MaxResultsPerPage: 100 });
        groups.push(...(r.payload?.FinancialEventGroupList || []));
        token = r.payload?.NextToken || null;
      } while (token);
    }
    const starts = groups.map(g => g.FinancialEventGroupStart).filter(Boolean).sort();
    out('finances: event groups since cutoff', {
      groups: groups.length, closed: groups.filter(g => g.ProcessingStatus === 'Closed').length, earliestStart: starts[0], latestStart: starts.at(-1),
      groupShape: shape(groups[0] || {}), traceIdLooksNumeric: groups.slice(0, 5).map(g => /^\d{8,}$/.test(String(g.TraceId ?? ''))),
    });
    const closed = groups.filter(g => g.ProcessingStatus === 'Closed').sort((a, b) => String(a.FinancialEventGroupStart).localeCompare(b.FinancialEventGroupStart));
    for (const group of [closed[0], closed.at(-1)].filter(Boolean)) {
      const lists = {}; const charges = new Set(); const fees = new Set(); const adjustmentTypes = new Set(); const itemKeys = new Set();
      let token = null; let pages = 0;
      do {
        const r = await client.finances.eventsByGroup(group.FinancialEventGroupId, token ? { NextToken: token } : { MaxResultsPerPage: 100 });
        const ev = r.payload?.FinancialEvents || {};
        for (const [k, v] of Object.entries(ev)) lists[k] = (lists[k] || 0) + (Array.isArray(v) ? v.length : 0);
        for (const e of [...(ev.ShipmentEventList || []), ...(ev.RefundEventList || [])]) {
          for (const it of [...(e.ShipmentItemList || []), ...(e.ShipmentItemAdjustmentList || [])]) {
            Object.keys(it).forEach(k => itemKeys.add(k));
            for (const k of ['ItemChargeList', 'ItemChargeAdjustmentList']) (it[k] || []).forEach(c => charges.add(`${k}:${c.ChargeType}`));
            for (const k of ['ItemFeeList', 'ItemFeeAdjustmentList']) (it[k] || []).forEach(c => fees.add(`${k}:${c.FeeType}`));
          }
          ['ShipmentFeeList', 'ShipmentFeeAdjustmentList', 'OrderFeeList', 'OrderChargeList'].forEach(k => (e[k] || []).forEach(c => fees.add(`${k}:${c.FeeType ?? c.ChargeType}`)));
        }
        for (const a of ev.AdjustmentEventList || []) adjustmentTypes.add(a.AdjustmentType);
        token = r.payload?.NextToken || null; pages += 1;
      } while (token && pages < 200);
      out(`finances: events of closed group started ${String(group.FinancialEventGroupStart).slice(0, 10)}`, { pages, eventListCounts: lists, shipmentItemKeys: [...itemKeys].sort(), chargeTypes: [...charges].sort(), feeTypes: [...fees].sort(), adjustmentTypes: [...adjustmentTypes].sort() });
    }
  });
}

if (only.has('orders')) {
  await safe('orders', async () => {
    const created = new Date(+since).toISOString();
    const r = await client.orders.search({ createdAfter: created, createdBefore: new Date(+since + 3 * DAY).toISOString(), maxResultsPerPage: 20, includedData: 'PAYMENT,PROCEEDS,FULFILLMENT,CANCELLATION' });
    const orders = r.orders || [];
    const methods = {}; const statuses = {}; const proceeds = new Set();
    for (const o of orders) {
      for (const p of o.payment?.paymentExecutions || []) methods[p.paymentMethod] = (methods[p.paymentMethod] || 0) + 1;
      for (const i of o.orderItems || []) (i.proceeds?.breakdowns || []).forEach(b => proceeds.add(b.type));
      statuses[o.fulfillment?.fulfillmentStatus ?? 'n/a'] = (statuses[o.fulfillment?.fulfillmentStatus ?? 'n/a'] || 0) + 1;
    }
    out('orders v2026-01-01 searchOrders (first 3 days from cutoff, one page)', { returned: orders.length, hasNext: Boolean(r.pagination?.nextToken), paymentMethods: methods, statuses, proceedsBreakdownTypes: [...proceeds], orderShape: shape(orders[0] || {}) });
  });
}

if (only.has('reports')) {
  const probes = [
    ['GET_FLAT_FILE_ALL_ORDERS_DATA_BY_ORDER_DATE_GENERAL', 7],
    ['GET_FBA_FULFILLMENT_CUSTOMER_RETURNS_DATA', 30],
    ['GET_FLAT_FILE_RETURNS_DATA_BY_RETURN_DATE', 30],
    ['GET_FBA_REIMBURSEMENTS_DATA', 30],
  ];
  for (const [reportType, days] of probes) {
    await safe(reportType, async () => {
      const result = await client.fetchReport({ reportType, dataStartTime: since.toISOString(), dataEndTime: new Date(+since + days * DAY).toISOString() });
      out(`report ${reportType} (${days}d window from cutoff)`, result.status === 'DONE' ? { status: 'DONE', rows: rowCount(result.buffer), header: headerOf(result.buffer) } : { status: result.status, note: 'no data or not available for this window' });
    });
  }
}
console.log('\nprobe finished');
