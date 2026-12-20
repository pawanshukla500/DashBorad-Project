import { describe, expect, it } from 'vitest';
import { meeshoSettlementUnifiedSelect } from '../services/meeshoSettlementReportingRollups.js';

// Number of top-level columns of a SELECT list (commas inside parentheses or string literals do not count).
function countSelectColumns(selectList) {
  let depth = 0;
  let inString = false;
  const parts = [];
  let current = '';
  for (const char of selectList) {
    if (char === "'") { inString = !inString; continue; }
    if (inString) continue;
    if (char === '(') depth++;
    if (char === ')') depth--;
    if (char === ',' && depth === 0) { parts.push(current); current = ''; continue; }
    current += char;
  }
  parts.push(current);
  return parts.filter(part => part.trim() !== '').length;
}

const selectListOf = branch => branch.slice(branch.indexOf('SELECT') + 6, branch.indexOf('\nFROM '));

describe('Meesho unified_settlements branch', () => {
  const sql = meeshoSettlementUnifiedSelect();
  const [native, legacy, ...extra] = sql.split('UNION ALL');

  it('is one native branch plus one legacy branch, each with the 69 unified_settlements columns', () => {
    expect(extra).toHaveLength(0);
    expect(countSelectColumns(selectListOf(native))).toBe(69);
    expect(countSelectColumns(selectListOf(legacy))).toBe(69);
    expect(native).toContain('p.seller_account AS seller_account');
    expect(legacy).toContain("'default'::text AS seller_account");
  });

  it('emits one row per posting: native branch has no GROUP BY and reads the postings table', () => {
    expect(native).toContain('FROM meesho_payment_postings p');
    expect(native).not.toMatch(/GROUP BY|DISTINCT|SUM\(|MAX\(/);
    // The only join is the rollup's primary key (account, suborder), so a posting can never be multiplied.
    expect(native).toContain('LEFT JOIN meesho_suborder_rollup r');
    expect(native).toMatch(/r\.seller_account = p\.seller_account\s+AND r\.suborder_no = p\.suborder_no/);
  });

  it('maps the export columns to signed net charges, with sale = P, refund = Q and bank = N', () => {
    const flat = native.replace(/\s+/g, ' ');
    expect(flat).toContain('p.final_settlement_amount::numeric AS bank_settlement');
    expect(flat).toContain('COALESCE(p.sale_amount, 0) AS sale_amount');
    expect(flat).toContain('COALESCE(p.sale_return_amount, 0) AS refund');
    expect(flat).toContain('-(COALESCE(p.commission_fee, 0) + COALESCE(p.gold_platform_fee, 0) + COALESCE(p.mall_platform_fee, 0)) AS commission');
    expect(flat).toContain('-(COALESCE(p.revenue_fixed_fee, 0) + COALESCE(p.deduction_fixed_fee, 0)) AS fixed_fee');
    expect(flat).toContain('-(COALESCE(p.revenue_warehousing_fee, 0) + COALESCE(p.deduction_warehousing_fee, 0)) AS pick_pack_fee');
    expect(flat).toContain('-(COALESCE(p.shipping_charge, 0)) AS shipping_fee');
    expect(flat).toContain('-(COALESCE(p.return_shipping_charge, 0)) AS reverse_shipping');
    expect(flat).toContain('-(COALESCE(p.tcs, 0)) AS tcs');
    expect(flat).toContain('-(COALESCE(p.tds, 0)) AS tds');
    expect(flat).toContain('-(COALESCE(p.gst_on_net_support_service_charge, 0)) AS gst_on_mp_fees');
    for (const column of ['return_premium', 'return_premium_reversal', 'gst_compensation_prp_shipping', 'net_other_support_service_charge', 'other_support_service_charge', 'waiver']) {
      expect(flat).toMatch(new RegExp(`-\\(.*COALESCE\\(p\\.${column}, 0\\).*\\) AS mp_other_fee`));
    }
    expect(flat).toContain('COALESCE(p.claims, 0) AS spf_received_amount');
    // Never ABS: the export sign is the information.
    expect(native).not.toMatch(/ABS\(/);
  });

  it('keeps the legacy mapping, scopes its order join to the default account and hides superseded rows', () => {
    const flat = legacy.replace(/\s+/g, ' ');
    expect(flat).toContain('FROM meesho_settlement_items m');
    expect(flat).toContain("ABS(COALESCE(m.commission_fee, 0)) AS commission");
    expect(flat).toContain("ABS(COALESCE(m.fixed_fee, 0)) AS fixed_fee");
    expect(flat).toContain("ABS(COALESCE(m.shipping_fee, 0)) AS shipping_fee");
    expect(flat).toContain("ABS(COALESCE(m.reverse_shipping, 0)) AS reverse_shipping");
    expect(flat).toContain("o.marketplace = 'meesho' AND o.seller_account = 'default' AND o.order_item_id = m.order_item_id");
    expect(flat).toMatch(/NOT EXISTS \( SELECT 1 FROM meesho_payment_postings np WHERE np\.seller_account = 'default' AND np\.transaction_id = m\.settlement_id AND np\.suborder_no = m\.order_item_id \)/);
    expect(sql).toContain("'meesho'::text AS marketplace");
  });
});
