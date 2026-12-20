import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { meeshoAccountFrom } from '../services/meeshoConsumerSql.js';
import { parseScope } from '../services/meesho/reports.js';

const read = path => fs.readFileSync(new URL(path, import.meta.url), 'utf8');

const CONSUMERS = [
  '../routes/upload.js',
  '../routes/uploadHealth.js',
  '../services/dataHealth.js',
  '../routes/exceptions.js',
  '../routes/reconcile.js',
  '../routes/insights.js',
  '../services/outstandingPaymentsService.js',
  '../routes/data.js',
  '../routes/mpSettlement.js',
  '../services/skuSettlementBenchmark.js',
  '../services/meeshoConsumerSql.js',
];

describe('Meesho consumer SQL guards', () => {
  it('never joins Meesho orders or returns on order_item_id alone, and never ABS() a posting', () => {
    for (const path of CONSUMERS) {
      const source = read(path);
      expect(source, path).not.toMatch(/ABS\s*\(\s*(?:p|mpp|posting)\./i);
      expect(source, path).not.toMatch(/FROM meesho_payment_postings[\s\S]{0,200}ABS\s*\(/i);
    }
    const sql = read('../services/meeshoConsumerSql.js');
    expect(sql).toContain("meesho:' || ${alias}.seller_account || ':' || ${alias}.order_item_id");
    expect(sql).toContain('mpp.seller_account = ${account} AND mpp.suborder_no = ${suborder}');
  });

  it('accepts the same seller_account ids on reports and consumers', () => {
    expect(meeshoAccountFrom('Sales.2026')).toBe('Sales.2026');
    expect(parseScope({ seller_account: 'Sales.2026' }).account).toBe('Sales.2026');
    expect(meeshoAccountFrom('Brand_A')).toBe('Brand_A');
    expect(() => meeshoAccountFrom('bad account')).toThrow(/seller_account/);
    expect(() => parseScope({ seller_account: 'bad account' })).toThrow(/seller_account/);
  });

  it('rejects generic Meesho order and return uploads and keeps the native coverage keys', () => {
    const upload = read('../routes/upload.js');
    expect(upload).toContain("if (marketplace === 'meesho') throw new InputError(MEESHO_NATIVE_UPLOAD_MESSAGE)");
    expect(upload).toContain("meesho_orders:");
    expect(upload).toContain("meesho_returns:");
    expect(upload).toContain("meesho_settlement:");
    expect(upload).toContain('async function clearMeeshoData');
  });
});
