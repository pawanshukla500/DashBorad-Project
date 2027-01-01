// Excel files of a full history. SheetJS keeps every cell of a sheet in memory: the file of all returns (more than
// 300,000 rows) ran the server out of memory. Here the rows are read and compressed batch by batch.
import { createRequire } from 'node:module';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';

const XLSX = createRequire(import.meta.url)('xlsx');
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const RELATIONS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006';
const SHEET_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };

const xmlText = value => String(value)
  // eslint-disable-next-line no-control-regex -- characters XML does not allow; Excel refuses the whole file over one
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
  .replace(/[&<>"]/g, char => ESCAPES[char]);

async function* sheetXml({ headers, batches, widths }) {
  const columns = headers.map((_, index) => XLSX.utils.encode_col(index));
  let number = 0;
  const row = cells => {
    number += 1;
    const xml = cells.map((value, index) => {
      if (value === '' || value === null || value === undefined) return '';
      const at = `${columns[index]}${number}`;
      return Number.isFinite(value)
        ? `<c r="${at}"><v>${value}</v></c>`
        : `<c r="${at}" t="str"><v xml:space="preserve">${xmlText(value)}</v></c>`;
    });
    return `<row r="${number}">${xml.join('')}</row>`;
  };
  const cols = widths.map((width, index) => `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`);
  yield `${XML}<worksheet xmlns="${MAIN}"><cols>${cols.join('')}</cols><sheetData>${row(headers)}`;
  for await (const rows of batches) yield rows.map(row).join('');
  yield '</sheetData></worksheet>';
}

async function compress(name, texts) {
  const parts = [];
  let crc = 0;
  let size = 0;
  await pipeline(async function* () {
    for await (const text of texts) {
      const bytes = Buffer.from(text);
      crc = zlib.crc32(bytes, crc);
      size += bytes.length;
      yield bytes;
    }
  }, zlib.createDeflateRaw(), async source => { for await (const part of source) parts.push(part); });
  return { name: Buffer.from(name), crc, size, data: Buffer.concat(parts) };
}

/** The fields a ZIP file repeats in front of each part and in its directory: version, flags, method, date, sizes. */
function zipFields({ name, crc, size, data }) {
  const fields = Buffer.alloc(26);
  fields.writeUInt16LE(20, 0);
  fields.writeUInt16LE(8, 4);
  fields.writeUInt16LE(0x21, 8);
  fields.writeUInt32LE(crc, 10);
  fields.writeUInt32LE(data.length, 14);
  fields.writeUInt32LE(size, 18);
  fields.writeUInt16LE(name.length, 22);
  return fields;
}

function zip(entries) {
  const files = [];
  const directory = [];
  let offset = 0;
  for (const entry of entries) {
    const fields = zipFields(entry);
    const place = Buffer.alloc(14);
    place.writeUInt32LE(offset, 10);
    directory.push(Buffer.from('PK\x01\x02\x14\x00', 'latin1'), fields, place, entry.name);
    const file = [Buffer.from('PK\x03\x04', 'latin1'), fields, entry.name, entry.data];
    files.push(...file);
    offset += file.reduce((sum, part) => sum + part.length, 0);
  }
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.reduce((sum, part) => sum + part.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, ...directory, end]);
}

/**
 * An .xlsx file as a Buffer. `sheets` are `{ name, headers, widths, batches }`; `batches` yields arrays of rows, a row
 * is an array of cells in header order, and a cell is text, a finite number or blank.
 * shortcut: one sheet holds 1,048,576 rows in Excel, start another sheet when a file gets near it.
 */
export async function largeXlsx(sheets) {
  const each = render => sheets.map((sheet, index) => render(index + 1, sheet)).join('');
  const entries = [
    await compress('[Content_Types].xml', [`${XML}<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="${SHEET_TYPE}.sheet.main+xml"/>${
      each(id => `<Override PartName="/xl/worksheets/sheet${id}.xml" ContentType="${SHEET_TYPE}.worksheet+xml"/>`)}</Types>`]),
    await compress('_rels/.rels', [`${XML}<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${RELATIONS}/officeDocument" Target="xl/workbook.xml"/></Relationships>`]),
    await compress('xl/workbook.xml', [`${XML}<workbook xmlns="${MAIN}" xmlns:r="${RELATIONS}"><sheets>${
      each((id, { name }) => `<sheet name="${xmlText(name)}" sheetId="${id}" r:id="rId${id}"/>`)}</sheets></workbook>`]),
    await compress('xl/_rels/workbook.xml.rels', [`${XML}<Relationships xmlns="${PACKAGE}/relationships">${
      each(id => `<Relationship Id="rId${id}" Type="${RELATIONS}/worksheet" Target="worksheets/sheet${id}.xml"/>`)}</Relationships>`]),
  ];
  for (const [index, sheet] of sheets.entries()) entries.push(await compress(`xl/worksheets/sheet${index + 1}.xml`, sheetXml(sheet)));
  return zip(entries);
}
