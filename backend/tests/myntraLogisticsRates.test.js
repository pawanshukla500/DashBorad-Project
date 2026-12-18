import { describe, expect, it } from 'vitest';
import {
  expectedLogisticsFee,
  normalizeMyntraLogisticsRows,
  parseFixedFeeBands,
  parseLevelLabel,
  parseLogisticsPdfText,
  selectApplicableLogisticsDoc,
} from '../services/myntraLogisticsRates.js';
import { auditOrder, rulesConfigured } from '../services/feeAudit.js';

// Fixture values are the supplied sample PDF tables (effective 13 April
// 2026) transcribed in the coding brief. They exercise the parser only;
// production seeding waits for the current per-account portal capture.
const META = {
  sellerAccount: 'myntra_vb', verifiedSellerId: '10708',
  effectiveFrom: '2026-04-13', effectiveTo: '2026-10-31',
  sourceTitle: 'Logistics & Other Charges Rate Card', sourcePage: 1, sourceChecksum: 'sample-checksum',
};

describe('parseLevelLabel', () => {
  it('parses singles, ranges and the explicit fallback', () => {
    expect(parseLevelLabel('Level 1')).toEqual({ levelLabel: 'Level 1', levelMin: 1, levelMax: 1, isFallback: false });
    expect(parseLevelLabel('Level 6–47')).toEqual({ levelLabel: 'Level 6-47', levelMin: 6, levelMax: 47, isFallback: false });
    expect(parseLevelLabel('Any Other Level')).toEqual({ levelLabel: 'Any Other Level', levelMin: null, levelMax: null, isFallback: true });
    expect(() => parseLevelLabel('Level 47-6')).toThrow(/Reversed/);
    expect(() => parseLevelLabel('Zone A')).toThrow(/Unrecognized/);
  });
});

describe('normalizeMyntraLogisticsRows', () => {
  const input = {
    ...META,
    reverse: [
      { level: 'Level 1', L: 106, Z: 127, N: 182, remarks: '10' },
      { level: 'Level 6–47', L: 106, Z: 127, N: 182, remarks: 'Same as Level 1' },
      { level: 'Any Other Level', L: 157, Z: 209, N: 274 },
    ],
    forward: [{ level: 'Level 1', L: 48, Z: 48, N: 48 }],
    pickPack: [
      { level: 'Level 1', amount: 17 },
      { level: 'Level 91', amount: 'Not listed' },
    ],
  };

  it('expands zones, preserves remarks, and skips unlisted cells without zeroing them', () => {
    const { rows, skipped } = normalizeMyntraLogisticsRows(input);
    const rev1z = rows.find(r => r.feeFamily === 'reverse' && r.levelLabel === 'Level 1' && r.zone === 'Z');
    expect(rev1z).toMatchObject({ sellerAccount: 'myntra_vb', amount: 127, conditions: '10', startDate: '2026-04-13', endDate: '2026-10-31' });
    expect(rows.find(r => r.levelLabel === 'Level 6-47' && r.zone === 'L')?.conditions).toBe('Same as Level 1');
    expect(rows.find(r => r.isFallback)?.levelLabel).toBe('Any Other Level');
    expect(rows.some(r => r.feeFamily === 'forward' && r.amount === 48)).toBe(true);
    expect(rows.find(r => r.feeFamily === 'pick_pack')).toMatchObject({ levelLabel: 'Level 1', amount: 17, zone: null });
    const whitespace = normalizeMyntraLogisticsRows({ ...META, pickPack: [{ level: 'Level 2', amount: '   ' }] });
    expect(whitespace.rows).toEqual([]);
    expect(whitespace.skipped).toEqual([expect.objectContaining({ reason: 'not_listed' })]);
    // Internal extra spacing in a zoned "Not listed" cell is still a
    // skipped cell, never an invalid-amount throw.
    const spaced = normalizeMyntraLogisticsRows({ ...META, reverse: [{ level: 'Level 2', L: 'Not  listed', Z: 100, N: 100 }] });
    expect(spaced.rows).toHaveLength(2);
    expect(spaced.skipped).toEqual([expect.objectContaining({ feeFamily: 'reverse', zone: 'L', reason: 'not_listed' })]);
    expect(skipped).toEqual([expect.objectContaining({ feeFamily: 'pick_pack', levelLabel: 'Level 91', reason: 'not_listed' })]);
  });

  it('normalizes unzoned air/recall/iwit families and skips their unlisted cells', () => {
    const { rows, skipped } = normalizeMyntraLogisticsRows({
      ...META,
      air: [{ level: 'Level 1', amount: 21 }, { level: 'Level 2', amount: 'Not listed' }],
      recall: [{ level: 'Level 1', amount: 23 }],
      iwit: [{ level: 'Level 1', amount: 24 }],
      sjitIncentive: [{ level: 'Level 1', L: 4, Z: 5, N: 6 }],
    });
    expect(rows).toContainEqual(expect.objectContaining({ feeFamily: 'air', levelLabel: 'Level 1', zone: null, amount: 21 }));
    expect(rows).toContainEqual(expect.objectContaining({ feeFamily: 'recall', levelLabel: 'Level 1', zone: null, amount: 23 }));
    expect(rows).toContainEqual(expect.objectContaining({ feeFamily: 'iwit', levelLabel: 'Level 1', zone: null, amount: 24 }));
    // The DB zone check (rc_myntra_logistics_zone_ok) keys off this shape:
    // unzoned families carry zone null, zoned families always carry L/Z/N.
    for (const r of rows) {
      if (['pick_pack', 'air', 'recall', 'iwit'].includes(r.feeFamily)) expect(r.zone).toBeNull();
      else expect(['L', 'Z', 'N']).toContain(r.zone);
    }
    expect(skipped).toEqual([expect.objectContaining({ feeFamily: 'air', levelLabel: 'Level 2', reason: 'not_listed' })]);
  });

  it('rejects a seller-ID mismatch and duplicate identities', () => {
    expect(() => normalizeMyntraLogisticsRows({ ...input, verifiedSellerId: '45833' })).toThrow(/Seller ID mismatch.*10708/);
    expect(() => normalizeMyntraLogisticsRows({ ...input, reverse: [...input.reverse, input.reverse[0]] })).toThrow(/Duplicate/);
    expect(() => normalizeMyntraLogisticsRows({ ...input, sellerAccount: 'myntra_ej', verifiedSellerId: '10708' })).toThrow(/45833/);
  });
});

describe('parseFixedFeeBands', () => {
  it('stores the printed bands half-open so shared endpoints belong to the upper band', () => {
    const rows = parseFixedFeeBands([
      { band: '0–300', rate: 27 }, { band: '300–500', rate: 27 }, { band: '500–1000', rate: 27 },
      { band: '1000–2000', rate: 45 }, { band: '>2000', rate: 61 },
    ], { sellerAccount: 'myntra_ej', verifiedSellerId: '45833', effectiveFrom: '2026-04-13', effectiveTo: null });
    expect(rows.map(r => [r.priceMin, r.priceMax, r.rate])).toEqual([
      [0, 299.99, 27], [300, 499.99, 27], [500, 999.99, 27], [1000, 2000, 45], [2000.01, 999999, 61],
    ]);
    expect(rows.every(r => r.category === 'ALL' && r.fulfilmentType === 'ALL')).toBe(true);
    const at = (price) => rows.find(r => price >= r.priceMin && price <= r.priceMax)?.rate;
    expect(at(300)).toBe(27);
    expect(at(1000)).toBe(45);
    expect(at(5000)).toBe(61);
  });
  it('rejects reversed, duplicate, gapped and non-zero-starting bands instead of extending them', () => {
    const meta = { sellerAccount: 'myntra_vb', verifiedSellerId: '10708', effectiveFrom: '2026-04-13', effectiveTo: null };
    expect(() => parseFixedFeeBands([{ band: '500-300', rate: 27 }], meta)).toThrow(/Reversed/);
    expect(() => parseFixedFeeBands([{ band: '0-300', rate: 27 }, { band: '0-500', rate: 27 }], meta)).toThrow(/Duplicate/);
    expect(() => parseFixedFeeBands([{ band: '0-300', rate: 27 }, { band: '500-1000', rate: 27 }], meta)).toThrow(/Gap/);
    expect(() => parseFixedFeeBands([{ band: '100-300', rate: 27 }], meta)).toThrow(/must start at 0/);
    expect(() => parseFixedFeeBands([{ band: '0-500', rate: 27 }, { band: '300-600', rate: 27 }], meta)).toThrow(/Overlap/);
    expect(() => parseFixedFeeBands([{ band: '0-150', rate: 27 }, { band: '>150', rate: 45 }, { band: '200-300', rate: 61 }], meta)).toThrow(/must be the final band/);
    expect(() => parseFixedFeeBands([{ band: '0-300', rate: 27 }, { band: '300-500', rate: 45 }], meta)).toThrow(/must be open-ended/);
    expect(() => parseLevelLabel('Level 1') && parseFixedFeeBands([{ band: '0-300', rate: 27 }, { band: '>300', rate: 45 }], { ...meta, effectiveFrom: '2026-13-01' })).toThrow(/Invalid effectiveFrom/);
  });
});

describe('selectApplicableLogisticsDoc', () => {
  const docs = [
    { title: 'Logistics & Other Charges Rate Card', effectiveFrom: '2026-04-13', effectiveTo: '2026-10-31', uploadedOn: '2026-11-03' },
    { title: 'Logistics & Other Charges Rate Card', effectiveFrom: '2026-11-01', effectiveTo: null, uploadedOn: '2026-11-02' },
  ];
  it('selects by effective interval, not upload date', () => {
    expect(selectApplicableLogisticsDoc(docs, '2026-12-17').effectiveFrom).toBe('2026-11-01');
    expect(selectApplicableLogisticsDoc(docs, '2026-06-01').effectiveFrom).toBe('2026-04-13');
    expect(selectApplicableLogisticsDoc(docs, '2026-10-31').effectiveFrom).toBe('2026-04-13');
    expect(selectApplicableLogisticsDoc(docs, '2026-11-01').effectiveFrom).toBe('2026-11-01');
  });
  it('rejects uncovered dates, overlaps and unknown-date documents', () => {
    expect(() => selectApplicableLogisticsDoc(docs, '2026-01-01')).toThrow(/No applicable/);
    const overlapping = [...docs, { title: 'Duplicate listing', effectiveFrom: '2026-11-01', effectiveTo: null }];
    expect(() => selectApplicableLogisticsDoc(overlapping, '2026-12-17')).toThrow(/Ambiguous/);
    const unknown = [{ title: 'Undated', effectiveFrom: null, effectiveTo: null }];
    expect(() => selectApplicableLogisticsDoc(unknown, '2026-12-17')).toThrow(/No applicable/);
  });
});

describe('parseLogisticsPdfText', () => {
  const text = [
    'Forward and Reverse Logistics | Effective the 13th April’26',
    'Reverse Logistics',
    'Level 1 106 127 182 10',
    'Level 6-47 106 127 182 Same as Level 1',
    'Level 94 831 1191 1823 10',
    'Any Other Level 157 209 274',
    'Level broken row',
    'Pick & Pack',
    'Level 1 17',
    'Level 91 Not listed',
    'Collection Fee - 0 -2%',
    'Fixed Fee (Applicable to sellers where the Fixed Fee is not a part of the CTA)',
    '0 – 300 27',
    '1000 – 2000 45',
    '>2000 61',
    'Forward Logistic (Only applicable for M-Now Orders and Orders where Customer Logistics Fees are not charged)',
    'Level 1 48 48 48',
    'Level 91 991 991 991',
  ].join('\n');

  it('extracts sectioned tables, band lines and the collection range', () => {
    const parsed = parseLogisticsPdfText(text);
    expect(parsed.reverse).toHaveLength(4);
    expect(parsed.reverse[0]).toEqual({ level: 'Level 1', L: '106', Z: '127', N: '182', remarks: '10' });
    expect(parsed.reverse[1].remarks).toBe('Same as Level 1');
    expect(parsed.pickPack).toEqual([
      { level: 'Level 1', amount: '17', remarks: null },
      { level: 'Level 91', amount: 'Not listed', remarks: null },
    ]);
    expect(parsed.collectionRange).toMatchObject({ minPct: 0, maxPct: 0.02 });
    expect(parsed.fixedFeeBands).toEqual([
      { band: '0-300', rate: '27' }, { band: '1000-2000', rate: '45' }, { band: '>2000', rate: '61' },
    ]);
    expect(parsed.forward).toHaveLength(2);
    expect(parsed.unparsedLevelLines).toBe(1);
  });
  it('counts a bare fixed-fee number line as unparsed instead of inventing a band', () => {
    const parsed = parseLogisticsPdfText(['Fixed Fee', '2000 61'].join('\n'));
    expect(parsed.fixedFeeBands).toEqual([]);
    expect(parsed.unparsedLevelLines).toBe(1);
  });
  it('counts level lines outside any known section as unparsed', () => {
    const parsed = parseLogisticsPdfText(['Level 1 10 20 30', 'Some other table heading', 'Level 2 40'].join('\n'));
    expect(parsed.unparsedLevelLines).toBe(2);
    expect(parsed.reverse).toEqual([]);
  });
  it('keeps partially listed zoned rows for the normalizer to skip cell-wise', () => {
    const parsed = parseLogisticsPdfText(['Reverse Logistics', 'Level 2 Not listed 168 233'].join('\n'));
    expect(parsed.reverse).toEqual([{ level: 'Level 2', L: 'Not listed', Z: '168', N: '233', remarks: null }]);
    expect(parsed.unparsedLevelLines).toBe(0);
    const { rows, skipped } = normalizeMyntraLogisticsRows({ ...META, reverse: parsed.reverse });
    expect(rows.map(r => r.zone)).toEqual(['Z', 'N']);
    expect(skipped).toEqual([expect.objectContaining({ zone: 'L', reason: 'not_listed' })]);
  });

  it('parses the November combined Air/Pick&Pack/Recall/IWIT table and forward leading tokens', () => {
    const text = [
      '1. Reverse Logistics Charges',
      'Level Local (L) Zonal (Z) National (N) Remarks',
      'Level 1 101 102 103 —',
      'Level 6–47 101 102 103 Same as Level 1',
      'Any Other Level 107 108 109 —',
      '2. Air Shipping, Pick & Pack, Recall Fees and IWIT Charges',
      'Level Air Shipping Pick & Pack Recall Fees IWIT Charges Remarks',
      'Level 1 21 22 23 24 —',
      'Level 6–47 21 22 23 24 Same as Level 1',
      'Any Other Level — — — 55 Same as Level 5',
      '3. Forward Logistics (applicable to Non-GTA & M-now Orders)',
      'Old Level Level (To Be Considered) Local (L) Zonal (Z) National (N) Remarks',
      '1 Level 1 41 42 43 —',
      '— Level 6–47 41 42 43 Same as Level 1',
      '— Any Other Level 49 49 49 —',
    ].join('\n');
    const parsed = parseLogisticsPdfText(text);
    expect(parsed.unparsedLevelLines).toBe(0);
    expect(parsed.reverse).toHaveLength(3);
    expect(parsed.forward).toEqual([
      { level: 'Level 1', L: '41', Z: '42', N: '43', remarks: '—' },
      { level: 'Level 6–47', L: '41', Z: '42', N: '43', remarks: 'Same as Level 1' },
      { level: 'Any Other Level', L: '49', Z: '49', N: '49', remarks: '—' },
    ]);
    expect(parsed.air).toEqual([
      { level: 'Level 1', amount: '21', remarks: '—' },
      { level: 'Level 6–47', amount: '21', remarks: 'Same as Level 1' },
      { level: 'Any Other Level', amount: 'Not listed', remarks: 'Same as Level 5' },
    ]);
    expect(parsed.pickPack.map(r => r.amount)).toEqual(['22', '22', 'Not listed']);
    expect(parsed.recall.map(r => r.amount)).toEqual(['23', '23', 'Not listed']);
    expect(parsed.iwit.map(r => r.amount)).toEqual(['24', '24', '55']);
  });

  it('resolves range-referencing singletons and refuses equal-amount guesses', () => {
    const rangeRef = parseLogisticsPdfText([
      'Recall Fees IWIT Charges',
      'Level Rate Remarks',
      'Level Rate Remarks',
      'Level 6-47 41',
      'Level 6-47 42',
      'Any Other Level 42 Same as Level 6-47',
    ].join('\n'));
    expect(rangeRef.unparsedLevelLines).toBe(0);
    expect(rangeRef.iwit.map(r => [r.level, r.amount])).toEqual([['Level 6-47', '42'], ['Any Other Level', '42']]);

    const equal = parseLogisticsPdfText([
      'Air shipping charges Pick & Pack Charges',
      'Level Rate Remarks',
      'Level Rate Remarks',
      'Level 1 10',
      'Level 1 10',
      'Any Other Level 10 Same as Level 1',
    ].join('\n'));
    expect(equal.unparsedLevelLines).toBe(1);
    expect(equal.pickPack.map(r => r.level)).toEqual(['Level 1']);
    expect(equal.air.map(r => r.level)).toEqual(['Level 1']);
  });

  it('separates the April dual columns by level pairing and reads the SJIT table', () => {
    const text = [
      'Forward and Reverse Logistics | Effective the 13th April’26',
      'Reverse Logistics',
      'Level 1 101 102 103',
      'Air shipping charges Pick & Pack Charges',
      'Level Rate Remarks',
      'Level Rate Remarks',
      'Level 1 31',
      'Level 1 32',
      'Level 2 33',
      'Level 2 34',
      'Recall Fees IWIT Charges',
      'Level Rate Remarks',
      'Level Rate Remarks',
      'Level 1 41',
      'Level 1 42',
      'Level 6-47 41 Same as Level 1 Level 6-47 42 Same as Level 1',
      'Any Other Level 42 Same as Level 1',
      'SJIT Logistics Incentive',
      'L Z N Remarks',
      'Level 1 51 52 0',
      'Forward Logistic (Only applicable for M-Now Orders)',
      'Level L Z N',
      'Level 1 61 62 63',
    ].join('\n');
    const parsed = parseLogisticsPdfText(text);
    expect(parsed.unparsedLevelLines).toBe(0);
    expect(parsed.air.map(r => [r.level, r.amount])).toEqual([['Level 1', '31'], ['Level 2', '33']]);
    expect(parsed.pickPack.map(r => [r.level, r.amount])).toEqual([['Level 1', '32'], ['Level 2', '34']]);
    expect(parsed.recall.map(r => [r.level, r.amount])).toEqual([['Level 1', '41'], ['Level 6-47', '41']]);
    expect(parsed.iwit.map(r => [r.level, r.amount])).toEqual([['Level 1', '42'], ['Level 6-47', '42'], ['Any Other Level', '42']]);
    expect(parsed.sjitIncentive).toEqual([{ level: 'Level 1', L: '51', Z: '52', N: '0', remarks: null }]);
    expect(parsed.forward).toEqual([{ level: 'Level 1', L: '61', Z: '62', N: '63', remarks: null }]);
  });
});

describe('expectedLogisticsFee', () => {
  const { rows } = normalizeMyntraLogisticsRows({
    ...META,
    reverse: [
      { level: 'Level 1', L: 106, Z: 127, N: 182 },
      { level: 'Level 6–47', L: 106, Z: 127, N: 182 },
      { level: 'Any Other Level', L: 157, Z: 209, N: 274 },
    ],
    pickPack: [{ level: 'Level 1', amount: 17 }],
  });
  const at = (overrides) => expectedLogisticsFee(rows, { feeFamily: 'reverse', level: 1, zone: 'Z', date: '2026-06-01', ...overrides });

  it('prices overlapping periods deterministically by latest effective start', () => {
    const newer = rows.map(r => ({ ...r, startDate: '2026-11-01', endDate: null, amount: r.amount == null ? null : Number(r.amount) + 1000 }));
    const merged = [...rows, ...newer];
    expect(expectedLogisticsFee(merged, { feeFamily: 'reverse', level: 1, zone: 'Z', date: '2026-12-01' }))
      .toMatchObject({ expected: 1127, status: 'priced' });
    expect(expectedLogisticsFee(merged, { feeFamily: 'reverse', level: 1, zone: 'Z', date: '2026-06-01' }))
      .toMatchObject({ expected: 127, status: 'priced' });
  });
  it('refuses to guess between same-start exact rows with different amounts', () => {
    const dup = [...rows, { ...rows[0], amount: 999 }];
    expect(expectedLogisticsFee(dup, { feeFamily: 'reverse', level: 1, zone: 'L', date: '2026-06-01' }))
      .toMatchObject({ expected: null, status: 'unpriced', reason: 'ambiguous_rule' });
  });
  it('refuses to guess between same-start fallback rows with different amounts', () => {
    const fb = rows.find(r => r.isFallback && r.feeFamily === 'reverse' && r.zone === 'Z');
    const dup = [...rows, { ...fb, amount: 999 }];
    expect(expectedLogisticsFee(dup, { feeFamily: 'reverse', level: 999, zone: 'Z', date: '2026-06-01' }))
      .toMatchObject({ expected: null, status: 'unpriced', reason: 'ambiguous_rule' });
    const sameAmount = [...rows, { ...fb }];
    expect(expectedLogisticsFee(sameAmount, { feeFamily: 'reverse', level: 999, zone: 'Z', date: '2026-06-01' }))
      .toMatchObject({ expected: 209, status: 'priced' });
  });
  it('prices unzoned air/recall/iwit without requiring a zone', () => {
    const withAir = [...rows, { feeFamily: 'air', levelLabel: 'Level 1', levelMin: 1, levelMax: 1, isFallback: false, zone: null, amount: 27, startDate: '2026-04-13', endDate: null }];
    expect(expectedLogisticsFee(withAir, { feeFamily: 'air', level: 1, date: '2026-06-01' })).toMatchObject({ expected: 27, status: 'priced' });
    expect(expectedLogisticsFee(withAir, { feeFamily: 'air', level: 1, zone: 'Z', date: '2026-06-01' })).toMatchObject({ expected: 27, status: 'priced' });
  });
  it('prices zoned SJIT incentive rows by zone', () => {
    const withSjit = [...rows, { feeFamily: 'sjit_incentive', levelLabel: 'Level 1', levelMin: 1, levelMax: 1, isFallback: false, zone: 'Z', amount: 22, startDate: '2026-04-13', endDate: null }];
    expect(expectedLogisticsFee(withSjit, { feeFamily: 'sjit_incentive', level: 1, zone: 'Z', date: '2026-06-01' })).toMatchObject({ expected: 22, status: 'priced' });
    expect(expectedLogisticsFee(withSjit, { feeFamily: 'sjit_incentive', level: 1, date: '2026-06-01' })).toMatchObject({ expected: null, status: 'unpriced', reason: 'zone_missing' });
  });
  it('prices exact levels, ranges and the fallback, per unit times quantity', () => {
    expect(at({})).toMatchObject({ expected: 127, status: 'priced' });
    expect(at({ level: 47, zone: 'L', quantity: 2 })).toMatchObject({ expected: 212, status: 'priced' });
    expect(at({ level: 999 })).toMatchObject({ expected: 209, status: 'priced', reason: 'any_other_level_fallback' });
  });
  it('stays unpriced with explicit reasons instead of inventing inputs', () => {
    expect(at({ date: null })).toMatchObject({ expected: null, status: 'unpriced', reason: 'date_missing' });
    expect(at({ date: '2026-13-01' })).toMatchObject({ expected: null, status: 'unpriced', reason: 'date_invalid' });
    expect(at({ level: null })).toMatchObject({ expected: null, status: 'unpriced', reason: 'level_missing' });
    expect(at({ zone: null })).toMatchObject({ expected: null, status: 'unpriced', reason: 'zone_missing' });
    expect(at({ date: '2027-06-01' })).toMatchObject({ expected: null, status: 'unpriced', reason: 'no_rule' });
    expect(expectedLogisticsFee(rows, { feeFamily: 'pick_pack', level: 91, date: '2026-06-01' }))
      .toMatchObject({ expected: null, status: 'unpriced', reason: 'level_not_listed' });
    expect(expectedLogisticsFee([...rows, { ...rows[0], feeFamily: 'air', zone: null, amount: null }], { feeFamily: 'air', level: 1, zone: 'L', date: '2026-06-01' }))
      .toMatchObject({ expected: null, status: 'unpriced', reason: 'amount_unverified' });
  });
});

describe('feeAudit Myntra logistics attachment', () => {
  const { rows } = normalizeMyntraLogisticsRows({
    ...META,
    reverse: [{ level: 'Level 1', L: 106, Z: 127, N: 182 }],
    forward: [{ level: 'Level 1', L: 48, Z: 48, N: 48 }],
    pickPack: [{ level: 'Level 1', amount: 17 }],
  });
  const rc = {
    commission: [{ category: 'kurta', brandName: null, startDate: '2026-01-01', endDate: null, priceMin: 0, priceMax: 999999, rate: 0.1 }],
    fixedFee: [{ category: 'kurta', fulfilmentType: 'ALL', startDate: '2026-01-01', endDate: null, priceMin: 0, priceMax: 999999, rate: 27 }],
    collectionFee: [], pickAndPack: [], reverseShipping: [], franchiseFee: [],
    myntraLogisticsFees: rows, sellerAccount: 'myntra_vb',
  };
  const myntraRow = (overrides = {}) => ({
    order_item_id: 'OI-M1', order_date: '2026-06-05', marketplace: 'myntra', seller_account: 'myntra_vb',
    rate_category: 'Kurta', master_category: 'Kurta Sets', fulfilment_type: 'PPMP', order_type: 'prepaid',
    qty: 1, final_invoice_amount: 1000, total_share_amount: 1000, has_settlement: true, settled_row_count: 1,
    settled_sale_amount: 1000, settled_quantity: 1,
    commission: -100, fixed_fee: -27, collection_fee: 0, pick_pack_fee: 0, franchise_fee: 0,
    shipping_fee: 0, reverse_shipping: -127, gst_on_mp_fees: 0, tcs: 0, tds: 0, net_bank: 873, refund_amount: 0,
    dispute_statuses: null, ...overrides,
  });

  it('prices logistics only with level+zone, and never for other marketplaces', () => {
    const withLevel = auditOrder(rc, myntraRow({ myntra_level: 1, myntra_zone: 'Z' }));
    expect(withLevel.logistics.reverse).toMatchObject({ expected: 127, status: 'priced' });
    expect(withLevel.logistics.forward).toMatchObject({ expected: 48, status: 'priced' });
    expect(withLevel.logistics.pick_pack).toMatchObject({ expected: 17, status: 'priced' });
    expect(withLevel.logistics.collection).toMatchObject({ expected: null, status: 'unpriced', reason: 'collection_range_unverified' });

    const withoutLevel = auditOrder(rc, myntraRow());
    expect(withoutLevel.logistics.reverse).toMatchObject({ expected: null, status: 'unpriced', reason: 'level_missing' });

    const flipkart = auditOrder(rc, myntraRow({ marketplace: 'flipkart', seller_account: 'default', myntra_level: 1, myntra_zone: 'Z' }));
    expect(flipkart.logistics).toBeUndefined();

    // With logistics pick-pack rows present, the rc_pick_pack expectation
    // stands down so one fee never carries two conflicting expectations.
    const rcWithLegacyPickPack = {
      ...rc,
      pickAndPack: [{ category: 'kurta', brandName: null, fulfilmentType: 'ALL', startDate: '2026-01-01', endDate: null, priceMin: 0, priceMax: 999999, rate: 999 }],
    };
    const conflict = auditOrder(rcWithLegacyPickPack, myntraRow({ myntra_level: 1, myntra_zone: 'Z', pick_pack_fee: -5 }));
    expect(conflict.expected.pickPack).toBeNull();
    expect(conflict.lines.some(line => line.key === 'pick_pack')).toBe(false);
    expect(conflict.logistics.pick_pack).toMatchObject({ expected: 17, status: 'priced' });
  });

  it('keeps the legacy pick & pack comparison when logistics cannot price the order', () => {
    const rcWithLegacyPickPack = {
      ...rc,
      pickAndPack: [{ category: 'kurta', brandName: null, fulfilmentType: 'ALL', startDate: '2026-01-01', endDate: null, priceMin: 0, priceMax: 999999, rate: 999 }],
    };
    // No portal level on the order: the level-based fee is unpriced, so
    // the settled pick_pack_fee must still be audited against rc_pick_pack
    // instead of going unaudited behind a bare row-existence check.
    const noLevel = auditOrder(rcWithLegacyPickPack, myntraRow({ pick_pack_fee: -5 }));
    expect(noLevel.logistics.pick_pack).toMatchObject({ expected: null, status: 'unpriced', reason: 'level_missing' });
    expect(noLevel.expected.pickPack).not.toBeNull();
    expect(noLevel.lines.some(line => line.key === 'pick_pack')).toBe(true);

    // Level present but the order predates the logistics card: same rule.
    const stale = auditOrder(rcWithLegacyPickPack, myntraRow({ myntra_level: 1, myntra_zone: 'Z', order_date: '2026-01-05', pick_pack_fee: -5 }));
    expect(stale.logistics.pick_pack).toMatchObject({ expected: null, status: 'unpriced', reason: 'no_rule' });
    expect(stale.expected.pickPack).not.toBeNull();
    expect(stale.lines.some(line => line.key === 'pick_pack')).toBe(true);
  });

  it('reports a checked status when only the logistics fee prices the order', () => {
    const legacy = { category: 'kurta', brandName: null, fulfilmentType: 'ALL', startDate: '2026-01-01', endDate: null, priceMin: 0, priceMax: 999999, rate: 999 };
    // No compared rc_* fee prices this order; the level-based pick & pack
    // does. The audit ran on logistics evidence, so it is checked ('ok'),
    // not 'no_rule' — and totals stay unchanged (no compared lines).
    const nonePrice = { ...rc, commission: [], fixedFee: [], collectionFee: [], franchiseFee: [], pickAndPack: [legacy] };
    const pricedOnly = auditOrder(nonePrice, myntraRow({ myntra_level: 1, myntra_zone: 'Z', pick_pack_fee: -5 }));
    expect(pricedOnly.status).toBe('ok');
    expect(pricedOnly.expected.pickPack).toBeNull();
    expect(pricedOnly.lines.some(line => line.key === 'pick_pack')).toBe(false);
    expect(pricedOnly.logistics.pick_pack).toMatchObject({ expected: 17, status: 'priced' });

    // A card holding only logistics rows is a configured card: it must
    // not collapse to no_rule / null before the logistics evidence runs.
    expect(rulesConfigured({ myntraLogisticsFees: rows })).toBe(true);
    const logisticsOnly = { commission: [], fixedFee: [], collectionFee: [], franchiseFee: [], pickAndPack: [], myntraLogisticsFees: rows, sellerAccount: 'myntra_vb' };
    const only = auditOrder(logisticsOnly, myntraRow({ myntra_level: 1, myntra_zone: 'Z', pick_pack_fee: -5 }));
    expect(only.status).toBe('ok');
    expect(only.logistics.pick_pack).toMatchObject({ expected: 17, status: 'priced' });
  });
});
