import { describe, expect, it } from 'vitest';
import { recordUnknownAmazonCharges } from '../routes/amazonUpload.js';

describe('unknown Amazon order charges', () => {
  it('raises one fee signal per unclassified deduction of the imported settlements', async () => {
    const inserted = [];
    const pool = {
      query: async (text, values) => {
        if (text.includes('FROM amazon_settlement_lines')) {
          expect(values).toEqual([['S-1']]);
          return { rows: [{ amount_type: 'ItemFees', amount_description: 'New handling levy', lines: 3 }] };
        }
        if (text.includes('INSERT INTO marketplace_fee_signals')) inserted.push(values);
        return { rows: [] };
      },
    };
    await recordUnknownAmazonCharges(pool, ['S-1']);
    expect(inserted[0].slice(0, 5)).toEqual(['amazon', 'default', 'settlement_upload', 'ItemFees', 'New handling levy']);
  });

  it('never fails the import', async () => {
    await expect(recordUnknownAmazonCharges({ query: async () => { throw new Error('down'); } }, ['S-1'])).resolves.toBeUndefined();
  });
});
