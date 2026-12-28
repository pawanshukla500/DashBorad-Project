import { describe, expect, it, vi } from 'vitest';
import { amazonLedgerScopeSql, amazonOrderIdsFor } from '../routes/data.js';

// Order lookups restrict the Amazon branch of unified_settlements by order id, so it must receive every order
// id whose ledger rows can carry the looked-up id; a missing one would hide money from the drawer and search.
const AMAZON_ORDER = '408-0000000-0000001';

describe('Amazon ledger scope', () => {
  const noDb = { query: vi.fn(async () => { throw new Error('unexpected query'); }) };

  it('takes the order ids of the matched orders rows and the looked-up id itself', async () => {
    expect(await amazonOrderIdsFor(noDb, 'ITEM-1', [{ orderId: AMAZON_ORDER }, { order_id: 'OD-2' }]))
      .toEqual(['ITEM-1', AMAZON_ORDER, 'OD-2']);
  });

  it('reads the order id out of a ledger-only AMZ: key', async () => {
    const db = { query: vi.fn(async () => ({ rows: [] })) };
    expect(await amazonOrderIdsFor(db, `AMZ:${AMAZON_ORDER}:SKU-1`, [])).toContain(AMAZON_ORDER);
  });

  it('asks the ledger for the order behind a settlement item code with no orders row', async () => {
    const db = { query: vi.fn(async () => ({ rows: [{ order_id: AMAZON_ORDER }] })) };
    expect(await amazonOrderIdsFor(db, '12345678901234', [])).toEqual(['12345678901234', AMAZON_ORDER]);
    expect(db.query.mock.calls[0][1]).toEqual(['12345678901234']);
  });

  it('leaves every other marketplace unrestricted', () => {
    expect(amazonLedgerScopeSql('$3')).toBe("(marketplace IS DISTINCT FROM 'amazon' OR order_id = ANY($3::text[]))");
  });
});
