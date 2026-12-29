import { describe, expect, it } from 'vitest';
import { replacedRows } from '../utils/rateCardReplaced';

const row = (start_date, extra) => ({ start_date, end_date: null, price_min: 0, price_max: 999999, ...extra });

describe('which rate rows a later one replaced', () => {
  it('keeps other brands running when one brand changes', () => {
    const rows = [row('2026-12-09', { brand_name: 'SZN' }), row('2026-12-09', { brand_name: 'Anmi' }),
      row('2026-12-16', { brand_name: 'szn ' })];
    expect([...replacedRows('commission', rows)]).toEqual([[rows[0], '2026-12-16']]);
  });

  it('keeps a row the newer period only partly covers, or does not touch', () => {
    const partly = [row('2026-12-09'), row('2026-12-16', { price_max: 500 })];
    expect(replacedRows('commission', partly).size).toBe(0);
    const apart = [row('2026-12-09', { price_min: 10000 }), row('2026-12-16', { price_min: 1, price_max: 9999 })];
    expect(replacedRows('commission', apart).size).toBe(0);
  });

  it('replaces a row that one later period covers between its bands', () => {
    const rows = [row('2026-12-09'), row('2026-12-16', { price_max: 500 }), row('2026-12-16', { price_min: 501 })];
    expect([...replacedRows('commission', rows)]).toEqual([[rows[0], '2026-12-16']]);
    const split = [row('2026-12-09'), row('2026-12-16', { price_max: 500 }), row('2026-12-20', { price_min: 501 })];
    expect(replacedRows('commission', split).size).toBe(0);
  });

  it('matches fulfilment, weight band and weight slab spelling like the server', () => {
    const fees = [row('2026-01-01', { fulfilment_type: 'FBF' }), row('2026-02-01', { fulfilment_type: 'NON_FBF' })];
    expect(replacedRows('fixed_fee', fees).size).toBe(0);
    const weights = [row('2026-01-01', { weight_min: 0, weight_max: 1 }), row('2026-02-01', { weight_min: 1, weight_max: 50000 })];
    expect(replacedRows('pick_pack', weights).size).toBe(0);
    const slabs = [row('2026-01-01', { weight_slab: '0kg-0.5kg' }), row('2026-02-01', { weight_slab: '0–0.5 kg' })];
    expect(replacedRows('reverse_shipping', slabs).get(slabs[0])).toBe('2026-02-01');
  });

  it('lets a later pick and pack row with no weight band replace every band, but not the reverse', () => {
    const banded = [row('2026-01-01', { weight_min: 1, weight_max: 50000 }), row('2026-02-01')];
    expect(replacedRows('pick_pack', banded).get(banded[0])).toBe('2026-02-01');
    expect(replacedRows('pick_pack', [row('2026-01-01'), row('2026-02-01', { weight_min: 0, weight_max: 1 })]).size).toBe(0);
  });

  it('does not offer to close a row that outlives its replacement', () => {
    const rows = [row('2026-01-01'), row('2026-02-01', { end_date: '2026-02-28' })];
    expect(replacedRows('commission', rows).size).toBe(0);
  });
});
