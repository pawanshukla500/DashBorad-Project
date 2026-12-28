import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { brandDisplaySql, brandKey, brandKeySql, brandRawSql } from '../services/brandSql.js';

// The same brand arrives stored under different casing/whitespace
// (HERE&NOW vs Here&Now, DIVASTRI vs Divastri), which split Brand
// Performance into two lines for one brand. Brand breakdowns, the brand
// filter list and the brand filter itself group/compare by the canonical
// key from services/brandSql.js (mirroring services/categorySql.js for
// categories) and display the most frequent stored spelling.

const dataSource = fs.readFileSync(new URL('../routes/data.js', import.meta.url), 'utf8');
const salesSource = fs.readFileSync(new URL('../../frontend/src/pages/SalesPage.jsx', import.meta.url), 'utf8');

describe('brandKey', () => {
  it('maps case variants of one brand to one key', () => {
    expect(brandKey('HERE&NOW')).toBe(brandKey('Here&Now'));
    expect(brandKey('DIVASTRI')).toBe(brandKey('Divastri'));
    expect(brandKey('youthnic')).toBe(brandKey('Youthnic'));
  });

  it('trims and collapses whitespace', () => {
    expect(brandKey('  Ethnic   Junction ')).toBe('ETHNIC JUNCTION');
    expect(brandKey('sangria')).toBe('SANGRIA');
  });

  it('treats null and blank as the empty key', () => {
    expect(brandKey(null)).toBe('');
    expect(brandKey(undefined)).toBe('');
    expect(brandKey('   ')).toBe('');
  });
});

describe('brand SQL fragments', () => {
  it('keys on the upper-cased, trimmed brand_name with one Unknown bucket', () => {
    const sql = brandKeySql('o');
    expect(sql).toContain('UPPER(');
    expect(sql).toContain('REGEXP_REPLACE');
    expect(sql).toContain('o.brand_name');
    expect(sql).toContain("'Unknown'");
  });

  it('keeps the stored spelling (trimmed) as the display candidate', () => {
    expect(brandRawSql('o')).toContain("BTRIM(o.brand_name)");
    expect(brandRawSql('o')).toContain("'Unknown'");
  });

  it('picks the most frequent spelling, ties broken by spelling', () => {
    expect(brandDisplaySql('raw_brand', 'orders'))
      .toBe('(ARRAY_AGG(raw_brand ORDER BY orders DESC, raw_brand COLLATE "C"))[1]');
  });
});

describe('data.js brand reports', () => {
  it('never groups by the raw stored brand spelling', () => {
    expect(dataSource).not.toContain("GROUP BY COALESCE(o.brand_name, 'Unknown')");
    expect(dataSource).not.toContain('SELECT DISTINCT brand_name');
  });

  it('groups and filters every brand breakdown by the canonical key', () => {
    // brand filter, brand breakdown (combined and by marketplace), top-skus, filter list.
    expect(dataSource.match(/brandKeySql\(/g)?.length).toBeGreaterThanOrEqual(4);
    expect(dataSource).toContain("brandKeySql('o')");
  });
});

describe('SalesPage brand palette', () => {
  it('carries one HERE&NOW entry, not one per stored spelling', () => {
    const spellings = ["'HERE&NOW':", "'Here&Now':"].filter(s => salesSource.includes(s));
    expect(spellings).toHaveLength(1);
  });

  it('looks palettes up by canonical key so any stored spelling colours alike', () => {
    expect(salesSource).toContain('toUpperCase()');
  });
});
