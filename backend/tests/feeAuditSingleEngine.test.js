import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Source guard: every order-grain expected fee comes from services/feeAudit.js.
const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = file => fs.readFileSync(path.join(backendDir, file), 'utf8');
const dataRoutes = read('routes/data.js');
const reconcileRoutes = read('routes/reconcile.js');
const mpSettlementRoutes = read('routes/mpSettlement.js');
const rateCardRoutes = read('routes/rateCard.js');
const orderFeeService = read('services/orderFeeService.js');

describe('one fee-audit engine', () => {
  it('keeps rate-card joins and the old fee comparisons out of routes/data.js', () => {
    for (const table of ['rc_commission', 'rc_fixed_fee', 'rc_collection_fee', 'rc_pick_pack']) {
      expect(dataRoutes).not.toContain(table);
    }
    for (const route of ['/settlement/reco-statement', '/settlement/order-fee-compare', '/settlement/order-fee-detail',
      '/settlement/fee-leaks', "'/settlement/orders'"]) {
      expect(dataRoutes).not.toContain(route);
    }
  });

  it('removed the duplicate audit endpoints', () => {
    expect(reconcileRoutes).not.toContain("'/rate-audit'");
    expect(mpSettlementRoutes).not.toContain('/invoices/rate-audit');
    for (const route of ["'/fee-summary'", "'/intelligence'", "'/rc-entry-reco'", "'/rc-entry-orders'"]) {
      expect(rateCardRoutes).not.toContain(route);
    }
  });

  it('calls calculateFees in routes only for the Calculator and the Shopsy comparison', () => {
    const sites = [];
    for (const file of fs.readdirSync(path.join(backendDir, 'routes')).filter(name => name.endsWith('.js'))) {
      const source = read(`routes/${file}`);
      for (const match of source.matchAll(/calculateFees\(/g)) {
        const before = source.slice(0, match.index);
        const route = [...before.matchAll(/router\.(?:get|post|put|delete)\('([^']+)'/g)].pop()?.[1];
        sites.push(`${file}:${route}`);
      }
    }
    expect([...new Set(sites)].sort()).toEqual(['rateCard.js:/calculate', 'rateCard.js:/compare']);
  });

  it('routes the Sales estimate and the order drawer through the feeAudit exports', () => {
    expect(orderFeeService).toContain("from './feeAudit.js'");
    expect(orderFeeService).toContain('expectedFeesForOrder(rc, o)');
    const drawer = dataRoutes.slice(dataRoutes.indexOf("router.get('/order/:orderItemId'"));
    expect(drawer).toContain('buildFeeAuditQuery({ orderItemId: id })');
    expect(drawer).toContain('auditOrder(rc, auditRow)');
    expect(drawer).toContain('loadRateCard(');
  });

  it('caches /reconcile under the shared report gate, after the export role check', () => {
    expect(rateCardRoutes).toContain("reportCacheMiddleware(req => req.path === '/reconcile')");
    expect(rateCardRoutes.indexOf("requireRole('analyst', 'operator', 'admin')"))
      .toBeLessThan(rateCardRoutes.indexOf('reportCacheMiddleware('));
  });
});
