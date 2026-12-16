/**
 * Read-only fidelity check: rebuild real settlements from Finances API events and compare them with
 * Amazon's own V2 report for the same settlement (only the last 90 days of V2 reports exist).
 *   node scripts/amazon-settlement-parity.js [--indexes=0,1,2]   (newest first)
 * Prints category totals and match rates only; no order ids or per-order amounts.
 */
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSpApiClient, DEFAULT_ENDPOINT, collectPages } from '../services/amazonSpApi/client.js';
import { createCredentialProvider } from '../services/amazonSpApi/secrets.js';
import { buildSettlementRows, mergeEventPages, SettlementMappingError } from '../services/amazonSpApi/financesToV2.js';

const here = path.dirname(fileURLToPath(import.meta.url));
for (const p of [path.join(here, '../.env'), path.join(here, '../../.env')]) dotenv.config({ path: p });
const indexes = (process.argv.find(a => a.startsWith('--indexes='))?.split('=')[1] ?? '0,1').split(',').map(Number);
const client = createSpApiClient({ getCredentials: createCredentialProvider(), endpoint: process.env.SP_API_ENDPOINT || DEFAULT_ENDPOINT });
const r2 = n => Math.round(n * 100) / 100;

const reports = (await collectPages(async token => {
  const r = await client.reports.list(token ? { nextToken: token } : { reportTypes: 'GET_V2_SETTLEMENT_REPORT_DATA_FLAT_FILE_V2', processingStatuses: 'DONE', pageSize: 100 });
  return { items: r.reports || [], next: r.nextToken };
})).sort((a, b) => b.dataStartTime.localeCompare(a.dataStartTime));

for (const index of indexes) {
  const rep = reports[index]; if (!rep) { console.log(`\n[${index}] no such report`); continue; }
  const lines = (await client.downloadReport(rep.reportDocumentId)).toString('utf8').split(/\r?\n/).filter(Boolean).map(l => l.split('\t'));
  const h = lines[0]; const col = n => h.indexOf(n); const summary = lines[1];
  const total = Number(summary[col('total-amount')]); const sid = summary[col('settlement-id')];
  console.log(`\n===== settlement [${index}] ${summary[col('settlement-start-date')]} -> ${summary[col('settlement-end-date')]}  total ${total}  v2 lines ${lines.length - 2}`);

  const start = new Date(rep.dataStartTime);
  const groups = (await client.finances.groups({ FinancialEventGroupStartedAfter: new Date(+start - 3 * 864e5).toISOString(), FinancialEventGroupStartedBefore: new Date(Math.min(+start + 20 * 864e5, Date.now() - 3e5)).toISOString(), MaxResultsPerPage: 100 })).payload.FinancialEventGroupList || [];
  const group = groups.find(g => Math.abs(g.OriginalTotal.CurrencyAmount - total) < 0.01 && g.FinancialEventGroupStart.slice(0, 16) === new Date(rep.dataStartTime).toISOString().slice(0, 16));
  if (!group) { console.log('no Finances group with the same start and total'); continue; }
  const pages = await collectPages(async token => {
    const r = await client.finances.eventsByGroup(group.FinancialEventGroupId, token ? { NextToken: token } : { MaxResultsPerPage: 100 });
    return { items: [r.payload.FinancialEvents], next: r.payload.NextToken };
  });
  let built;
  try { built = buildSettlementRows(group, mergeEventPages(pages), sid); } catch (e) {
    if (!(e instanceof SettlementMappingError)) throw e;
    console.log('GATE REFUSED:', e.message, JSON.stringify(e.details.warnings)); continue;
  }
  console.log('mapped lines', built.rows.length, '| total', built.total, '| warnings:', built.warnings.length ? built.warnings.join('; ') : 'none');

  const agg = (rows, f) => { const m = new Map(); for (const r of rows) { const k = f(r); m.set(k, r2((m.get(k) || 0) + r.amt)); } return m; };
  const v2 = lines.slice(2).map(l => ({ type: l[col('transaction-type')], order: l[col('order-id')], at: l[col('amount-type')], desc: l[col('amount-description')], sku: l[col('sku')], amt: Number(l[col('amount')]) }));
  const mine = built.rows.map(r => ({ type: r['transaction-type'], order: r['order-id'], at: r['amount-type'], desc: r['amount-description'], sku: r.sku, amt: Number(r.amount) }));
  // Promotions are one combined line here; collapse V2's four sub-lines to compare like with like.
  const norm = r => (r.at === 'Promotion' ? { ...r, desc: 'Promotion' } : r);
  const catKey = r => `${r.type} | ${r.at} | ${r.desc}`;
  const a = agg(v2.map(norm), catKey); const b = agg(mine.map(norm).map(r => (r.at === 'Promotion' ? r : r)), catKey);
  const rows = [...new Set([...a.keys(), ...b.keys()])].sort().map(k => ({ category: k, v2: a.get(k) ?? 0, mapped: b.get(k) ?? 0, diff: r2((b.get(k) ?? 0) - (a.get(k) ?? 0)) }));
  console.log('category differences (|diff| > 0.05):'); console.table(rows.filter(r => Math.abs(r.diff) > 0.05));
  console.log(`categories exact: ${rows.filter(r => Math.abs(r.diff) <= 0.05).length}/${rows.length}`);

  // Line level, order-linked rows: how many (order, type, amount-type, description) amounts agree to 2 paise.
  const lineKey = r => `${r.type}|${r.order}|${r.at}|${r.desc}`;
  const L1 = agg(v2.filter(r => r.order).map(norm), lineKey); const L2 = agg(mine.filter(r => r.order).map(norm), lineKey);
  let same = 0, differ = 0, onlyV2 = 0, onlyMine = 0;
  for (const [k, v] of L1) { if (!L2.has(k)) onlyV2 += 1; else if (Math.abs(L2.get(k) - v) <= 0.02) same += 1; else differ += 1; }
  for (const k of L2.keys()) if (!L1.has(k)) onlyMine += 1;
  console.log(`order-linked line keys: match ${same}, amount differs ${differ}, only in V2 ${onlyV2}, only mapped ${onlyMine}`);
  const noOrder = (list, t) => list.filter(r => !r.order && r.type === t).length;
  console.log('lines with no order id (V2 vs mapped) for reimbursement-like types:', ['SAFE-T Reimbursement', 'Other', 'other-transaction'].map(t => `${t}: ${v2.filter(r => r.type === t && !r.order).length}/${v2.filter(r => r.type === t).length} vs ${noOrder(mine, t)}/${mine.filter(r => r.type === t).length}`).join(' | '));
}
