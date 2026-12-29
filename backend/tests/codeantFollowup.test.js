import { describe, expect, it, vi } from 'vitest';
import { upsertSkuMasterRows, parseSkuMasterInput } from '../routes/upload.js';
import fs from 'fs';
import path from 'path';

// ── Finding #1: listing uploads must inherit existing master values when blank ─
describe('upsertSkuMasterRows inherits master values for blank listing fields', () => {
  it('runs a backfill UPDATE from vb_sku_master after the listing upsert', async () => {
    const calls = [];
    const pool = {
      query: vi.fn(async (sql) => {
        calls.push(sql);
        if (sql.includes('RETURNING')) {
          return { rows: [{ inserted: true }, { inserted: false }] };
        }
        return { rows: [], rowCount: 0 };
      }),
    };

    const records = [
      parseSkuMasterInput({
        listing_sku: 'LIST-1',
        master_sku: 'VB-1',
        marketplace: 'amazon',
        cogs: 0,
        weight_slab: null,
        category: '',
      }),
    ];

    await upsertSkuMasterRows(pool, records);

    const inheritSql = calls.find(s => s.includes('UPDATE sku_master') && s.includes('vb_sku_master'));
    expect(inheritSql).toBeDefined();
    expect(inheritSql).toContain('COALESCE(NULLIF(sm.category');
    expect(inheritSql).toContain('vsm.cogs');
    expect(inheritSql).toContain('vsm.weight_slab');
  });
});

// ── Finding #2: catalog sync must be atomic (tested in vbExportCategoryMapping) ─
// The transaction behavior (BEGIN/COMMIT/ROLLBACK + client.release) is
// verified in vbExportCategoryMapping.test.js.

// ── Finding #3: shared dashboard endpoints use canonical category joins ───────
describe('data.js uses canonical category SQL consistently', () => {
  const dataPath = path.resolve('routes/data.js');
  const source = fs.readFileSync(dataPath, 'utf-8');

  it('does not contain the old non-canonical COALESCE(o.vb_export_category, o.category) pattern', () => {
    expect(source).not.toMatch(/COALESCE\(o\.vb_export_category,\s*o\.category/);
  });

  it('reconcile.js and export.js category breakdowns use the master category SQL', () => {
    for (const routeFile of ['routes/reconcile.js', 'routes/export.js']) {
      const routeSource = fs.readFileSync(path.resolve(routeFile), 'utf-8');
      expect(routeSource).not.toMatch(/COALESCE\(o\.vb_export_category,\s*o\.category/);
      expect(routeSource).toContain('MASTER_CATEGORY_SQL');
    }
  });

  it('uses CANONICAL_CATEGORY_SQL in the unsettled-summary route', () => {
    // The unsettled-summary route should reference CANONICAL_CATEGORY_SQL
    // rather than inline COALESCE expressions.
    expect(source).toContain('CANONICAL_CATEGORY_SQL');
  });

  it('filters endpoint queries vb_sku_master and sku_master for categories', () => {
    expect(source).toMatch(/SELECT category FROM vb_sku_master/);
    expect(source).toMatch(/SELECT category FROM sku_master/);
  });
});

// ── Finding #4: SKU grouping must not duplicate SKUs by category ──────────────
describe('data.js SKU queries group by SKU only, not by category', () => {
  const dataPath = path.resolve('routes/data.js');
  const source = fs.readFileSync(dataPath, 'utf-8');

  it('top-SKU and VB EXPORT SKU rows use MAX for category and group by sku + master only', () => {
    const block = source.match(/const profitSkuSql[\s\S]*?LIMIT 100\)`/);
    expect(block).toBeTruthy();
    expect(block[0]).toContain('MAX(${source.category}) AS category');
    // The first two columns group: master SKU and listing SKU, never category.
    expect(block[0]).toContain('${source.masterSku} AS "masterSku", o.sku,');
    expect(block[0]).toContain('AS "weightSlab"`, 2, where, source)');
    expect(block[0]).toContain('FROM grain GROUP BY "masterSku" ORDER BY');
  });

  it('unmerged-skus query uses MAX for category and groups by sku + marketplace only', () => {
    const unmergedBlock = source.match(/unmerged-skus[\s\S]*?LIMIT 200/);
    expect(unmergedBlock).toBeTruthy();
    expect(unmergedBlock[0]).toContain('MAX(${CANONICAL_CATEGORY_SQL})');
    expect(unmergedBlock[0]).toContain('GROUP BY o.sku, o.marketplace');
    expect(unmergedBlock[0]).not.toMatch(/GROUP BY o\.sku,\s*o\.marketplace,\s*\$\{CANONICAL_CATEGORY_SQL\}/);
  });
});
