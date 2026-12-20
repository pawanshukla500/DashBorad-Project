// Meesho "Order" export (Sheet1, headers on row 1) -> canonical order-event rows. One input row is one order
// EVENT (suborder x credit status x order date x packet): a suborder legitimately appears several times
// (delivered, then exchanged, then returned), so rows are never collapsed per suborder here.
import { sha1, moneyCell, wholeNumber } from './common.js';
import { parseNamedWorkbook } from './workbook.js';
import { normalizeId, normalizeSuborder, parentOrderId, textOf, isBlank } from './ids.js';
import { parseSourceDate } from './dates.js';
import { normalizeOrderStatus } from './status.js';

export const ORDER_SHEET = 'Sheet1';

export const ORDER_HEADERS = [
  'Reason for Credit Entry', 'Sub Order No', 'Catalog ID', 'Order Date', 'Order source', 'Customer State', 'Product Name',
  'SKU', 'Size', 'Quantity', 'Supplier Listed Price (Incl. GST + Commission)', 'Supplier Discounted Price (Incl GST and Commision)',
  'Packet Id',
];

export const ORDER_HEADER_ALIASES = {
  'Reason for Credit Entry': ['Credit Status', 'Credit Entry', 'Order Status', 'Reason For Credit Entry'],
  'Sub Order No': ['Suborder Number', 'Sub Order Number', 'Suborder No', 'Suborder', 'Sub Order'],
  'Catalog ID': ['Catalog Id', 'Catalogue ID', 'Catalogue Id'],
  'Order Date': ['Ordered Date', 'Order date'],
  'Order source': ['Order Source'],
  'Customer State': ['State', 'Customer state'],
  'Product Name': ['Product name', 'Product'],
  SKU: ['Supplier SKU', 'Sku'],
  Quantity: ['Qty', 'QTY'],
  'Supplier Listed Price (Incl. GST + Commission)': [
    'Supplier Listed Price (Incl GST + Commission)', 'Supplier Listed Price', 'Listed Price',
  ],
  'Supplier Discounted Price (Incl GST and Commision)': [
    'Supplier Discounted Price (Incl. GST and Commission)', 'Supplier Discounted Price (Incl GST and Commission)',
    'Supplier Discounted Price', 'Discounted Price',
  ],
  'Packet Id': ['Packet ID', 'Packet Id'],
};

export const ORDER_REQUIRED_HEADERS = ['Reason for Credit Entry', 'Sub Order No', 'Order Date', 'Quantity'];

/** event_key = sha1(suborder|credit_status_norm|order_date|packet_id_or_empty); an unknown status hashes its own text. */
export const orderEventKey = (suborder, statusKey, eventDate, packetId) => sha1(`${suborder}|${statusKey}|${eventDate}|${packetId ?? ''}`);

function buildOrder(c, rowNo, warn) {
  const sub = normalizeSuborder(c[1]);
  if (!sub.ok) return { reject: sub.reason };
  const date = parseSourceDate(c[3]);
  if (!date) return { reject: isBlank(c[3]) ? 'missing:order_date' : 'invalid_date:order_date' };
  const quantity = wholeNumber(c[9]);
  if (quantity === null) return { reject: 'invalid_quantity' };

  const ids = {};
  for (const [field, cell] of [['catalog_id', c[2]], ['sku', c[7]], ['packet_id', c[12]]]) {
    const id = normalizeId(cell);
    if (!id.ok) return { reject: `${id.reason}:${field}` };
    ids[field] = id.value;
  }
  const listed = moneyCell(c[10], 'listed_price', warn, rowNo);
  if (listed.error) return { reject: listed.error };
  const discounted = moneyCell(c[11], 'discounted_price', warn, rowNo);
  if (discounted.error) return { reject: discounted.error };

  const status = normalizeOrderStatus(c[0]);
  if (!status.known) warn.add('unknown_order_status', 'A credit status outside the known list was kept as UNKNOWN.', rowNo, textOf(c[0]) ?? '');
  const orderSource = textOf(c[4]);
  const isAd = orderSource !== null && orderSource.toLowerCase() === 'ad order';
  if (orderSource !== null && !isAd) warn.add('unknown_order_source', 'An order source other than "Ad order" was kept as a non-ad order.', rowNo, orderSource);

  return {
    row: {
      suborder_no: sub.value,
      parent_order_id: parentOrderId(sub.value),
      credit_status_raw: textOf(c[0]),
      credit_status: status.code,
      catalog_id: ids.catalog_id,
      event_date: date.date,
      order_source_raw: orderSource,
      is_ad_order: isAd,
      state_raw: textOf(c[5]),
      product_name: textOf(c[6]),
      sku: ids.sku,
      size: textOf(c[8]),
      quantity,
      listed_price: listed.value,
      discounted_price: discounted.value,
      packet_id: ids.packet_id,
      event_key: orderEventKey(sub.value, status.key, date.date, ids.packet_id),
    },
  };
}

/**
 * @param {unknown[][]|Record<string, unknown[][]>} input rows of one sheet, or every sheet of a workbook
 * @param {{ firstRow?: number }} [opts]
 */
export function parseOrderRows(input, { firstRow = 1 } = {}) {
  return parseNamedWorkbook({
    dataset: 'orders', defaultSheet: ORDER_SHEET, label: 'Meesho Order file', headers: ORDER_HEADERS,
    aliases: ORDER_HEADER_ALIASES, required: ORDER_REQUIRED_HEADERS, periodField: 'event_date',
    build: buildOrder, input, firstRow,
  });
}

export const parseOrderWorkbook = parseOrderRows;
