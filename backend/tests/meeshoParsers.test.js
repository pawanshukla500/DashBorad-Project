// Pure Meesho parsers (backend/services/meesho). Synthetic data only; the real exports are checked by a
// throwaway script outside the repo.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PARSER_VERSION, ORDER_HEADERS as PARSER_ORDER_HEADERS, parseDecimal, toUnits, fromUnits, serialToDate, parseSourceDate, normalizeId,
  normalizeSuborder, parentOrderId, normalizeOrderStatus, normalizeLiveStatus, normalizeReturnType, normalizeSubtype, normalizeHeader,
  columnLetter, parseOrderRows, parseReturnRows, parsePaymentWorkbook, summarizePayment, classifyInFile, postingKey, adsKey,
  detectMeeshoKind,
  ORDER_PAYMENT_FIELDS, SETTLEMENT_FORMULA_FIELDS, awbFields,
} from '../services/meesho/index.js';
import { parseSpreadsheet } from '../services/spreadsheetWorker.js';
import {
  serial, sub, ORDER_HEADERS, orderRow, orderRows, returnRow, returnRows, paymentRow, paymentSheets, adsRow, referralRow, compensationRow,
  workbookBuffer, POSITIONAL_OPTIONS, PAYMENT_FIELD_ORDER, FORMULA_LETTERS, OUTSIDE_FORMULA_LETTERS, PAYMENT_HEADERS, PAYMENT_GROUP_ROW,
} from './fixtures/meesho/builders.js';

const sha1 = text => createHash('sha1').update(text).digest('hex');
const orders = rows => parseOrderRows(rows).sheets.Sheet1;
const returns = rows => parseReturnRows(rows).sheets.Sheet1;
const payment = over => parsePaymentWorkbook(paymentSheets(over));
const postings = over => payment(over).sheets['Order Payments'];
const warningOf = (sheet, code) => sheet.warnings.find(w => w.code === code);

describe('decimal', () => {
  it.each([
    ['673.0', '673'], ['-0.0', '0'], ['-0', '0'], ['0.50', '0.5'], ['007.5', '7.5'], ['+5', '5'], ['.5', '0.5'], ['5.', '5'],
    ['1,234.50', '1234.5'], ['1,23,456.00', '123456'], [420, '420'], [-12.5, '-12.5'], ['  9.10 ', '9.1'], [0, '0'], ['0.00000001', '0.00000001'],
  ])('parses %j as %j', (raw, value) => {
    expect(parseDecimal(raw)).toEqual({ value });
  });

  it('treats blank, null and undefined as an empty value, not an error', () => {
    for (const raw of ['', '   ', null, undefined]) expect(parseDecimal(raw)).toEqual({ value: null });
  });

  it.each(['abc', 'NaN', 'Infinity', '-Infinity', '1e5', '1E-3', '--5', '1,23', '12,34.5', '1.2.3', '$5', '5%', '.', '-', '(5)', '0x10'])(
    'rejects the text %j', raw => {
      const r = parseDecimal(raw);
      expect(r.value).toBeNull();
      expect(r.error).toBeTruthy();
    },
  );

  it('rejects non-finite numbers, other types and values that overflow NUMERIC(20,8)', () => {
    expect(parseDecimal(NaN).error).toBe('not_finite');
    expect(parseDecimal(Infinity).error).toBe('not_finite');
    expect(parseDecimal(true).error).toBe('invalid_type');
    expect(parseDecimal({}).error).toBe('invalid_type');
    expect(parseDecimal('1234567890123').error).toBe('out_of_range');
    expect(parseDecimal('123456789012.5')).toEqual({ value: '123456789012.5' });
    expect(parseDecimal(1e21).error).toBeTruthy();
  });

  it('rounds half away from zero at 8 decimals and flags it only when digits were dropped', () => {
    expect(parseDecimal('0.123456785')).toEqual({ value: '0.12345679', rounded: true });
    expect(parseDecimal('-0.123456785')).toEqual({ value: '-0.12345679', rounded: true });
    expect(parseDecimal('0.123456784999')).toEqual({ value: '0.12345678', rounded: true });
    expect(parseDecimal('0.999999995')).toEqual({ value: '1', rounded: true });
    expect(parseDecimal('-99.99999999999999')).toEqual({ value: '-100', rounded: true });
    expect(parseDecimal('0.12345678000')).toEqual({ value: '0.12345678' });
    expect(parseDecimal('-0.000000001')).toEqual({ value: '0', rounded: true });
    expect(parseDecimal(0.1 + 0.2)).toEqual({ value: '0.3', rounded: true });
  });

  it('converts to and from BigInt units exactly', () => {
    expect(toUnits('673.5')).toBe(67350000000n);
    expect(toUnits('-0.00000001')).toBe(-1n);
    expect(toUnits('5')).toBe(500000000n);
    expect(fromUnits(toUnits('-1234.5678'))).toBe('-1234.5678');
    expect(fromUnits(0n)).toBe('0');
    expect(fromUnits(-1n)).toBe('-0.00000001');
    expect(fromUnits(toUnits('0.1') + toUnits('0.2'))).toBe('0.3'); // the float sum is 0.30000000000000004
    expect(() => toUnits('1e5')).toThrow(RangeError);
    expect(() => toUnits('0.123456789')).toThrow(RangeError);
    expect(() => toUnits(5)).toThrow(RangeError);
  });
});

describe('dates', () => {
  const viaDate = n => new Date(Date.UTC(1899, 11, 30) + n * 86400000).toISOString().slice(0, 10);

  it('converts every plausible Excel serial like an independent UTC calendar', () => {
    for (let n = 36526; n <= 73415; n++) {
      if (serialToDate(n).date !== viaDate(n)) throw new Error(`serial ${n}: ${serialToDate(n).date} vs ${viaDate(n)}`);
    }
    expect(serialToDate(36526)).toEqual({ date: '2000-01-01', time: null });
    expect(serialToDate(73415)).toEqual({ date: '2100-12-31', time: null });
    expect(serialToDate(46239)).toEqual({ date: '2026-08-05', time: null });
    expect(serialToDate(serial(2024, 2, 29)).date).toBe('2024-02-29');
  });

  it('reads the fractional part as a clock time and carries a day that rounds up', () => {
    expect(serialToDate(46239.5)).toEqual({ date: '2026-08-05', time: '12:00:00' });
    expect(serialToDate(serial(2026, 8, 5, 1, 19, 29))).toEqual({ date: '2026-08-05', time: '01:19:29' });
    expect(serialToDate(46239.9999999999)).toEqual({ date: '2026-08-06', time: '00:00:00' });
  });

  it('rejects serials outside 36526..73415 and non-numbers', () => {
    for (const n of [0, 1, 59, 60, 36525, 73416, -5, NaN, Infinity]) expect(serialToDate(n)).toBeNull();
    expect(parseSourceDate(5)).toBeNull();
  });

  it('accepts only the documented text forms and takes them as written', () => {
    expect(parseSourceDate('2026-08-03')).toEqual({ date: '2026-08-03', time: null });
    expect(parseSourceDate(' 2026-07-30 01:19:29 ')).toEqual({ date: '2026-07-30', time: '01:19:29' });
    expect(parseSourceDate('2026-07-30T23:59:59')).toEqual({ date: '2026-07-30', time: '23:59:59' });
    expect(parseSourceDate('2026-07-30T23:59:59.123Z')).toEqual({ date: '2026-07-30', time: '23:59:59' }); // calendar date as written, never shifted
    expect(parseSourceDate('2026-07-30T23:59:59+05:30')).toEqual({ date: '2026-07-30', time: '23:59:59' });
    expect(parseSourceDate('05-08-2026')).toEqual({ date: '2026-08-05', time: null }); // day first, never month first
    expect(parseSourceDate('5/8/2026')).toEqual({ date: '2026-08-05', time: null });
    expect(parseSourceDate('31/12/2026')).toEqual({ date: '2026-12-31', time: null });
  });

  it('never guesses: impossible, ambiguous or unsupported values are null', () => {
    for (const bad of [
      '2026-02-30', '2026-13-01', '2026-00-10', '2026-08-05 24:00:00', '2026-08-05 10:61:00', '05/13/2026', '31/04/2026', '2026/08/05',
      '5-8-26', '05-08/2026', '46239', 'August 5, 2026', '', '   ', '1999-12-31', '2101-01-01',
    ]) expect(parseSourceDate(bad), bad).toBeNull();
    for (const bad of [null, undefined, true, new Date('2026-08-05T00:00:00Z'), {}]) expect(parseSourceDate(bad)).toBeNull();
  });

  it('is independent of the machine time zone (workbook parsed in three zones gives identical dates)', () => {
    const buffer = workbookBuffer({
      Orders: orderRows(orderRow({ date: serial(2026, 8, 5) }), orderRow({ suborder: sub(2), date: serial(2026, 3, 29) }), orderRow({ suborder: sub(3), date: '2026-10-25' })),
      Returns: returnRows(returnRow({ created: serial(2026, 10, 25), dispatch: serial(2026, 3, 29) })),
    });
    const script = `
      import fs from 'node:fs';
      import { parseSpreadsheet } from ${JSON.stringify(new URL('../services/spreadsheetWorker.js', import.meta.url).href)};
      import { parseOrderRows, parseReturnRows } from ${JSON.stringify(new URL('../services/meesho/index.js', import.meta.url).href)};
      const wb = await parseSpreadsheet(Buffer.from(fs.readFileSync(0, 'utf8'), 'base64'), ${JSON.stringify(POSITIONAL_OPTIONS)});
      const o = parseOrderRows(wb.Sheets.Orders).sheets.Sheet1.rows;
      const r = parseReturnRows(wb.Sheets.Returns).sheets.Sheet1.rows;
      console.log(JSON.stringify({ offset: new Date(2026, 7, 5).getTimezoneOffset(), dates: o.map(x => x.event_date), fps: o.map(x => x._fp), ret: r.map(x => [x.return_created_date, x.dispatch_date]) }));
    `;
    // A file, not --input-type=module -e: the spreadsheet worker thread would inherit that flag and refuse to start.
    const dir = mkdtempSync(join(tmpdir(), 'meesho-tz-'));
    const file = join(dir, 'probe.mjs');
    writeFileSync(file, script);
    const run = TZ => JSON.parse(execFileSync(process.execPath, [file], {
      input: buffer.toString('base64'), env: { ...process.env, TZ }, encoding: 'utf8',
    }));
    const kolkata = run('Asia/Kolkata');
    const utc = run('UTC');
    const kiritimati = run('Pacific/Kiritimati');
    expect([kolkata.offset, utc.offset, kiritimati.offset]).toEqual([-330, 0, -840]); // the zone really changed
    expect(kolkata.dates).toEqual(['2026-08-05', '2026-03-29', '2026-10-25']);
    expect(utc).toEqual({ ...kolkata, offset: 0 });
    expect(kiritimati).toEqual({ ...kolkata, offset: -840 });
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('ids', () => {
  it('keeps text ids as text, trimming only the outside', () => {
    expect(normalizeId('  316282017260754432_1 ')).toEqual({ value: '316282017260754432_1', cellType: 'string', ok: true });
    expect(normalizeId(' AB 12 ').value).toBe('AB 12');
    expect(normalizeId(null)).toEqual({ value: null, cellType: 'blank', ok: true });
    expect(normalizeId('   ').cellType).toBe('blank');
  });

  it('turns safe integer cells into text and refuses unsafe or fractional numbers', () => {
    expect(normalizeId(270120248)).toEqual({ value: '270120248', cellType: 'number', ok: true });
    expect(normalizeId(2 ** 53 - 1).ok).toBe(true);
    for (const n of [2 ** 53, 316282017260754432, 12.5, NaN, Infinity]) {
      expect(normalizeId(n)).toMatchObject({ value: null, ok: false, reason: 'unsafe_numeric_id' });
    }
    expect(normalizeId(true)).toMatchObject({ ok: false, reason: 'invalid_id_type' });
  });

  it('validates the suborder shape and derives the parent', () => {
    expect(normalizeSuborder('316282017260754432_1')).toMatchObject({ ok: true, value: '316282017260754432_1' });
    expect(normalizeSuborder('316282017260754432_12').value).toBe('316282017260754432_12');
    expect(normalizeSuborder(null)).toMatchObject({ ok: false, reason: 'missing_suborder' });
    expect(normalizeSuborder('316282017260754432')).toMatchObject({ ok: false, reason: 'invalid_suborder' });
    expect(normalizeSuborder('ABC_1')).toMatchObject({ ok: false, reason: 'invalid_suborder' });
    expect(normalizeSuborder(316282017260754432)).toMatchObject({ ok: false, reason: 'unsafe_numeric_id' });
    expect(normalizeSuborder(12345)).toMatchObject({ ok: false, reason: 'invalid_suborder' });
    expect(parentOrderId('316282017260754432_2')).toBe('316282017260754432');
  });
});

describe('status maps', () => {
  it('maps the order credit statuses case-insensitively and flags unknown ones', () => {
    expect(normalizeOrderStatus('delivered')).toMatchObject({ code: 'DELIVERED', known: true });
    expect(normalizeOrderStatus(' RTO_COMPLETE ')).toMatchObject({ code: 'RTO_COMPLETE', known: true });
    expect(normalizeOrderStatus('Door Step Exchanged')).toMatchObject({ code: 'EXCHANGE', known: true });
    for (const s of ['CANCELLED', 'LOST', 'DISPOSED']) expect(normalizeOrderStatus(s).code).toBe(s);
    expect(normalizeOrderStatus('SOMETHING_NEW')).toEqual({ code: 'UNKNOWN', known: false, key: 'SOMETHING_NEW' });
    expect(normalizeOrderStatus(null).code).toBe('UNKNOWN');
  });

  it('maps live payment statuses, return types and subtypes', () => {
    expect(normalizeLiveStatus('Delivered').code).toBe('DELIVERED');
    expect(normalizeLiveStatus('rto').code).toBe('RTO');
    expect(normalizeLiveStatus('')).toEqual({ code: null, known: true });
    expect(normalizeLiveStatus('Teleported')).toEqual({ code: 'UNKNOWN', known: false });
    expect(normalizeReturnType('Customer Return')).toBe('customer_return');
    expect(normalizeReturnType('courier  return (rto)')).toBe('courier_return');
    expect(normalizeReturnType('Refund')).toBeNull();
    expect(normalizeSubtype('forward_RTO')).toBe('FORWARD_RTO');
    expect(normalizeSubtype('exchange rto')).toBe('EXCHANGE_RTO');
    expect(normalizeSubtype('first-ret')).toBe('FIRST_RET');
    expect(normalizeSubtype('')).toBeNull();
  });
});

describe('header matching', () => {
  it('normalizes the known spelling variants', () => {
    expect(normalizeHeader('Supplier Discounted Price (Incl GST and Commision)')).toBe(normalizeHeader('Supplier Discounted Price (Incl. GST and Commission)'));
    expect(normalizeHeader('Warehousing fee (inc Gst)')).toBe(normalizeHeader('Warehousing fee (Incl. GST)'));
    expect(normalizeHeader('Sub\u00a0Order  No ')).toBe('sub order no');
    expect(normalizeHeader('Packet ID')).toBe(normalizeHeader('Packet Id'));
    expect(columnLetter(0)).toBe('A');
    expect(columnLetter(25)).toBe('Z');
    expect(columnLetter(26)).toBe('AA');
    expect(columnLetter(42)).toBe('AQ');
  });

  it('accepts a sheet whose headers use the variants', () => {
    const headers = ORDER_HEADERS.map(h => h.replace('Commision', 'Commission').replace('Incl GST', 'Incl. GST').replace('Sub Order', 'Sub\u00a0Order').replace('Packet Id', 'PACKET ID'));
    const res = parseOrderRows([headers, orderRow()]);
    expect(res.blocking).toEqual([]);
    expect(res.sheets.Sheet1.rows).toHaveLength(1);
  });

  it('blocks a file of the wrong kind with an actionable message and no rows', () => {
    const wrongOrder = parseOrderRows(returnRows(returnRow()));
    expect(wrongOrder.sheets.Sheet1).toMatchObject({ status: 'invalid', rows: [], rejects: [] });
    expect(wrongOrder.blocking).toHaveLength(1);
    expect(wrongOrder.blocking[0]).toContain('Meesho Order file');
    expect(wrongOrder.blocking[0]).toContain('column A should be "Reason for Credit Entry" but is "S No"');
    expect(wrongOrder.periodStart).toBeNull();

    const wrongReturn = parseReturnRows(orderRows(orderRow()));
    expect(wrongReturn.blocking[0]).toContain('Meesho Return file');
    expect(parsePaymentWorkbook({ 'Order Payments': orderRows(orderRow()) }).blocking[0]).toContain('Order Payments');
  });

  it('names a missing or renamed required header', () => {
    const headers = [...ORDER_HEADERS];
    headers[1] = 'Suborder';
    const aliased = parseOrderRows([headers, orderRow()]);
    expect(aliased.blocking).toEqual([]);
    expect(aliased.sheets.Sheet1.rows[0].suborder_no).toBe(orderRow()[1]);
    const missing = [...ORDER_HEADERS];
    missing[1] = 'Not An Order Id';
    const res = parseOrderRows([missing, orderRow()]);
    expect(res.blocking[0]).toMatch(/Sub Order No|not the expected export/);
    const short = parseOrderRows([ORDER_HEADERS.slice(0, 12), orderRow().slice(0, 12)]);
    expect(short.blocking).toEqual([]);
    expect(short.sheets.Sheet1.rows[0].packet_id).toBeNull();
  });

  it('warns about extra trailing columns and ignores them', () => {
    const res = parseOrderRows([[...ORDER_HEADERS, 'Notes', ' '], [...orderRow(), 'hello', null]]);
    expect(res.blocking).toEqual([]);
    expect(res.sheets.Sheet1.rows).toHaveLength(1);
    expect(warningOf(res.sheets.Sheet1, 'extra_columns').message).toContain('Notes');
  });

  it('finds the header under a title row and reports physical rows', () => {
    const res = parseOrderRows([['Meesho export'], ORDER_HEADERS, orderRow()]);
    expect(res.sheets.Sheet1.headerRow).toBe(2);
    expect(res.sheets.Sheet1.rows[0]._row).toBe(3);
    const shifted = parseOrderRows(orderRows(orderRow()), { firstRow: 5 });
    expect([shifted.sheets.Sheet1.headerRow, shifted.sheets.Sheet1.rows[0]._row]).toEqual([5, 6]);
  });

  it('treats an empty sheet as a blocking problem', () => {
    expect(parseOrderRows([]).blocking[0]).toContain('no rows');
    expect(parseOrderRows([[null], []]).sheets.Sheet1.status).toBe('empty');
    expect(parseOrderRows(orderRows()).sheets.Sheet1).toMatchObject({ status: 'empty', dataRows: 0 });
    expect(parseOrderRows(orderRows()).blocking).toEqual([]);
  });
});

describe('order parser', () => {
  it('builds the canonical event row', () => {
    const res = parseOrderRows(orderRows(orderRow({ source: 'Ad order', packet: 'PKT1', size: 'XL', qty: 2 })));
    const [row] = res.sheets.Sheet1.rows;
    expect(res.dataset).toBe('orders');
    expect(res.parserVersion).toBe(PARSER_VERSION);
    expect(PARSER_VERSION).toBe('meesho-2026.12.2');
    expect(row).toMatchObject({
      suborder_no: sub(1), parent_order_id: '316000000000000001', credit_status_raw: 'DELIVERED', credit_status: 'DELIVERED', catalog_id: '270120248',
      event_date: '2026-08-05', order_source_raw: 'Ad order', is_ad_order: true, state_raw: 'Delhi', product_name: 'Test Kurti', sku: 'SKU-1', size: 'XL',
      quantity: 2, listed_price: '420', discounted_price: '408', packet_id: 'PKT1', _row: 2,
    });
    expect(row.event_key).toBe(sha1(`${sub(1)}|DELIVERED|2026-08-05|PKT1`));
    expect(row._fp).toMatch(/^[0-9a-f]{64}$/);
    expect(row.parent_order_id).toBe(sub(1).split('_')[0]);
    expect(res.periodStart).toBe('2026-08-05');
  });

  it('converts a numeric SKU cell to text and keeps blank ad/packet fields empty', () => {
    const [row] = orders(orderRows(orderRow({ sku: 12345, packet: 987654 }))).rows;
    expect(row).toMatchObject({ sku: '12345', packet_id: '987654', is_ad_order: false, order_source_raw: null });
    expect(row.event_key).toBe(sha1(`${sub(1)}|DELIVERED|2026-08-05|987654`));
    const blank = orders(orderRows(orderRow({ source: null, packet: null }))).rows[0];
    expect(blank.event_key).toBe(sha1(`${sub(1)}|DELIVERED|2026-08-05|`));
  });

  it('keeps a long suborder text exactly and quarantines an unsafe numeric one', () => {
    const long = '316282017260754432_1';
    const sheet = orders(orderRows(
      orderRow({ suborder: long }),
      orderRow({ suborder: 316282017260754432 }),
      orderRow({ suborder: '316282017260754432' }),
      orderRow({ suborder: null }),
      orderRow({ suborder: 'ABC_1' }),
    ));
    expect(sheet.rows.map(r => [r.suborder_no, r._row])).toEqual([[long, 2]]);
    expect(sheet.rejects.map(r => [r.row, r.reason])).toEqual([[3, 'unsafe_numeric_id'], [4, 'invalid_suborder'], [5, 'missing_suborder'], [6, 'invalid_suborder']]);
    expect(sheet.rejects[0]).toMatchObject({ sheet: 'Sheet1' });
    expect(sheet.rejects[0].raw).toHaveLength(13);
    expect(sheet.dataRows).toBe(5);
  });

  it('rejects rows with a missing or invalid date, a bad quantity, bad money or an unsafe id', () => {
    const sheet = orders(orderRows(
      orderRow({ date: null }), orderRow({ date: 5 }), orderRow({ date: 'soon' }),
      orderRow({ qty: 0 }), orderRow({ qty: -1 }), orderRow({ qty: 1.5 }), orderRow({ qty: null }), orderRow({ qty: 'two' }),
      orderRow({ listed: 'abc' }), orderRow({ discounted: '1e3' }), orderRow({ sku: 12.5 }), orderRow({ packet: 316282017260754432 }),
    ));
    expect(sheet.rows).toEqual([]);
    expect(sheet.rejects.map(r => r.reason)).toEqual([
      'missing:order_date', 'invalid_date:order_date', 'invalid_date:order_date',
      'invalid_quantity', 'invalid_quantity', 'invalid_quantity', 'invalid_quantity', 'invalid_quantity',
      'invalid_money:listed_price', 'invalid_money:discounted_price', 'unsafe_numeric_id:sku', 'unsafe_numeric_id:packet_id',
    ]);
  });

  it('accepts quantity 2 and 5, as a number or numeric text, and text dates', () => {
    const rows = orders(orderRows(orderRow({ qty: 2 }), orderRow({ suborder: sub(2), qty: 5 }), orderRow({ suborder: sub(3), qty: '3', date: '05-08-2026' }), orderRow({ suborder: sub(4), qty: '2.0' }))).rows;
    expect(rows.map(r => r.quantity)).toEqual([2, 5, 3, 2]);
    expect(rows[2].event_date).toBe('2026-08-05');
  });

  it('keeps repeated suborder rows with different statuses or packets as distinct events', () => {
    const sheet = orders(orderRows(
      orderRow({ status: 'DELIVERED' }),
      orderRow({ status: 'DOOR_STEP_EXCHANGED' }),
      orderRow({ status: 'DELIVERED', packet: 'PKT-2' }),
      orderRow({ status: 'DELIVERED', date: serial(2026, 9, 1) }),
    ));
    const cls = classifyInFile(sheet.rows);
    expect(cls.unique).toHaveLength(4);
    expect(new Set(sheet.rows.map(r => r.event_key)).size).toBe(4);
    expect(cls.duplicates).toEqual([]);
    expect(cls.conflicts).toEqual([]);
    expect(sheet.rows[1].credit_status).toBe('EXCHANGE');
    expect(sheet.rows[1].credit_status_raw).toBe('DOOR_STEP_EXCHANGED');
  });

  it('classifies exact duplicate rows and conflicting variants of one event', () => {
    const exact = orders(orderRows(orderRow(), orderRow(), orderRow({ suborder: sub(2) })));
    const cls = classifyInFile(exact.rows);
    expect(cls.unique.map(r => r._row)).toEqual([2, 4]);
    expect(cls.duplicates.map(r => r._row)).toEqual([3]);
    expect(cls.conflicts).toEqual([]);

    const changed = orders(orderRows(orderRow({ listed: 420 }), orderRow({ listed: 430 }), orderRow({ listed: 420 })));
    const conflict = classifyInFile(changed.rows);
    expect(conflict.unique).toEqual([]);
    expect(conflict.duplicates).toEqual([]);
    expect(conflict.conflicts.map(r => r._row)).toEqual([2, 3, 4]); // every variant, none applied
  });

  it('flags unknown statuses without merging two different unknown events', () => {
    const sheet = orders(orderRows(orderRow({ status: 'WEIRD_ONE' }), orderRow({ status: 'WEIRD_TWO' }), orderRow({ status: null })));
    expect(sheet.rows.map(r => r.credit_status)).toEqual(['UNKNOWN', 'UNKNOWN', 'UNKNOWN']);
    expect(new Set(sheet.rows.map(r => r.event_key)).size).toBe(3);
    expect(warningOf(sheet, 'unknown_order_status')).toMatchObject({ count: 3, rows: [2, 3, 4] });
    expect(warningOf(sheet, 'unknown_order_status').values).toEqual(['WEIRD_ONE', 'WEIRD_TWO', '']);
    expect(warningOf(orders(orderRows(orderRow({ source: 'Organic' }))), 'unknown_order_source').values).toEqual(['Organic']);
  });

  it('skips blank rows without counting them and reports the period and physical rows', () => {
    const sheet = orders(orderRows(orderRow({ date: serial(2026, 9, 9) }), [], orderRow({ suborder: sub(2), date: serial(2026, 8, 1) }), Array(13).fill(null), orderRow({ suborder: sub(3), date: serial(2026, 10, 31) })));
    expect(sheet.rows.map(r => r._row)).toEqual([2, 4, 6]);
    expect(sheet.skipped.blank).toBe(2);
    expect(sheet.dataRows).toBe(3);
    const res = parseOrderRows(orderRows(orderRow({ date: serial(2026, 9, 9) }), orderRow({ suborder: sub(2), date: serial(2026, 8, 1) })));
    expect([res.periodStart, res.periodEnd]).toEqual(['2026-08-01', '2026-09-09']);
  });

  it('rounds prices over 8 decimals with a warning, never silently', () => {
    const sheet = orders(orderRows(orderRow({ listed: '420.123456789' })));
    expect(sheet.rows[0].listed_price).toBe('420.12345679');
    expect(warningOf(sheet, 'rounded_decimal')).toMatchObject({ count: 1, values: ['listed_price'] });
  });

  it('exports the same header list the fixtures were written against', () => {
    expect(PARSER_ORDER_HEADERS.map(normalizeHeader)).toEqual(ORDER_HEADERS.map(normalizeHeader));
  });
});

describe('return parser', () => {
  it('builds the canonical return event', () => {
    const res = parseReturnRows(returnRows(returnRow({ dispatch: serial(2026, 8, 10) })));
    const [row] = res.sheets.Sheet1.rows;
    expect(res.dataset).toBe('returns');
    expect(row).toMatchObject({
      suborder_no: sub(1), parent_order_id: sub(1).split('_')[0], source_serial: '1', product_name: 'Test Kurti', sku: 'SKU-1', variation: 'M',
      meesho_pid: null, category: 'Kurtis', quantity: 1, dispatch_date: '2026-08-10', return_created_date: '2026-08-20', return_type_raw: 'Customer Return',
      return_type: 'customer_return', sub_type_raw: 'FIRST_RET', sub_type: 'FIRST_RET', expected_delivery_date: '2026-08-23', courier_partner: 'Delhivery',
      status_raw: 'Delivered', status: 'delivered_portal', attempt: 1, tracking_link: 'https://track.example.test/p/123456789', _row: 2,
    });
    expect(row.return_event_id).toBe(`mre_${sha1(`${sub(1)}|2026-08-20|customer_return|FIRST_RET`)}`);
    expect(res.periodStart).toBe('2026-08-20');
  });

  it('keeps FIRST_RET, SECOND_RET and exchange_RTO as distinct events with normalized subtypes', () => {
    const sheet = returns(returnRows(
      returnRow({ subtype: 'FIRST_RET' }),
      returnRow({ subtype: 'SECOND_RET', created: serial(2026, 9, 5) }),
      returnRow({ subtype: 'exchange_RTO', type: 'Courier Return (RTO)' }),
      returnRow({ subtype: 'forward_RTO', type: 'Courier Return (RTO)', created: serial(2026, 9, 6) }),
    ));
    expect(sheet.rows.map(r => r.sub_type)).toEqual(['FIRST_RET', 'SECOND_RET', 'EXCHANGE_RTO', 'FORWARD_RTO']);
    expect(sheet.rows.map(r => r.sub_type_raw)).toEqual(['FIRST_RET', 'SECOND_RET', 'exchange_RTO', 'forward_RTO']);
    expect(sheet.rows.map(r => r.return_type)).toEqual(['customer_return', 'customer_return', 'courier_return', 'courier_return']);
    expect(new Set(sheet.rows.map(r => r.return_event_id)).size).toBe(4);
    expect(sheet.warnings).toEqual([]);
  });

  it('does not use S No in the identity or the fingerprint', () => {
    const sheet = returns(returnRows(returnRow({ sno: 1 }), returnRow({ sno: 977 })));
    expect(sheet.rows.map(r => r.source_serial)).toEqual(['1', '977']);
    expect(sheet.rows[0].return_event_id).toBe(sheet.rows[1].return_event_id);
    expect(sheet.rows[0]._fp).toBe(sheet.rows[1]._fp);
    const cls = classifyInFile(sheet.rows, r => r.return_event_id);
    expect([cls.unique.length, cls.duplicates.length, cls.conflicts.length]).toEqual([1, 1, 0]);
  });

  it('keeps the rounded Order Number as raw text with its cell type and never uses it', () => {
    const sheet = returns(returnRows(returnRow({ orderNumber: 361843558051475000 }), returnRow({ suborder: sub(2), orderNumber: '361843558051475009' }), returnRow({ suborder: sub(3), orderNumber: null })));
    expect(sheet.rows.map(r => [r.order_number_raw, r.order_number_cell_type])).toEqual([
      ['361843558051475000', 'number'], ['361843558051475009', 'string'], [null, 'blank'],
    ]);
    expect(sheet.rows.map(r => r.suborder_no)).toEqual([sub(1), sub(2), sub(3)]);
  });

  it('grades the AWB: imprecise numbers, link mismatches, exact text and missing', () => {
    expect(awbFields(1490712166522950, 'https://track.example.test/p/1490712166522959')).toMatchObject({
      awb_raw: '1490712166522950', awb_cell_type: 'number', awb_link_candidate: '1490712166522959', awb_confidence: 'imprecise_numeric',
    });
    expect(awbFields(1490712166522950, 'https://track.example.test/p/1490712166522950').awb_confidence).toBe('exact'); // the link confirms every digit
    expect(awbFields(14907121665229, 'https://track.example.test/p/14907121665229?x=1').awb_confidence).toBe('exact');
    expect(awbFields(14907121665229, 'https://track.example.test/p/14907121665230').awb_confidence).toBe('link_mismatch');
    expect(awbFields(14907121665229, null).awb_confidence).toBe('exact');
    expect(awbFields('VL0098776655', 'https://track.example.test/p/98776655').awb_confidence).toBe('exact');
    expect(awbFields('VL0098776655', 'https://track.example.test/p/11112222').awb_confidence).toBe('link_mismatch');
    expect(awbFields('ABCDEF', 'https://www.example.test/track').awb_link_candidate).toBeNull();
    expect(awbFields(null, 'https://track.example.test/p/98776655')).toMatchObject({ awb_raw: null, awb_cell_type: 'blank', awb_confidence: 'missing', awb_display: null });
    expect(awbFields(12.5, null).awb_confidence).toBe('imprecise_numeric');
    const sheet = returns(returnRows(returnRow({ awb: 1490712166522950, link: 'https://track.example.test/p/1490712166522959' })));
    expect(sheet.rows[0]).toMatchObject({ awb_confidence: 'imprecise_numeric', awb_link_candidate: '1490712166522959', awb_display: '1490712166522950' });
  });

  it('stays linear on hostile cell text (30,000 digits, 30,000 spaces)', () => {
    const started = performance.now();
    expect(awbFields('A', `${'1'.repeat(30000)}x`).awb_link_candidate).toBeNull();
    expect(awbFields('A', `https://t.example.test/p/${'7'.repeat(30000)}`).awb_link_candidate).toHaveLength(30000);
    const sheet = payment({ ads: [adsRow({ duration: `a${' '.repeat(30000)}b` }), adsRow({ duration: `a${' '.repeat(90)}b`, campaign: '2' })] }).sheets['Ads Cost'];
    expect(sheet.rejects.map(r => r.reason)).toEqual(['too_long:deduction_duration']);
    expect(sheet.rows[0]).toMatchObject({ duration_start: null, duration_end: null });
    expect(normalizeHeader(` ${' '.repeat(30000)}x`)).toBe('');
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('reads Attempt NA, null and blank as empty and counts a garbled value', () => {
    const sheet = returns(returnRows(
      returnRow({ attempt: 1 }), returnRow({ suborder: sub(2), attempt: 'NA' }), returnRow({ suborder: sub(3), attempt: 'null' }),
      returnRow({ suborder: sub(4), attempt: null }), returnRow({ suborder: sub(5), attempt: '2' }), returnRow({ suborder: sub(6), attempt: 'many' }),
    ));
    expect(sheet.rows.map(r => r.attempt)).toEqual([1, null, null, null, 2, null]);
    expect(warningOf(sheet, 'invalid_attempt')).toMatchObject({ count: 1, values: ['many'] });
  });

  it('rejects unknown return types and bad quantities, dates and suborders; optional dates degrade to null', () => {
    const sheet = returns(returnRows(
      returnRow({ type: 'Refund' }), returnRow({ type: null }), returnRow({ qty: 0 }), returnRow({ created: null }), returnRow({ created: 'x' }),
      returnRow({ suborder: 316282017260754432 }), returnRow({ suborder: 'bad' }), returnRow({ dispatch: 'garbled', expected: 'garbled' }),
    ));
    expect(sheet.rejects.map(r => r.reason)).toEqual([
      'unknown_return_type', 'missing:return_type', 'invalid_quantity', 'missing:return_created_date', 'invalid_date:return_created_date',
      'unsafe_numeric_id', 'invalid_suborder',
    ]);
    expect(sheet.rows).toHaveLength(1);
    expect(sheet.rows[0]).toMatchObject({ dispatch_date: null, expected_delivery_date: null, _row: 9 });
    expect(warningOf(sheet, 'invalid_optional_date')).toMatchObject({ count: 2, values: ['dispatch_date', 'expected_delivery_date'] });
  });

  it('keeps unknown subtypes and statuses as written but counts them', () => {
    const sheet = returns(returnRows(returnRow({ subtype: 'Third Ret', status: 'In Transit' })));
    expect(sheet.rows[0]).toMatchObject({ sub_type: 'THIRD_RET', sub_type_raw: 'Third Ret', status: 'in_transit', status_raw: 'In Transit' });
    expect(warningOf(sheet, 'unknown_return_subtype').count).toBe(1);
    expect(warningOf(sheet, 'unknown_return_status').count).toBe(1);
  });
});

describe('database-range guards (rows the database could not store are rejected, never aborting an import)', () => {
  it('rejects percentages outside NUMERIC(12,6) and rounds long ones to 6 decimals with a warning', () => {
    const sheet = postings({ postings: [
      paymentRow({ product_gst_pct: '1000000' }), paymentRow({ suborder_no: sub(2), commission_pct: '-1000000.5' }),
      paymentRow({ suborder_no: sub(3), tds_rate_pct: '999999.9999996' }), paymentRow({ suborder_no: sub(4), commission_pct: '999999.5' }),
      paymentRow({ suborder_no: sub(5), tds_rate_pct: '1.23456789' }), paymentRow({ suborder_no: sub(6), product_gst_pct: '-0.0000004' }),
    ] });
    expect(sheet.rejects.map(r => r.reason)).toEqual(['out_of_range:product_gst_pct', 'out_of_range:commission_pct', 'out_of_range:tds_rate_pct']);
    expect(sheet.rows.map(r => [r.commission_pct, r.tds_rate_pct, r.product_gst_pct])).toEqual([['999999.5', '1', '5'], ['0', '1.234568', '5'], ['0', '1', '0']]);
    expect(warningOf(sheet, 'rounded_pct')).toMatchObject({ count: 2, values: ['tds_rate_pct', 'product_gst_pct'] });
  });

  it('rejects quantities and attempts beyond PostgreSQL INT', () => {
    const big = 2 ** 31;
    expect(orders(orderRows(orderRow({ qty: big }), orderRow({ suborder: sub(2), qty: 2 ** 31 - 1 }))).rejects.map(r => r.reason)).toEqual(['invalid_quantity']);
    const ret = returns(returnRows(returnRow({ qty: big }), returnRow({ suborder: sub(2), attempt: big }), returnRow({ suborder: sub(3), attempt: 'many' }), returnRow({ suborder: sub(4), attempt: 2 ** 31 - 1 })));
    expect(ret.rejects.map(r => r.reason)).toEqual(['invalid_quantity', 'out_of_range:attempt']);
    expect(ret.rows.map(r => r.attempt)).toEqual([null, 2 ** 31 - 1]);
    expect(postings({ postings: [paymentRow({ quantity: String(big) })] }).rejects.map(r => r.reason)).toEqual(['invalid_quantity:quantity']);
  });

  it('caps suborder ids at 40 characters and every other id, the AWB, ads duration and program name at 100', () => {
    const longSub = `${'3'.repeat(45)}_1`;
    expect(normalizeSuborder(longSub)).toMatchObject({ ok: false, reason: 'too_long:suborder_no' });
    expect(normalizeSuborder(`${'3'.repeat(38)}_1`).ok).toBe(true);
    expect(normalizeSuborder(`${'3'.repeat(40)}_1`)).toMatchObject({ ok: false, reason: 'too_long:suborder_no' });
    expect(normalizeSuborder(`${'3'.repeat(200)}_1`)).toMatchObject({ ok: false, reason: 'too_long:suborder_no' });
    expect(normalizeId('x'.repeat(100)).ok).toBe(true);
    expect(normalizeId('x'.repeat(101))).toMatchObject({ ok: false, reason: 'too_long' });

    expect(orders(orderRows(orderRow({ suborder: longSub }), orderRow({ sku: 'k'.repeat(101) }))).rejects.map(r => r.reason)).toEqual(['too_long:suborder_no', 'too_long:sku']);
    expect(returns(returnRows(returnRow({ awb: 'A'.repeat(101) }), returnRow({ suborder: sub(2), awb: 'A'.repeat(100) }))).rejects.map(r => r.reason)).toEqual(['too_long:awb_raw']);
    const sheet = payment({
      postings: [paymentRow({ transaction_id: 'T'.repeat(101) }), paymentRow({ suborder_no: sub(2), transaction_id: 'T'.repeat(100) })],
      ads: [adsRow({ duration: 'd'.repeat(101) })], compensation: [compensationRow({ program: 'p'.repeat(101) })],
    }).sheets;
    expect(sheet['Order Payments'].rejects.map(r => r.reason)).toEqual(['too_long:transaction_id']);
    expect(sheet['Ads Cost'].rejects.map(r => r.reason)).toEqual(['too_long:deduction_duration']);
    expect(sheet['Compensation and Recovery'].rejects.map(r => r.reason)).toEqual(['too_long:program_name']);
  });

  it('accepts a blank Total Sale Amount (P) and Sale Return Amount (Q): both stay null and the formula treats them as absent', () => {
    const sheet = postings({ postings: [paymentRow({ sale_amount: '', sale_return_amount: '' })] });
    expect(sheet.rejects).toEqual([]);
    expect(sheet.rows[0]).toMatchObject({ sale_amount: null, sale_return_amount: null, calculated_settlement: '-30' });
    expect(summarizePayment(payment({ postings: [paymentRow({ sale_amount: '', sale_return_amount: '' })] })).orderPayments.totals).toMatchObject({ sale_amount: '0', sale_return_amount: '0' });
  });
});

describe('payment parser', () => {
  it('maps the 43 columns by position even though two header names repeat', () => {
    expect(PAYMENT_HEADERS.filter(h => h === 'Fixed Fee (Incl. GST)')).toHaveLength(2);
    expect(ORDER_PAYMENT_FIELDS.map(([name]) => name)).toEqual(PAYMENT_FIELD_ORDER);
    const sheet = postings({
      postings: [paymentRow({ revenue_fixed_fee: '-3.0', deduction_fixed_fee: '-7.0', revenue_warehousing_fee: '-4.0', deduction_warehousing_fee: '-6.0' })],
    });
    expect(sheet.rows[0]).toMatchObject({ revenue_fixed_fee: '-3', deduction_fixed_fee: '-7', revenue_warehousing_fee: '-4', deduction_warehousing_fee: '-6' });
  });

  it('reads the row-3 legend as a legend and starts data on row 4', () => {
    const res = payment();
    const sheet = res.sheets['Order Payments'];
    expect(sheet).toMatchObject({ status: 'ok', headerRow: 2, dataRows: 1, sourceName: 'Order Payments' });
    expect(sheet.skipped).toEqual({ blank: 0, legend: 1, sentinel: 0 });
    expect(sheet.rows[0]._row).toBe(4);
    expect(res.dataset).toBe('payment');
    expect(res.blocking).toEqual([]);
    expect(res.meta.disclaimer).toContain('synthetic disclaimer');
    expect(sheet.warnings).toEqual([]); // the group headings matched too
  });

  it('parses data that starts on row 3 when there is no legend, and never mistakes a first data row with an empty first cell for one', () => {
    const noLegend = postings({ legend: false, postings: [paymentRow({ suborder_no: '', transaction_id: 'TXN2' }), paymentRow()] });
    expect(noLegend.skipped.legend).toBe(0);
    expect(noLegend.rejects.map(r => [r.row, r.reason])).toEqual([[3, 'missing_suborder']]);
    expect(noLegend.rows.map(r => r._row)).toEqual([4]);
  });

  it('turns all-text numbers into canonical decimals', () => {
    const [row] = postings({ postings: [paymentRow({ final_settlement_amount: '673.0', sale_amount: '1,000.50', sale_return_amount: '-0.0', commission_pct: '5.50', shipping_charge: '' })] }).rows;
    expect(row).toMatchObject({ final_settlement_amount: '673', sale_amount: '1000.5', sale_return_amount: '0', commission_pct: '5.5', shipping_charge: null, quantity: 1, listing_price_incl_tax: '420' });
    expect(postings({ postings: [paymentRow({ quantity: '2.0' })] }).rows[0].quantity).toBe(2);
    expect(row.order_datetime).toBe('2026-07-30 01:19:29');
    expect(row.dispatch_date).toBe('2026-08-01');
    expect(row.payment_date).toBe('2026-08-03');
    expect(row.transaction_id).toBe('TXN0000000001');
    expect(row.order_source).toBeNull();
  });

  it('stores every component field distinctly with no truthiness fallback', () => {
    const wide = {
      revenue_fixed_fee: '-3.0', deduction_fixed_fee: '-7.0', revenue_warehousing_fee: '-4.0', deduction_warehousing_fee: '-6.0',
      other_support_service_charge: '-50.0', waiver: '10.0', net_other_support_service_charge: '-40.0', gst_on_net_support_service_charge: '-7.2',
      compensation: '11.0', claims: '22.0', recovery: '-33.0', tcs: '-1.5', tds: '-0.5', return_premium: '-2.0', return_premium_reversal: '2.0',
      gold_platform_fee: '-8.0', mall_platform_fee: '-9.0', gst_compensation_prp_shipping: '1.0', return_shipping_charge: '-12.0',
    };
    const [a, b] = postings({
      postings: [paymentRow(wide), paymentRow({ suborder_no: sub(2), transaction_id: 'TXN2', compensation: '0.0', claims: '0.0', recovery: '-33.0', deduction_fixed_fee: '0.0', revenue_fixed_fee: '-3.0' })],
    }).rows;
    for (const [field, text] of Object.entries(wide)) expect(a[field], field).toBe(String(Number(text)));
    expect([b.compensation, b.claims, b.recovery]).toEqual(['0', '0', '-33']);
    expect([b.revenue_fixed_fee, b.deduction_fixed_fee]).toEqual(['-3', '0']);
    expect(a.residual_over_tolerance).toBe(false);
  });

  it('keeps positive reversal rows signed as exported', () => {
    const [row] = postings({
      postings: [paymentRow({ sale_amount: '-400.0', sale_return_amount: '400.0', return_premium_reversal: '5.0', shipping_charge: '10.0', commission_fee: '20.0' })],
    }).rows;
    expect(row).toMatchObject({ sale_amount: '-400', sale_return_amount: '400', return_premium_reversal: '5', shipping_charge: '10', commission_fee: '20' });
    expect(row.final_settlement_amount).toBe('35');
    expect(row.settlement_residual).toBe('0');
  });

  it('computes the printed-formula residual in BigInt and flags it above 0.01', () => {
    const sheet = postings({
      postings: [
        paymentRow(), // balanced: 400 - 20 - 10 = 370
        paymentRow({ suborder_no: sub(2), transaction_id: 'T2', final_settlement_amount: '370.5' }),
        paymentRow({ suborder_no: sub(3), transaction_id: 'T3', final_settlement_amount: '370.01' }),
        paymentRow({ suborder_no: sub(4), transaction_id: 'T4', final_settlement_amount: '370.02' }),
        paymentRow({ suborder_no: sub(5), transaction_id: 'T5', deduction_fixed_fee: '-7.0', final_settlement_amount: '363.0' }), // Z is outside the formula
        paymentRow({ suborder_no: sub(6), transaction_id: 'T6', sale_amount: '0.1', commission_fee: '0.2', shipping_charge: '', final_settlement_amount: '0.3' }),
        paymentRow({ suborder_no: sub(7), transaction_id: 'T7', sale_amount: '10.12345678', commission_fee: '0.00000001', shipping_charge: '0', final_settlement_amount: '10.12345679' }),
      ],
    });
    expect(sheet.rows.map(r => [r.calculated_settlement, r.settlement_residual, r.residual_over_tolerance])).toEqual([
      ['370', '0', false], ['370', '0.5', true], ['370', '0.01', false], ['370', '0.02', true], ['370', '-7', true],
      ['0.3', '0', false], ['10.12345679', '0', false],
    ]);
    expect(warningOf(sheet, 'residual_over_tolerance')).toMatchObject({ count: 3, rows: [5, 7, 8] });
    expect(SETTLEMENT_FORMULA_FIELDS).toHaveLength(18);
  });

  it('uses the printed formula letters and nothing else', () => {
    const fieldOf = Object.fromEntries(PAYMENT_FIELD_ORDER.map((name, i) => [columnLetter(i), name]));
    expect(SETTLEMENT_FORMULA_FIELDS.slice().sort()).toEqual(FORMULA_LETTERS.map(l => fieldOf[l]).sort());
    for (const l of OUTSIDE_FORMULA_LETTERS) expect(SETTLEMENT_FORMULA_FIELDS).not.toContain(fieldOf[l]);
    // one cell at a time: each formula column moves the calculation by exactly its value, each outside column does not
    const DEFAULTS = { sale_amount: 400, commission_fee: -20, shipping_charge: -10 };
    for (const letter of [...FORMULA_LETTERS, ...OUTSIDE_FORMULA_LETTERS]) {
      const field = fieldOf[letter];
      const [row] = postings({ postings: [paymentRow({ [field]: '1.0', final_settlement_amount: '370.0' })] }).rows;
      expect(Number(row.calculated_settlement), letter).toBe(370 + (FORMULA_LETTERS.includes(letter) ? 1 - (DEFAULTS[field] ?? 0) : 0));
    }
  });

  it('rejects a missing payment date without borrowing the order date', () => {
    const sheet = postings({ postings: [paymentRow({ payment_date: '' }), paymentRow({ suborder_no: sub(2), payment_date: '31-02-2026' }), paymentRow({ suborder_no: sub(3), payment_date: '2026-08-03 10:00:00' })] });
    expect(sheet.rejects.map(r => [r.row, r.reason])).toEqual([[4, 'missing:payment_date'], [5, 'invalid_date:payment_date']]);
    expect(sheet.rows.map(r => [r._row, r.payment_date])).toEqual([[6, '2026-08-03']]);
    expect(sheet.rejects[0].raw[1]).toBe('2026-07-30 01:19:29'); // the order date was there; it is not used
  });

  it('rejects a missing transaction id, a missing settlement amount and invalid money by column name', () => {
    const sheet = postings({
      postings: [
        paymentRow({ transaction_id: '' }), paymentRow({ final_settlement_amount: '' }), paymentRow({ sale_amount: 'abc', final_settlement_amount: '1.0' }), paymentRow({ tcs: '1e3' }),
        paymentRow({ claims: 'NaN', final_settlement_amount: '1.0' }), paymentRow({ commission_pct: '5%' }), paymentRow({ quantity: 'x' }), paymentRow({ suborder_no: '316282017260754432' }),
        paymentRow({ transaction_id: 5.5 }),
      ],
    });
    expect(sheet.rows).toEqual([]);
    expect(sheet.rejects.map(r => r.reason)).toEqual([
      'missing:transaction_id', 'missing:final_settlement_amount', 'invalid_money:sale_amount', 'invalid_money:tcs', 'invalid_money:claims',
      'invalid_money:commission_pct', 'invalid_quantity:quantity', 'invalid_suborder', 'unsafe_numeric_id:transaction_id',
    ]);
    expect(sheet.rejects.map(r => r.row)).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  it('keeps blank optional money as null and a bad optional date as null with a warning', () => {
    const [row] = postings({ postings: [paymentRow({ sale_return_amount: '', order_datetime: 'garbled', dispatch_date: '' })] }).rows;
    expect([row.sale_return_amount, row.order_datetime, row.dispatch_date]).toEqual([null, null, null]);
    expect(row.calculated_settlement).toBe('370');
    const sheet = postings({ postings: [paymentRow({ order_datetime: 'garbled' })] });
    expect(warningOf(sheet, 'invalid_optional_date')).toMatchObject({ count: 1, values: ['order_datetime'] });
  });

  it('keeps the most common payment date of a transaction and quarantines the rest', () => {
    const sheet = postings({
      postings: [
        paymentRow({ suborder_no: sub(1), transaction_id: 'TX', payment_date: '2026-08-04' }),
        paymentRow({ suborder_no: sub(2), transaction_id: 'TX', payment_date: '2026-08-03' }),
        paymentRow({ suborder_no: sub(3), transaction_id: 'TX', payment_date: '2026-08-03' }),
        paymentRow({ suborder_no: sub(4), transaction_id: 'TY', payment_date: '2026-08-09' }),
        paymentRow({ suborder_no: sub(5), transaction_id: 'TY', payment_date: '2026-08-08' }),
      ],
    });
    expect(sheet.rows.map(r => [r._row, r.payment_date])).toEqual([[5, '2026-08-03'], [6, '2026-08-03'], [8, '2026-08-08']]);
    expect(sheet.rejects.map(r => [r.row, r.reason])).toEqual([[4, 'transaction_date_mismatch'], [7, 'transaction_date_mismatch']]);
    expect(sheet.rejects[0].raw[12]).toBe('2026-08-04');
    expect(sheet.dataRows).toBe(5);
  });

  it('classifies payment postings by (transaction, suborder)', () => {
    const sheet = postings({ postings: [paymentRow(), paymentRow(), paymentRow({ suborder_no: sub(2) }), paymentRow({ sale_amount: '401.0' })] });
    const cls = classifyInFile(sheet.rows, postingKey);
    expect(cls.unique.map(r => r._row)).toEqual([6]);
    expect(cls.conflicts.map(r => r._row)).toEqual([4, 5, 7]);
  });

  it('flags non-zero settlement of a live-status the list does not know and rounds float noise', () => {
    const sheet = postings({ postings: [paymentRow({ live_order_status: 'Teleported', return_shipping_charge: '-99.99999999999999', final_settlement_amount: '270.0' })] });
    expect(sheet.rows[0]).toMatchObject({ live_order_status: 'Teleported', live_order_status_norm: 'UNKNOWN', return_shipping_charge: '-100' });
    expect(warningOf(sheet, 'unknown_live_status').count).toBe(1);
    expect(warningOf(sheet, 'rounded_decimal')).toMatchObject({ count: 1, values: ['return_shipping_charge'] });
  });

  it('warns when the group headings above the columns do not match', () => {
    const sheets = paymentSheets();
    sheets['Order Payments'][0] = [...PAYMENT_GROUP_ROW].map(c => (c === 'Deductions' ? 'Cuts' : c));
    expect(warningOf(parsePaymentWorkbook(sheets).sheets['Order Payments'], 'group_heading_mismatch').message).toContain('Deductions');
  });

  describe('Ads Cost', () => {
    it('parses all eight fields and a single-date duration', () => {
      const res = payment({ ads: [adsRow()] });
      const sheet = res.sheets['Ads Cost'];
      expect(sheet).toMatchObject({ status: 'ok', headerRow: 2, dataRows: 1, periodStart: '2026-08-03', periodEnd: '2026-08-03' });
      expect(sheet.skipped.legend).toBe(1);
      expect(sheet.rows[0]).toMatchObject({
        deduction_duration_raw: '2026-08-03', duration_start: '2026-08-03', duration_end: '2026-08-03', deduction_date: '2026-08-03', campaign_id: '12345678',
        ad_cost: '100', credits_waivers_discounts: '0', ad_cost_incl_credits: '-100', gst: '-18', total_ads_cost: '-118', _row: 4,
      });
      expect(sheet.warnings).toEqual([]);
    });

    it('reads a duration range only when both ends are valid dates', () => {
      const dur = d => payment({ ads: [adsRow({ duration: d })] }).sheets['Ads Cost'].rows[0];
      expect(dur('2026-08-01 to 2026-08-07')).toMatchObject({ duration_start: '2026-08-01', duration_end: '2026-08-07', deduction_duration_raw: '2026-08-01 to 2026-08-07' });
      expect(dur('2026-08-01 - 2026-08-07')).toMatchObject({ duration_start: '2026-08-01', duration_end: '2026-08-07' });
      expect(dur('01-08-2026 to 07-08-2026')).toMatchObject({ duration_start: '2026-08-01', duration_end: '2026-08-07' });
      for (const bad of ['2026-08-07 to 2026-08-01', '2026-08-01 to soon', 'Aug 2026', '2026-08-01-2026-08-07']) {
        expect(dur(bad), bad).toMatchObject({ duration_start: null, duration_end: null, deduction_duration_raw: bad });
      }
    });

    it('treats H as the total and warns only when it differs from F + G', () => {
      const ok = payment({ ads: [adsRow({ incl: '-249273.17', gst: '-44869.24', total: '-294142.41' })] }).sheets['Ads Cost'];
      expect(ok.warnings).toEqual([]);
      const off = payment({ ads: [adsRow({ total: '-120.0' }), adsRow({ campaign: '999', total: '-118.01' })] }).sheets['Ads Cost'];
      expect(off.rows.map(r => r.total_ads_cost)).toEqual(['-120', '-118.01']); // kept as exported
      expect(warningOf(off, 'ads_total_mismatch')).toMatchObject({ count: 1, rows: [4] });
    });

    it('rejects rows without a key part or a total and classifies duplicates by key', () => {
      const sheet = payment({ ads: [adsRow({ campaign: '' }), adsRow({ date: '' }), adsRow({ duration: '' }), adsRow({ total: '' }), adsRow({ gst: 'x' }), adsRow(), adsRow()] }).sheets['Ads Cost'];
      expect(sheet.rejects.map(r => r.reason)).toEqual(['missing:campaign_id', 'missing:deduction_date', 'missing:deduction_duration', 'missing:total_ads_cost', 'invalid_money:gst']);
      expect(classifyInFile(sheet.rows, adsKey).duplicates).toHaveLength(1);
    });
  });

  describe('Referral Payments and Compensation and Recovery', () => {
    it('treats the "No data" sentinel as a valid empty sheet', () => {
      const res = payment();
      expect(res.sheets['Referral Payments']).toMatchObject({ status: 'empty', dataRows: 0, rows: [], rejects: [], headerRow: 2 });
      expect(res.sheets['Referral Payments'].skipped).toEqual({ blank: 1, legend: 0, sentinel: 1 });
      expect(res.blocking).toEqual([]);
    });

    it('parses referral rows when there are some', () => {
      const sheet = payment({ referral: [referralRow(), referralRow({ id: '', net: '1' }), referralRow({ id: 'RW2', net: '' })] }).sheets['Referral Payments'];
      expect(sheet.rows[0]).toMatchObject({ reward_id: 'RW1', payment_date: '2026-08-04', store_name: 'Store', reason: 'Referral', net_referral_amount: '50', taxes_gst_tds: '-5', _row: 4 });
      expect(sheet.rejects.map(r => r.reason)).toEqual(['missing:reward_id', 'missing:net_referral_amount']);
    });

    it('parses compensation rows with no legend row, a blank row 3, and trailing blanks', () => {
      const real = payment({ compensation: [compensationRow(), compensationRow({ date: '2026-08-06', amount: '-10.0' }), Array(6).fill(null), Array(6).fill(null)] }).sheets['Compensation and Recovery'];
      expect(real).toMatchObject({ status: 'ok', headerRow: 2, dataRows: 2 });
      expect(real.rows.map(r => r._row)).toEqual([4, 5]);
      expect(real.skipped).toEqual({ blank: 3, legend: 0, sentinel: 0 });

      const sheets = paymentSheets();
      sheets['Compensation and Recovery'] = [['Platform Recovery & Compensation'], ['Date', 'Program Name', 'Reason', 'Amount (inc GST) INR'], compensationRow().slice(0, 4), []];
      const direct = parsePaymentWorkbook(sheets).sheets['Compensation and Recovery'];
      expect(direct.rows.map(r => r._row)).toEqual([3]);
      expect(direct.skipped.legend).toBe(0);
    });

    it('hashes the normalized reason and keys on date, program and reason', () => {
      const sheet = payment({ compensation: [
        compensationRow({ reason: 'Recovery for sellers' }), compensationRow({ reason: '  recovery   FOR sellers ' }), compensationRow({ amount: '-3.0', reason: 'Other' }),
        compensationRow({ date: '' }), compensationRow({ program: '' }), compensationRow({ amount: '' }), compensationRow({ amount: 'x' }),
      ] }).sheets['Compensation and Recovery'];
      expect(sheet.rows[0].reason_hash).toBe(sha1('recovery for sellers'));
      expect(sheet.rows[1].reason_hash).toBe(sheet.rows[0].reason_hash);
      expect(sheet.rows[1].reason).toBe('recovery   FOR sellers');
      expect(sheet.rows[2].reason_hash).not.toBe(sheet.rows[0].reason_hash);
      expect(sheet.rejects.map(r => r.reason)).toEqual(['missing:entry_date', 'missing:program_name', 'missing:amount', 'invalid_money:amount']);
    });
  });

  describe('workbook level', () => {
    it('matches sheet names ignoring case and spacing, and warns about unknown sheets', () => {
      const sheets = paymentSheets();
      const loose = {
        ' ORDER payments ': sheets['Order Payments'], 'ads  cost': sheets['Ads Cost'], 'Referral_Payments': sheets['Referral Payments'],
        'Compensation & Recovery': sheets['Compensation and Recovery'], DISCLAIMER: sheets.Disclaimer, 'Notes to self': [['hello']],
      };
      const res = parsePaymentWorkbook(loose);
      expect(res.blocking).toEqual([]);
      expect(res.sheets['Order Payments']).toMatchObject({ status: 'ok', sourceName: ' ORDER payments ' });
      expect(res.sheets['Ads Cost'].dataRows).toBe(1);
      expect(res.sheets['Compensation and Recovery'].dataRows).toBe(1);
      expect(res.sheets['Notes to self']).toMatchObject({ status: 'unknown', rows: [] });
      expect(warningOf(res.sheets['Notes to self'], 'unknown_sheet').count).toBe(1);
      expect(res.meta.unknownSheets).toEqual(['Notes to self']);
      expect(res.meta.disclaimer).toContain('synthetic');
    });

    it('blocks when Order Payments is missing, but only warns when an optional sheet is', () => {
      const sheets = paymentSheets();
      const noOrders = { ...sheets };
      delete noOrders['Order Payments'];
      const blocked = parsePaymentWorkbook(noOrders);
      expect(blocked.sheets['Order Payments'].status).toBe('missing');
      expect(blocked.blocking).toHaveLength(1);
      expect(blocked.blocking[0]).toContain('"Order Payments" is missing');
      expect(blocked.blocking[0]).toContain('Ads Cost');

      const noAds = { ...sheets };
      delete noAds['Ads Cost'];
      const partial = parsePaymentWorkbook(noAds);
      expect(partial.blocking).toEqual([]);
      expect(partial.sheets['Ads Cost'].status).toBe('missing');
      expect(partial.sheets['Ads Cost'].warnings[0].code).toBe('missing_sheet');
      expect(parsePaymentWorkbook({}).blocking).toHaveLength(1);
      expect(parsePaymentWorkbook(undefined).blocking).toHaveLength(1);
    });

    it('blocks when a sheet that is present has the wrong headers', () => {
      const sheets = paymentSheets();
      sheets['Ads Cost'][1] = ['Duration', ...sheets['Ads Cost'][1].slice(1)];
      const res = parsePaymentWorkbook(sheets);
      expect(res.sheets['Ads Cost'].status).toBe('invalid');
      expect(res.blocking[0]).toContain('"Ads Cost"');
      expect(res.blocking[0]).toContain('column A should be "Deduction Duration" but is "Duration"');
    });

    it('reports the period across all four data sheets', () => {
      const res = payment({
        postings: [paymentRow({ payment_date: '2026-08-10' })], ads: [adsRow({ date: '2026-08-01', duration: '2026-08-01' })],
        referral: [referralRow({ date: '2026-09-02' })], compensation: [compensationRow({ date: '2026-07-15' })],
      });
      expect([res.periodStart, res.periodEnd]).toEqual(['2026-07-15', '2026-09-02']);
      expect(res.sheets['Order Payments']).toMatchObject({ periodStart: '2026-08-10', periodEnd: '2026-08-10' });
    });

    it('summarizes exact per-component totals', () => {
      const res = payment({
        postings: [
          paymentRow({ suborder_no: sub(1), transaction_id: 'T1', sale_amount: '0.1', commission_fee: '0', shipping_charge: '0' }),
          paymentRow({ suborder_no: sub(2), transaction_id: 'T1', sale_amount: '0.2', commission_fee: '0', shipping_charge: '0' }),
          paymentRow({ suborder_no: sub(2), transaction_id: 'T2', sale_amount: '0.3', commission_fee: '0', shipping_charge: '0', claims: '5.5', final_settlement_amount: '5.7' }),
        ],
        ads: [adsRow(), adsRow({ campaign: '2' })], compensation: [compensationRow({ amount: '-1.25' }), compensationRow({ date: '2026-08-06', amount: '-2.0' })],
      });
      const sum = summarizePayment(res);
      expect(sum.orderPayments).toMatchObject({ rows: 3, suborders: 2, transactions: 2, rowsOverTolerance: 1, residualTotal: '-0.1', maxAbsResidual: '0.1' });
      expect(sum.orderPayments.totals.sale_amount).toBe('0.6'); // 0.1 + 0.2 + 0.3, no float drift
      expect(sum.orderPayments.totals.claims).toBe('5.5');
      expect(sum.orderPayments.totals.final_settlement_amount).toBe('6');
      expect(sum.orderPayments.calculatedSettlement).toBe('6.1');
      expect(sum.ads).toMatchObject({ rows: 2, ad_cost: '200', gst: '-36', total_ads_cost: '-236' });
      expect(sum.referral).toEqual({ rows: 0, net_referral_amount: '0', taxes_gst_tds: '0' });
      expect(sum.compensation).toEqual({ rows: 2, amount: '-3.25' });
    });
  });
});

describe('real workbook through the importer options', () => {
  it('parses an in-memory xlsx with serial dates, numeric SKUs and text amounts', async () => {
    const buffer = workbookBuffer({
      Sheet1: orderRows(orderRow({ sku: 4321 }), orderRow({ suborder: sub(2), date: serial(2026, 9, 9), sku: 'T-2' })),
      ...paymentSheets({ postings: [paymentRow({ final_settlement_amount: '673.0', sale_amount: '703.0', commission_fee: '-20.0', shipping_charge: '-10.0' })] }),
    });
    const wb = await parseSpreadsheet(buffer, POSITIONAL_OPTIONS);
    expect(wb.Sheets.Sheet1[1][3]).toBe(serial(2026, 8, 5)); // a serial number, not a Date
    const parsed = parseOrderRows(wb.Sheets.Sheet1);
    expect(parsed.blocking).toEqual([]);
    expect(parsed.sheets.Sheet1.rows.map(r => [r.event_date, r.sku])).toEqual([['2026-08-05', '4321'], ['2026-09-09', 'T-2']]);
    const paymentOnly = { ...wb.Sheets };
    delete paymentOnly.Sheet1;
    const pay = parsePaymentWorkbook(paymentOnly);
    expect(pay.blocking).toEqual([]);
    expect(pay.sheets['Order Payments'].rows[0]).toMatchObject({ _row: 4, final_settlement_amount: '673', calculated_settlement: '673', residual_over_tolerance: false });
    expect(pay.sheets['Referral Payments'].status).toBe('empty');
  });

  it('reads every order sheet, skips a summary sheet, and accepts header aliases', () => {
    const aliased = ORDER_HEADERS.map(h => (h === 'Quantity' ? 'Qty' : h === 'Sub Order No' ? 'Suborder Number' : h));
    const reordered = [...aliased].reverse();
    const row = orderRow();
    const res = parseOrderRows({
      Summary: [['Meesho orders'], ['Total', 2]],
      Sheet1: [reordered, [...row].reverse()],
      August: [ORDER_HEADERS, orderRow({ suborder: sub(2) })],
    });
    expect(res.blocking).toEqual([]);
    expect(res.meta.usedSheets).toEqual(['Sheet1', 'August']);
    expect(res.meta.skippedSheets).toContain('Summary');
    expect(res.sheets.Sheet1.rows).toHaveLength(1);
    expect(res.sheets.August.rows[0].suborder_no).toBe(sub(2));
    expect(detectMeeshoKind({ Summary: [['x']], Sheet1: orderRows(orderRow()) })).toBe('orders');
    expect(detectMeeshoKind({ Sheet1: returnRows(returnRow()) })).toBe('returns');
    expect(detectMeeshoKind(paymentSheets())).toBe('payment');
  });

  it('blocks a workbook whose sheets lack the required columns', () => {
    const res = parseReturnRows({ Sheet1: [['not', 'the', 'right', 'headers']] });
    expect(res.blocking[0]).toMatch(/not the expected export/);
    expect(res.blocking[0]).toContain('Sheet1');
  });

  it('parses 30,000 payment rows of 43 columns in a few seconds', () => {
    const rows = [];
    for (let i = 1; i <= 30000; i++) rows.push(paymentRow({ suborder_no: sub(i), transaction_id: `T${i % 61}`, sale_amount: `${100 + (i % 50)}.5` }));
    const started = performance.now();
    const res = postings({ postings: rows });
    const elapsed = performance.now() - started;
    expect(res.rows).toHaveLength(30000);
    expect(res.rejects).toEqual([]);
    expect(elapsed).toBeLessThan(10000); // ~1.5 s here; the bound only catches an accidental quadratic step
  }, 15000);
});
