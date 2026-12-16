import { describe, expect, it } from 'vitest';
import { mergeAmazonOrderLines } from '../routes/amazonUpload.js';

describe('mergeAmazonOrderLines', () => {
  it('keeps different SKUs of one order as separate rows', () => {
    const out = mergeAmazonOrderLines([
      { order_id: 'O1', sku: 'A', order_item_id: '1', qty: 1, final_invoice_amount: 100 },
      { order_id: 'O1', sku: 'B', order_item_id: '2', qty: 2, final_invoice_amount: 50 },
    ]);
    expect(out.map(r => r.sku)).toEqual(['A', 'B']);
  });

  it('adds two real lines of the same SKU and drops a repeated order-item-id', () => {
    const out = mergeAmazonOrderLines([
      { order_id: 'O1', sku: 'A', order_item_id: '1', qty: 1, final_invoice_amount: 100.1, item_tax: 5 },
      { order_id: 'O1', sku: 'A', order_item_id: '2', qty: 2, final_invoice_amount: 200.2, item_tax: null },
      { order_id: 'O1', sku: 'A', order_item_id: '2', qty: 2, final_invoice_amount: 200.2, item_tax: null },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ qty: 3, final_invoice_amount: 300.3, item_tax: 5 });
  });
});
