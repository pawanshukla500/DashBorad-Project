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
  const [iOrder, iSku, iFc, iItem] = [at('amazon-order-id'), at('sku'), at('fulfillment-center-id'), at('amazon-order-item-id')];
  if (iOrder < 0 || iSku < 0 || iFc < 0) throw new Error('Shipments report is missing amazon-order-id, sku or fulfillment-center-id');
  const rows = new Map();
  for (const line of lines) {
    const c = line.split('\t');
    const order_id = (c[iOrder] ?? '').trim();
    const sku = (c[iSku] ?? '').trim();
    const fc = (c[iFc] ?? '').trim().toUpperCase();
    const order_item_id = iItem >= 0 ? (c[iItem] ?? '').trim() : '';
    // Keep every fulfilment centre. A later shipment must not erase an earlier warehouse.
    if (order_id && sku && fc) rows.set(`${order_id}\u0001${order_item_id || sku}\u0001${fc}`, { order_id, sku, fc, order_item_id: order_item_id || null });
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
  // Decide split centres on the whole report, so a second centre in a later batch cannot be missed.
  const centresByLine = new Map();
  const itemsBySku = new Map();
  for (const row of rows) {
    const key = row.order_item_id || `${row.order_id}\u0001${row.sku}`;
    if (!centresByLine.has(key)) centresByLine.set(key, new Set());
    centresByLine.get(key).add(row.fc);
    const skuKey = `${row.order_id}\u0001${row.sku}`;
    if (!itemsBySku.has(skuKey)) itemsBySku.set(skuKey, new Set());
    if (row.order_item_id) itemsBySku.get(skuKey).add(row.order_item_id);
  }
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
      payload.push({ order_id: r.order_id, sku: r.sku, fc: r.fc, fc_type: info?.fc_type || null, zone: info ? calculateZone(info.city, info.state, p.delivery_city, p.delivery_state) : null, order_item_id: r.order_item_id || null });
    }
    if (!payload.length) return;
    const centres = payload.filter(row => row.order_item_id).map(row => ({
      order_item_id: row.order_item_id, warehouse_id: row.fc, order_id: row.order_id, sku: row.sku,
    }));
    if (centres.length) {
      await pool.query(
        `INSERT INTO amazon_order_item_warehouses (order_item_id, warehouse_id, order_id, sku)
         SELECT order_item_id, warehouse_id, order_id, sku
           FROM jsonb_to_recordset($1::jsonb) AS x(order_item_id text, warehouse_id text, order_id text, sku text)
         ON CONFLICT DO NOTHING`,
        [JSON.stringify(centres)],
      );
    }
    // Place a centre only when that line has one centre. A SKU-only shipment
    // updates a stored row only when that order and SKU have exactly one row.
    const byLine = new Map();
    for (const row of payload) {
      const key = row.order_item_id || `${row.order_id}\u0001${row.sku}`;
      const seen = byLine.get(key);
      if (!seen) byLine.set(key, { ...row, centres: new Set([row.fc]) });
      else seen.centres.add(row.fc);
    }
    const placeable = [...byLine.values()]
      .filter(row => (centresByLine.get(row.order_item_id || `${row.order_id}\u0001${row.sku}`)?.size || 0) === 1)
      .map(({ centres, ...row }) => ({ ...row, item_count: itemsBySku.get(`${row.order_id}\u0001${row.sku}`)?.size || 0 }));
    if (!placeable.length) return;
    const res = await pool.query(
      `UPDATE orders o SET
          fulfilment_type = CASE WHEN o.warehouse_id IS NULL THEN COALESCE(x.fc_type, o.fulfilment_type) ELSE o.fulfilment_type END,
          shipping_zone = CASE WHEN o.warehouse_id IS NULL THEN COALESCE(x.zone, o.shipping_zone) ELSE o.shipping_zone END,
          warehouse_id = COALESCE(o.warehouse_id, x.fc)
         FROM jsonb_to_recordset($1::jsonb) AS x(order_id text, sku text, fc text, fc_type text, zone text, order_item_id text, item_count int)
        WHERE o.marketplace = 'amazon' AND o.order_id = x.order_id
          AND (
            (x.order_item_id IS NOT NULL AND o.order_item_id = x.order_item_id)
            OR (
              o.sku = x.sku
              AND (x.order_item_id IS NULL OR o.order_item_id IS NULL OR o.order_item_id LIKE 'AMZ:%')
              AND x.item_count <= 1
              AND (SELECT count(*) FROM orders y WHERE y.marketplace = 'amazon' AND y.order_id = o.order_id AND y.sku = o.sku) = 1
            )
          )`,
      [JSON.stringify(placeable)]);
    updated += res.rowCount;
  });
  return { updated, unknownCentres: [...unknown] };
}
