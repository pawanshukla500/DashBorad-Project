import { forEachDbBatch } from '../../utils/dbBatch.js';

/**
 * GET_AMAZON_FULFILLED_SHIPMENTS_DATA_GENERAL carries the fulfilment centre (QWHF, BLR8, ...) the Orders report lacks.
 * It also holds buyer name, e-mail, phone and address: those columns are never read, only order, SKU and centre.
 */
export function parseShipmentCentres(text) {
  const [headerLine, ...lines] = text.split(/\r?\n/).filter(l => l.trim());
  if (!headerLine) return [];
  const h = headerLine.split('\t').map(c => c.trim().toLowerCase());
  const at = n => h.indexOf(n);
  const [iOrder, iSku, iFc] = [at('amazon-order-id'), at('sku'), at('fulfillment-center-id')];
  if (iOrder < 0 || iSku < 0 || iFc < 0) throw new Error('Shipments report is missing amazon-order-id, sku or fulfillment-center-id');
  const rows = new Map();
  for (const line of lines) {
    const c = line.split('\t');
    const [order_id, sku, fc] = [(c[iOrder] ?? '').trim(), (c[iSku] ?? '').trim(), (c[iFc] ?? '').trim().toUpperCase()];
    if (order_id && sku && fc) rows.set(`${order_id}\u0001${sku}`, { order_id, sku, fc }); // last shipment of a line wins
  }
  return [...rows.values()];
}

/**
 * Sets warehouse_id, fulfilment_type and shipping_zone on the matching Amazon order lines, the same way the Sale Orders
 * upload does (zone from amazon_fc_master and the delivery place). Lines not stored yet are skipped; the stream is
 * capped at the orders cursor so that cannot lose a line.
 */
export async function applyShipmentCentres(pool, rows, { calculateZone }) {
  if (!rows.length) return { updated: 0, unknownCentres: [] };
  const { rows: fcRows } = await pool.query('SELECT fc_code, city, state, fc_type FROM amazon_fc_master');
  const fcMap = new Map(fcRows.map(r => [String(r.fc_code).toUpperCase(), r]));
  const unknown = new Set(); let updated = 0;
  await forEachDbBatch(rows, 3, async batch => {
    const { rows: places } = await pool.query(
      `SELECT order_id, sku, delivery_city, delivery_state FROM orders WHERE marketplace = 'amazon'
         AND (order_id, sku) IN (SELECT order_id, sku FROM jsonb_to_recordset($1::jsonb) AS x(order_id text, sku text))`,
      [JSON.stringify(batch)]);
    const place = new Map(places.map(p => [`${p.order_id}\u0001${p.sku}`, p]));
    const payload = [];
    for (const r of batch) {
      const p = place.get(`${r.order_id}\u0001${r.sku}`);
      if (!p) continue;
      const info = fcMap.get(r.fc);
      if (!info) unknown.add(r.fc);
      payload.push({ order_id: r.order_id, sku: r.sku, fc: r.fc, fc_type: info?.fc_type || null, zone: info ? calculateZone(info.city, info.state, p.delivery_city, p.delivery_state) : null });
    }
    if (!payload.length) return;
    const res = await pool.query(
      `UPDATE orders o SET warehouse_id = x.fc, fulfilment_type = COALESCE(x.fc_type, o.fulfilment_type), shipping_zone = COALESCE(x.zone, o.shipping_zone)
         FROM jsonb_to_recordset($1::jsonb) AS x(order_id text, sku text, fc text, fc_type text, zone text)
        WHERE o.marketplace = 'amazon' AND o.order_id = x.order_id AND o.sku = x.sku`,
      [JSON.stringify(payload)]);
    updated += res.rowCount;
  });
  return { updated, unknownCentres: [...unknown] };
}
