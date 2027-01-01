import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import { largeXlsx } from '../services/largeXlsx.js';
import { readInBatches } from '../utils/dbBatch.js';

const XLSX = createRequire(import.meta.url)('xlsx');
const cells = (buffer, sheet) => XLSX.utils.sheet_to_json(XLSX.read(buffer, { type: 'buffer', raw: true }).Sheets[sheet], { header: 1, defval: '' });

describe('largeXlsx', () => {
  it('reads back exactly as the same sheet written by SheetJS', async () => {
    const headers = ['order_item_id', 'Notes', 'Amount'];
    const rows = [
      ['12345678901234567890', 'A & B <"x">', 0],
      ['0012', ' spaces \nand a second line ', -12.5],
      ['=1+1', 'हिंदी ₹', 1e21],
      ['last', '', ''],
    ];
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([headers, ...rows]), 'Return Tracker');
    async function* batches() { yield rows.slice(0, 3); yield rows.slice(3); }

    const file = await largeXlsx([
      { name: 'Return Tracker', headers, widths: [24, 30, 10], batches: batches() },
      { name: 'Q & A', headers: ['Column'], widths: [12], batches: [[['O']]] },
    ]);

    expect(cells(file, 'Return Tracker')).toEqual(cells(XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }), 'Return Tracker'));
    expect(cells(file, 'Return Tracker')[1][0]).toBe('12345678901234567890');
    expect(cells(file, 'Q & A')).toEqual([['Column'], ['O']]);
  });

  it('leaves out characters that would make Excel refuse the file, and keeps a blank sheet readable', async () => {
    const sheet = batches => largeXlsx([{ name: 'S', headers: ['a'], widths: [10], batches }]);
    expect(cells(await sheet([[['x\u0000\u000By']]]), 'S')).toEqual([['a'], ['xy']]);
    expect(cells(await sheet([]), 'S')).toEqual([['a']]);
  });
});

describe('readInBatches', () => {
  const pool = answers => {
    const client = {
      query: vi.fn(async sql => {
        if (!sql.startsWith('FETCH')) return { rows: [] };
        const next = answers.shift();
        if (next instanceof Error) throw next;
        return { rows: next };
      }),
      release: vi.fn(),
    };
    return { client, connect: async () => client };
  };
  const sent = ({ client }) => client.query.mock.calls.map(([sql]) => sql);

  it('reads every batch through one cursor, then gives the connection back', async () => {
    const db = pool([[1, 2], [3], []]);
    const seen = [];
    for await (const rows of readInBatches(db, 'SELECT n FROM t WHERE m = $1', ['flipkart'], 2)) seen.push(rows);
    expect(seen).toEqual([[1, 2], [3]]);
    expect(db.client.query).toHaveBeenCalledWith('DECLARE batch_rows NO SCROLL CURSOR FOR SELECT n FROM t WHERE m = $1', ['flipkart']);
    expect(sent(db).at(-1)).toBe('ROLLBACK');
    expect(db.client.release).toHaveBeenCalledTimes(1);
  });

  it('reports a failed read instead of a shorter file, and still gives the connection back', async () => {
    const db = pool([[['a']], new Error('statement timeout')]);
    await expect(largeXlsx([{ name: 'S', headers: ['h'], widths: [10], batches: readInBatches(db, 'SELECT 1') }])).rejects.toThrow('statement timeout');
    expect(sent(db).at(-1)).toBe('ROLLBACK');
    expect(db.client.release).toHaveBeenCalledTimes(1);
  });
});
