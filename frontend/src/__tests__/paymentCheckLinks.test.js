import { describe, expect, it } from 'vitest';
import { hasFeeAudit, legacyFeeAuditHref, paymentCheckHref } from '../utils/paymentCheckLinks';

describe('paymentCheckHref', () => {
  it('opens Payment Check without a marketplace for All', () => {
    expect(paymentCheckHref('')).toBe('/payments');
    expect(paymentCheckHref('all', { view: 'monthly', month: '2026-10' })).toBe('/payments');
  });

  it('maps a Myntra account id to mp=myntra plus the account', () => {
    expect(paymentCheckHref('myntra_ej', { view: 'monthly', month: '2026-10' }))
      .toBe('/payments?mp=myntra&account=myntra_ej&view=monthly&month=2026-10');
  });

  it('carries view and month only for the order-grain fee audit marketplaces', () => {
    expect(paymentCheckHref('flipkart', { view: 'issues' })).toBe('/payments?mp=flipkart&view=issues');
    // Shopsy is Flipkart with its selling framework selected, never a marketplace of its own.
    expect(paymentCheckHref('shopsy', { view: 'issues' })).toBe('/payments?mp=flipkart&framework=shopsy&view=issues');
    expect(hasFeeAudit('shopsy')).toBe(true);
    expect(paymentCheckHref('meesho', { view: 'monthly', month: '2026-01' })).toBe('/payments?mp=meesho&view=monthly&month=2026-01');
    // Amazon has its own engine; invoice and ledger marketplaces have no fee audit view.
    expect(paymentCheckHref('amazon', { view: 'issues', month: '2026-10' })).toBe('/payments?mp=amazon');
    expect(paymentCheckHref('cocoblu', { view: 'monthly' })).toBe('/payments?mp=cocoblu');
  });

  it('drops an unknown view and a malformed month', () => {
    expect(paymentCheckHref('flipkart', { view: 'leaks', month: '2026-13' })).toBe('/payments?mp=flipkart');
    expect(paymentCheckHref('flipkart', { view: 'monthly', month: 'Oct-2026' })).toBe('/payments?mp=flipkart&view=monthly');
  });

  it('encodes a free-text seller account', () => {
    expect(paymentCheckHref('flipkart', { account: 'A&B (North)' })).toBe('/payments?mp=flipkart&account=A%26B+%28North%29');
    expect(paymentCheckHref('flipkart', { account: 'all' })).toBe('/payments?mp=flipkart');
  });

  it('knows which marketplaces have the fee audit', () => {
    expect(['flipkart', 'myntra_vb', 'myntra_ej', 'meesho'].every(hasFeeAudit)).toBe(true);
    expect(hasFeeAudit('shopsy')).toBe(true);
    expect(['', 'all', 'amazon', 'cocoblu'].some(hasFeeAudit)).toBe(false);
  });
});

describe('legacyFeeAuditHref (old /rate-audit bookmarks)', () => {
  it.each([
    ['', '/payments?mp=flipkart&view=breakdown'],
    ['flipkart', '/payments?mp=flipkart&view=breakdown'],
    ['shopsy', '/payments?mp=flipkart&framework=shopsy&view=breakdown'],
    ['myntra_ej', '/payments?mp=myntra&account=myntra_ej&sub=rate&view=issues'],
    ['meesho', '/payments?mp=meesho&sub=rate&view=issues'],
    ['amazon', '/payments?mp=amazon'],
    ['cocoblue', '/payments?mp=cocoblue'],
  ])('%s → %s', (marketplace, href) => {
    expect(legacyFeeAuditHref(marketplace)).toBe(href);
  });
});
