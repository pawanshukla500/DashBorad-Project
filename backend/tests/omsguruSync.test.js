// OMSGuru mapping, schedule and client rules (no network, no database).
import { describe, expect, it } from 'vitest';
import { channelMarketplace, lastNightSlot, omsguruClient, planMappings, startOmsguruScheduler } from '../services/omsguruSync.js';

const listing = (seller_sku, sku_code, marketplace = 'amazon') => ({ seller_sku, sku_code, marketplace });

describe('OMSGuru mapping rules', () => {
  it('maps seller SKUs to master codes, and masters to themselves', () => {
    const plan = planMappings(['EJ-1', 'EJ-2'], [listing(' AMZ-9 ', 'ej-1'), listing('', 'EJ-1'), listing('LOST', 'EJ-404')]);
    expect(plan).toEqual({ mappings: [['EJ-1', 'EJ-1'], ['EJ-2', 'EJ-2'], ['AMZ-9', 'EJ-1']], conflicts: [] });
  });

  it('never maps a seller SKU that points at two masters, across marketplaces or against its own code', () => {
    const plan = planMappings(['EJ-1', 'EJ-2'], [
      listing('SHARED', 'EJ-1'), listing('ej-2', 'EJ-1'), listing('SHARED', 'EJ-2', 'meesho'),
    ]);
    expect(plan.mappings).toEqual([['EJ-1', 'EJ-1'], ['EJ-2', 'EJ-2']]);
    expect(plan.conflicts).toEqual([
      { listing: 'ej-2', marketplaces: ['amazon'], masters: ['EJ-2', 'EJ-1'] },
      { listing: 'SHARED', marketplaces: ['amazon', 'meesho'], masters: ['EJ-1', 'EJ-2'] },
    ]);
  });

  it('does not map a master code whose own listing points elsewhere', () => {
    expect(planMappings(['EJ-1', 'EJ-2'], [listing('EJ-2', 'EJ-1'), listing('EJ-2', 'EJ-2', 'meesho')]).mappings)
      .toEqual([['EJ-1', 'EJ-1']]);
  });

  it('names the marketplace of every channel', () => {
    expect(['Amazon FBA', 'Flipkart Advantage', 'Myntra PPMP', 'Meesho', 'Ajio Api'].map(channelMarketplace))
      .toEqual(['amazon', 'flipkart', 'myntra', 'meesho', 'ajio']);
  });

  it('is due from 1 AM India time', () => {
    expect(lastNightSlot(new Date('2027-01-02T19:29:00Z')).toISOString()).toBe('2027-01-01T19:30:00.000Z');
    expect(lastNightSlot(new Date('2027-01-02T19:31:00Z')).toISOString()).toBe('2027-01-02T19:30:00.000Z');
  });
});

describe('OMSGuru client', () => {
  const env = { OMSGURU_API_KEY: 'k', OMSGURU_CLIENT_ID: 'c' };
  const reply = (status, headers = {}) => ({ ok: status === 200, status, headers: new Headers(headers), json: async () => [1] });

  it('waits as told on 429 and retries', async () => {
    const waits = [];
    const answers = [reply(429, { 'retry-after': '7' }), reply(200)];
    const call = omsguruClient({ env, fetchImpl: async () => answers.shift(), sleep: async ms => { waits.push(ms); } });
    expect(await call('skus?last_id=0')).toEqual([1]);
    expect(waits).toEqual([7000]);
  });

  it('reports a refusal without the credentials', async () => {
    const call = omsguruClient({ env, fetchImpl: async () => reply(401), sleep: async () => {} });
    await expect(call('list_channels')).rejects.toThrow('OMSGuru list_channels: HTTP 401');
  });

  it('schedules nothing unless switched on', () => {
    expect(startOmsguruScheduler({ pool: {}, runInBackground: () => {}, env })).toBeNull();
  });
});
