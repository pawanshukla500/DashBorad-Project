import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ORDER_RATE_CATEGORY_SQL } from '../services/orderRateChannel.js';

// Every order-to-rate join reads the rate row of the order's channel through one shared definition.
// A new copy of the join that keys on the raw marketplace or category fails here.
const here = path.dirname(fileURLToPath(import.meta.url));
const dataRoute = fs.readFileSync(path.join(here, '..', 'routes', 'data.js'), 'utf8');
const exceptionsRoute = fs.readFileSync(path.join(here, '..', 'routes', 'exceptions.js'), 'utf8');

describe('order-to-rate joins use the shared channel rule', () => {
  it('a Shopsy order names its rate row with the rate-card synonym map (saree is sari)', () => {
    expect(ORDER_RATE_CATEGORY_SQL).toContain("WHEN 'saree' THEN 'sari'");
    expect(ORDER_RATE_CATEGORY_SQL).toContain("'shopsy_' ||");
  });

  it('no route keys a rate join on the raw marketplace or category', () => {
    for (const route of [dataRoute, exceptionsRoute]) {
      expect(route).not.toMatch(/rc\.marketplace\s*=\s*COALESCE\(o\.marketplace/);
      expect(route).not.toMatch(/rc\.marketplace\s*=\s*o\.marketplace\b/);
      expect(route).not.toMatch(/LOWER\(rc\.category\)\s*=\s*LOWER\(o\.category\)/);
      expect(route).not.toMatch(/REGEXP_REPLACE\(LOWER\(o\.category\),\s*'\^shopsy_'/);
    }
  });

  it('every rate-table join goes through the helpers', () => {
    // Single-fee-audit-home (PR #121): data.js no longer joins rate tables in
    // SQL at all — the deleted order-fee-compare / reco-statement routes took
    // their joins with them and expected fees now come from the feeAudit
    // engine. Zero here pins that: a new SQL rate join in this route must
    // consciously re-pin these counts (and use the helpers above).
    const count = needle => dataRoute.split(needle).length - 1;
    expect(count('${ORDER_RATE_MARKETPLACE_SQL}')).toBe(0);
    expect(count('${ORDER_RATE_CATEGORY_SQL}')).toBe(0);
    expect(count('${APPLICABLE_FIXED_FEE_ORDER_SQL}')).toBe(0);
  });

  it('the orders marketplace filters select the Shopsy channel through the same rule', () => {
    expect(dataRoute.split('${orderMarketplaceFilterSql(').length - 1).toBe(1);
    expect(dataRoute).not.toMatch(/(WHERE|AND) COALESCE\(o\.marketplace, 'flipkart'\) = \$/);
  });
});
