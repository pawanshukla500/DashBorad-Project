// OMSGuru fetch and mapping rules (no network, no database).
import { describe, expect, it } from 'vitest';
import { collectMappings, omsguruClient, startOmsguruScheduler } from '../services/omsguruSync.js';

// Answers each list like the API: one page after cursor 0, then an empty page.
const fakeCall = ({ skus, listings }) => async (path, body) => {
  if (path === 'list_channels') return { success: true, data: Object.keys(listings).map(id => ({ id })) };
  if (path.startsWith('skus')) return path.endsWith('=0') ? skus : [];
  return { success: true, data: body.last_id === 0 ? listings[body.channel_company_id] : [] };
};
const skus = [{ id: '1', sku_code: 'EJ-1' }, { id: '2', sku_code: 'EJ-2' }];
const listing = (id, sku_name, oms_sku_id) => ({ id, sku_name, oms_sku_id });

describe('OMSGuru mapping rules', () => {
  it('maps seller SKUs to master codes, and masters to themselves', async () => {
    const found = await collectMappings(fakeCall({ skus, listings: { 10: [listing(1, ' AMZ-9 ', '1'), listing(2, '', '1'), listing(3, 'LOST', '99')] } }));
    expect(found.mappings).toEqual([['EJ-1', 'EJ-1'], ['EJ-2', 'EJ-2'], ['AMZ-9', 'EJ-1']]);
    expect(found).toMatchObject({ listings: 3, unlinked: 2, conflicts: [] });
  });

  it('never maps a seller SKU that points at two masters, across channels or against its own code', async () => {
    const found = await collectMappings(fakeCall({
      skus,
      listings: { 10: [listing(1, 'SHARED', '1'), listing(2, 'ej-2', '1')], 11: [listing(3, 'SHARED', '2')] },
    }));
    expect(found.mappings).toEqual([['EJ-1', 'EJ-1'], ['EJ-2', 'EJ-2']]);
    expect(found.conflicts).toEqual([
      { listing: 'ej-2', masters: ['EJ-2', 'EJ-1'] },
      { listing: 'SHARED', masters: ['EJ-1', 'EJ-2'] },
    ]);
  });

  it('fails the run on anything that is not a list', async () => {
    const broken = async path => (path === 'list_channels' ? { data: [{ id: 1 }] } : { error: -1, message: 'denied' });
    await expect(collectMappings(broken)).rejects.toThrow('unexpected response');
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
