import { describe, expect, it } from 'vitest';
import { ADMIN_WORKSPACE, ROUTE_FILTERS, WORKSPACES, filtersForPath, workspaceForPath } from '../navigation';

// Sidebar contract for the "one home per report" merges. Later merges extend
// this file with their own workspace and redirect expectations.
const ALL_WORKSPACES = [...WORKSPACES, ADMIN_WORKSPACE];

describe('Analytics: Profit & Loss is the only P&L home', () => {
  const analytics = WORKSPACES.find(workspace => workspace.key === 'profitability');

  it('lands on /profit-analysis, labelled Profit & Loss', () => {
    expect(analytics.path).toBe('/profit-analysis');
    expect(analytics.paths[0]).toBe('/profit-analysis');
    expect(analytics.tabs[0]).toEqual({ path: '/profit-analysis', label: 'Profit & Loss' });
    expect(workspaceForPath('/profit-analysis').key).toBe('profitability');
  });

  it('has no /profit-loss tab, workspace path, old label or filter contract', () => {
    for (const workspace of ALL_WORKSPACES) {
      expect(workspace.paths).not.toContain('/profit-loss');
      expect(workspace.tabs.map(tab => tab.path)).not.toContain('/profit-loss');
      expect(workspace.tabs.map(tab => tab.label)).not.toContain('P&L Summary');
      expect(workspace.tabs.map(tab => tab.label)).not.toContain('SKU Profitability');
    }
    expect(ROUTE_FILTERS).not.toHaveProperty('/profit-loss');
    expect(ROUTE_FILTERS['/profit-analysis']).toEqual({ marketplace: true, dates: true, groupBy: false, advanced: true });
  });
});

describe('SOP workspace owns the marketplace-wise Data Upload SOP', () => {
  const sop = WORKSPACES.find(workspace => workspace.key === 'sop');

  it('is a sidebar workspace landing on /sop/data-upload', () => {
    expect(sop.label).toBe('SOP');
    expect(sop.path).toBe('/sop/data-upload');
    expect(sop.tabs).toEqual([{ path: '/sop/data-upload', label: 'Data Upload SOP' }]);
    expect(workspaceForPath('/sop/data-upload').key).toBe('sop');
    expect(ROUTE_FILTERS['/sop/data-upload']).toEqual({ marketplace: false, dates: false, groupBy: false, advanced: false });
  });
});

describe('Dashboard keeps health, Sales owns the sales reports', () => {
  it('drops Group By from the Dashboard (no trend) and keeps it on Sales', () => {
    expect(ROUTE_FILTERS['/'].groupBy).toBe(false);
    expect(ROUTE_FILTERS['/'].advanced).toBe(true);
    expect(ROUTE_FILTERS['/sales'].groupBy).toBe(true);
  });
});

describe('Payment Check is the only fee-audit home', () => {
  const payouts = WORKSPACES.find(workspace => workspace.key === 'payouts');

  it('drops the old /rate-audit and /amazon-reconciliation routes and aliases', () => {
    for (const path of ['/rate-audit', '/amazon-reconciliation']) {
      expect(ROUTE_FILTERS).not.toHaveProperty(path);
      expect(payouts.paths).not.toContain(path);
    }
    expect(payouts.tabs[0]).toEqual({ path: '/payments', label: 'Payment Check' });
  });

  it('lets Payment Check pick its marketplace from its own tabs', () => {
    expect(ROUTE_FILTERS['/payments']).toEqual({ marketplace: false, dates: true, groupBy: false, advanced: false });
  });

  it('hides the global dates on the Amazon tab, which has its own month picker', () => {
    expect(filtersForPath('/payments', new URLSearchParams('mp=amazon')).dates).toBe(false);
    expect(filtersForPath('/payments', new URLSearchParams('mp=myntra&account=myntra_ej')).dates).toBe(false);
    expect(filtersForPath('/payments', new URLSearchParams('mp=myntra&sub=rate')).dates).toBe(true);
    expect(filtersForPath('/payments', new URLSearchParams('mp=flipkart')).dates).toBe(true);
    expect(filtersForPath('/payments').dates).toBe(true);
  });
});

describe('Exceptions and insights are not sections of their own', () => {
  it('keeps both pages reachable: the inbox from the Dashboard, the insights inside Returns', () => {
    const tabs = ALL_WORKSPACES.flatMap(workspace => workspace.tabs.map(tab => `${workspace.key}:${tab.path}`));
    expect(tabs.filter(tab => /exceptions|insights/.test(tab))).toEqual(['returns:/insights']);
    expect(workspaceForPath('/exceptions').key).toBe('overview');
    expect(workspaceForPath('/insights').key).toBe('returns');
  });

  it('shows no date filter on the inbox, which lists what is open today', () => {
    expect(ROUTE_FILTERS['/exceptions']).toEqual({ marketplace: true, dates: false, groupBy: false, advanced: false });
  });
});
