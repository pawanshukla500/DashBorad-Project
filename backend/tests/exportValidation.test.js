import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { buildMonthlyDetailedSql, parseMonthlyDetailedQuery } from '../routes/export.js';

const exportRouteSource = fs.readFileSync(new URL('../routes/export.js', import.meta.url), 'utf8');

describe('monthly detailed export query validation', () => {
  it('normalizes a valid period into index-friendly date bounds', () => {
    expect(parseMonthlyDetailedQuery({ month: '2026-02', marketplace: 'Amazon' })).toEqual({
      month: '2026-02',
      marketplace: 'amazon',
      sellerAccount: null,
      startDate: '2026-02-01',
      endDate: '2026-03-01',
    });
  });

  it('keeps century-less years in their own century (0099 stays 0099)', () => {
    expect(parseMonthlyDetailedQuery({ month: '0099-05' })).toMatchObject({
      startDate: '0099-05-01', endDate: '0099-06-01',
    });
    expect(parseMonthlyDetailedQuery({ month: '0099-12' })).toMatchObject({
      startDate: '0099-12-01', endDate: '0100-01-01',
    });
  });

  it('scopes a Myntra account without mixing VB and EJ', () => {
    const vb = parseMonthlyDetailedQuery({ month: '2026-06', marketplace: 'myntra_vb' });
    expect(vb).toMatchObject({ marketplace: 'myntra', sellerAccount: 'myntra_vb' });
    const sql = buildMonthlyDetailedSql(vb);
    expect(sql.values).toEqual(['myntra', 'myntra_vb', '2026-06-01', '2026-07-01']);
    expect(sql.text).toContain("COALESCE(NULLIF(TRIM(o.seller_account), ''), 'myntra_vb')");
    expect(sql.text).toMatch(/END = \$2/);

    const ej = parseMonthlyDetailedQuery({ month: '2026-06', marketplace: 'myntra', seller_account: 'myntra_ej' });
    expect(buildMonthlyDetailedSql(ej).values).toEqual(['myntra', 'myntra_ej', '2026-06-01', '2026-07-01']);
    expect(parseMonthlyDetailedQuery({ month: '2026-06', marketplace: 'flipkart', seller_account: 'all' }).sellerAccount)
      .toBeNull();
  });

  it('intersects optional audit bounds with the month window', () => {
    expect(parseMonthlyDetailedQuery({
      month: '2026-06', marketplace: 'flipkart', startDate: '2026-06-10', endDate: '2026-06-20',
    })).toMatchObject({ startDate: '2026-06-10', endDate: '2026-06-21' });
    // Bounds outside the month clamp to it (inclusive end -> exclusive next day).
    expect(parseMonthlyDetailedQuery({
      month: '2026-06', marketplace: 'flipkart', startDate: '2026-05-01', endDate: '2026-08-31',
    })).toMatchObject({ startDate: '2026-06-01', endDate: '2026-07-01' });
    expect(() => parseMonthlyDetailedQuery({ month: '2026-06', startDate: '2026-02-30' }))
      .toThrow(/YYYY-MM-DD/);
  });

  it('scopes the shopsy export through the shared marketplace channel', () => {
    const sql = buildMonthlyDetailedSql(parseMonthlyDetailedQuery({ month: '2026-06', marketplace: 'shopsy' }));
    expect(sql.text).toContain("= 'shopsy' AND");
    expect(sql.text).toContain("'^shopsy([[:space:]_-]+)'");
    expect(sql.values[0]).toBe('shopsy');
  });

  it('accepts the all-marketplaces view without treating all as a database value', () => {
    expect(parseMonthlyDetailedQuery({ month: '2026-12', marketplace: 'all' }).marketplace).toBeNull();
  });

  it('uses indexed order-date bounds and scopes the settlement aggregation to those orders', () => {
    const sql = buildMonthlyDetailedSql(parseMonthlyDetailedQuery({ month: '2026-06', marketplace: 'flipkart' }));
    expect(sql.text).toContain('o.order_date >= $2::date');
    expect(sql.text).toContain('o.order_date < $3::date');
    expect(sql.text).toContain('JOIN scoped_orders o ON s.order_item_id = o.order_item_id');
    expect(sql.text).toContain('ORDER BY o.order_date DESC, o.order_item_id');
    expect(sql.text).not.toContain("TO_CHAR(o.order_date, 'YYYY-MM')");
    expect(sql.values).toEqual(['flipkart', '2026-06-01', '2026-07-01']);
  });

  it('rejects malformed periods and marketplace identifiers', () => {
    expect(() => parseMonthlyDetailedQuery({ month: '2026-19' })).toThrow('Month must be YYYY-MM');
    expect(() => parseMonthlyDetailedQuery({ month: '2026-06', marketplace: 'flipkart; drop table orders' }))
      .toThrow('Marketplace filter is invalid');
  });

  it('requires an operator role before sending an external benchmark notification', () => {
    expect(exportRouteSource).toContain("router.post('/sku-settlement/notify', requireRole('operator', 'admin')");
  });
});
