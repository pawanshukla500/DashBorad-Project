import { describe, expect, it, vi } from 'vitest';
import { applyShipmentCentres, parseShipmentCentres } from '../services/amazonSpApi/shipments.js';

const HEAD = 'amazon-order-id\tsku\tbuyer-email\tship-city\tfulfillment-center-id';

describe('shipments report', () => {
  it('reads only order, SKU and centre, and keeps every warehouse of a line', () => {
    const rows = parseShipmentCentres([HEAD, '1\tA\tsecret@x.in\tPune\tqwhf', '1\tB\ta@b.c\tPune\tDEL5', '1\tA\ta@b.c\tPune\tBLR8', '2\tA\t\t\t'].join('\n'));
    expect(rows).toEqual([
      { order_id: '1', sku: 'A', fc: 'QWHF', order_item_id: null },
      { order_id: '1', sku: 'B', fc: 'DEL5', order_item_id: null },
      { order_id: '1', sku: 'A', fc: 'BLR8', order_item_id: null },
    ]);
    expect(JSON.stringify(rows)).not.toContain('secret');
  });

  it('refuses a report without the centre column', () => {
    expect(() => parseShipmentCentres('amazon-order-id\tsku\n1\tA')).toThrow(/fulfillment-center-id/);
  });

  it('sets warehouse, type and zone per line of a multi-SKU order and skips lines not stored yet', async () => {
    const updates = [];
    const pool = { query: vi.fn(async (sql, p) => {
      if (/FROM amazon_fc_master/.test(sql)) return { rows: [{ fc_code: 'QWHF', city: 'Surat', state: 'Gujarat', fc_type: 'FBA' }] };
      if (/SELECT order_id, sku, delivery_city/.test(sql)) return { rows: [{ order_id: '1', sku: 'A', delivery_city: 'Pune', delivery_state: 'Maharashtra' }, { order_id: '1', sku: 'B', delivery_city: 'Pune', delivery_state: 'Maharashtra' }] };
      updates.push(JSON.parse(p[0])); return { rowCount: JSON.parse(p[0]).length };
    }) };
    const calculateZone = vi.fn(() => 'Regional');
    const out = await applyShipmentCentres(pool, [
      { order_id: '1', sku: 'A', fc: 'QWHF' }, { order_id: '1', sku: 'B', fc: 'NEW1' }, { order_id: '9', sku: 'A', fc: 'QWHF' },
    ], { calculateZone });
    expect(out).toEqual({ updated: 2, unknownCentres: ['NEW1'] });
    expect(updates[0]).toEqual([
      { order_id: '1', sku: 'A', fc: 'QWHF', fc_type: 'FBA', zone: 'Regional', order_item_id: null },
      { order_id: '1', sku: 'B', fc: 'NEW1', fc_type: null, zone: null, order_item_id: null }, // unknown centre: warehouse only, never a guessed zone
    ]);
  });

  it('sends one centre per line so a later warehouse cannot replace the first', async () => {
    const updates = [];
    const pool = { query: vi.fn(async (sql, p) => {
      if (/FROM amazon_fc_master/.test(sql)) return { rows: [{ fc_code: 'QWHF', city: 'Surat', state: 'Gujarat', fc_type: 'Flex' }, { fc_code: 'BLR8', city: 'Bengaluru', state: 'Karnataka', fc_type: 'FBA' }] };
      if (/SELECT order_id, sku, delivery_city/.test(sql)) return { rows: [{ order_id: '1', sku: 'A', delivery_city: 'Pune', delivery_state: 'Maharashtra' }] };
      updates.push(JSON.parse(p[0])); return { rowCount: 1 };
    }) };
    await applyShipmentCentres(pool, [
      { order_id: '1', sku: 'A', fc: 'QWHF', order_item_id: '11' },
      { order_id: '1', sku: 'A', fc: 'BLR8', order_item_id: '11' },
    ], { calculateZone: () => 'Regional' });
    expect(updates[0]).toEqual([{ order_id: '1', sku: 'A', fc: 'QWHF', fc_type: 'Flex', zone: 'Regional', order_item_id: '11' }]);
  });
});
