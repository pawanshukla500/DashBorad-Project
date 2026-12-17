/**
 * Everything the app knows about one Amazon order, keyed by the Amazon order id: its lines (one per SKU), the returns
 * (FBA from the API sync, Flex from the manual RMA upload), the reimbursements, the settlement money, and the COD /
 * prepaid and warehouse facts, with a dated timeline and the links that are missing. Read-only: it joins the tables
 * the importers already write (orders, returns, amazon_settlement_lines, amazon_reimbursements) on (order_id, sku).
 */
export const AMAZON_ORDER_ID = /^\d{3}-\d{7}-\d{7}$/;

const SETTLEMENT_GRACE_DAYS = 21; // a shipped line is not "missing" from settlements until Amazon has had time to settle it
const TRAIL_STREAMS = ['orders', 'shipments', 'returns_fba', 'reimbursements', 'settlements', 'payments'];

const num = v => (v === null || v === undefined || v === '' ? 0 : Number(v));
const money = v => Math.round(num(v) * 100) / 100;
const dayOf = v => (v ? new Date(v).toISOString().slice(0, 10) : null);

export async function buildOrderTrail(pool, orderId, { now = new Date() } = {}) {
  const [lines, returns, reimbursements, settlementRows, cursors] = await Promise.all([
    pool.query(
      `SELECT order_item_id, sku, fnsku, product_name, qty, order_date, purchase_date_time, last_updated_date, order_status, item_status,
              orders_status, return_type, fulfilment_type, warehouse_id, shipping_zone, payment_method, final_invoice_amount, shipping_fee,
              delivery_city, delivery_state, delivery_pincode, selling_channel, ship_service_level, is_replacement_order, original_order_id,
              vb_export_sku, uploaded_at
         FROM orders WHERE marketplace = 'amazon' AND order_id = $1 ORDER BY sku`, [orderId]),
    pool.query(
      `SELECT order_item_id, return_id, license_plate_number, sku, quantity, warehouse_id, disposition, return_reason, return_type,
              fulfilment_type, return_status, return_result, return_date, return_date_time, return_requested_date, return_approval_date, is_received, received_date
         FROM returns WHERE marketplace = 'amazon' AND order_id = $1
        ORDER BY COALESCE(return_date_time, return_date::timestamptz, return_requested_date::timestamptz, return_approval_date::timestamptz), order_item_id`, [orderId]),
    pool.query(
      `SELECT reimbursement_id, sku, reason, condition, amount_per_unit, amount_total, quantity_total, original_reimbursement_id, approval_date
         FROM amazon_reimbursements WHERE amazon_order_id = $1 ORDER BY approval_date, reimbursement_id`, [orderId]),
    pool.query(
      `SELECT l.settlement_id, s.deposit_date, s.settlement_start_date, s.settlement_end_date, l.sku, l.transaction_type, l.amount_type,
              l.amount_description, SUM(l.amount) AS amount, COUNT(*)::int AS lines, MIN(l.posted_date) AS first_posted, MAX(l.posted_date) AS last_posted
         FROM amazon_settlement_lines l LEFT JOIN amazon_settlements s ON s.settlement_id = l.settlement_id
        WHERE l.order_id = $1
        GROUP BY l.settlement_id, s.deposit_date, s.settlement_start_date, s.settlement_end_date, l.sku, l.transaction_type, l.amount_type, l.amount_description
        ORDER BY MIN(l.posted_date), l.settlement_id, l.sku, l.transaction_type, l.amount_type, l.amount_description`, [orderId]),
    pool.query('SELECT stream, synced_through FROM amazon_sync_cursors WHERE stream = ANY($1::text[])', [TRAIL_STREAMS]),
  ]);

  const skus = new Set(lines.rows.map(r => r.sku));
  const settlementTotals = { sale: 0, refunds: 0, fees: 0, other: 0, net: 0 };
  const bySettlement = new Map();
  for (const r of settlementRows.rows) {
    const amount = money(r.amount);
    const group = bySettlement.get(r.settlement_id) || { settlementId: r.settlement_id, depositDate: dayOf(r.deposit_date), periodStart: dayOf(r.settlement_start_date), periodEnd: dayOf(r.settlement_end_date), net: 0, lines: [] };
    group.net = money(group.net + amount);
    group.lines.push({ sku: r.sku || null, transactionType: r.transaction_type, amountType: r.amount_type, amountDescription: r.amount_description, amount, count: r.lines, postedDate: dayOf(r.first_posted) });
    bySettlement.set(r.settlement_id, group);
    settlementTotals.net += amount;
    // Fees first: a refund's commission (RefundCommission) is a fee, not refunded money.
    if (r.amount_type === 'ItemFees') settlementTotals.fees += amount;
    else if (r.transaction_type === 'Refund') settlementTotals.refunds += amount;
    else if (r.transaction_type === 'Order' && r.amount_type === 'ItemPrice') settlementTotals.sale += amount;
    else settlementTotals.other += amount;
  }
  for (const k of Object.keys(settlementTotals)) settlementTotals[k] = money(settlementTotals[k]);

  const timeline = [];
  const add = (at, type, label, extra = {}) => { if (at) timeline.push({ at: new Date(at).toISOString(), type, label, ...extra }); };
  const first = lines.rows[0];
  if (first) add(first.purchase_date_time || first.order_date, 'ordered', `Order placed (${lines.rows.length} line${lines.rows.length === 1 ? '' : 's'})`);
  // The FBA report dates a return by return-date; the Flex RMA file has only a pick-up (requested) and an approval date.
  for (const r of returns.rows) {
    add(r.return_date_time || r.return_date || r.return_requested_date || r.return_approval_date, 'returned', `${r.fulfilment_type || 'Amazon'} return, ${r.return_type || 'return'}: ${r.quantity || 1} x ${r.sku}`, { sku: r.sku, ref: r.return_id || r.order_item_id });
  }
  for (const g of bySettlement.values()) {
    const rows = g.lines;
    const saleAt = rows.filter(x => x.transactionType === 'Order').map(x => x.postedDate).filter(Boolean).sort()[0];
    const refundAt = rows.filter(x => x.transactionType === 'Refund').map(x => x.postedDate).filter(Boolean).sort()[0];
    if (saleAt) add(saleAt, 'sale', 'Sale posted in settlement', { ref: g.settlementId });
    if (refundAt) add(refundAt, 'refund', 'Refund posted in settlement', { ref: g.settlementId });
    if (g.depositDate) add(g.depositDate, 'deposit', `Settlement deposited (net ${g.net})`, { ref: g.settlementId });
  }
  for (const r of reimbursements.rows) add(r.approval_date, 'reimbursed', `Reimbursed ${money(r.amount_total)} (${r.reason || 'reason not given'})`, { sku: r.sku, ref: r.reimbursement_id });
  timeline.sort((a, b) => a.at.localeCompare(b.at));

  // Links that are missing or that cannot be verified yet. Informational: nothing here blocks a page.
  const flags = [];
  const flag = (code, message) => flags.push({ code, message });
  const orphan = rows => [...new Set(rows.map(r => r.sku).filter(s => s && !skus.has(s)))];
  if (lines.rows.length) {
    const noPay = lines.rows.filter(r => !r.payment_method).length;
    if (noPay) flag('payment_method_missing', `${noPay} line(s) have no COD / prepaid value yet (the payments stream fills it).`);
    const noWh = lines.rows.filter(r => !r.warehouse_id).length;
    if (noWh) flag('warehouse_missing', `${noWh} line(s) have no warehouse yet (the shipments stream fills it).`);
    const placedOf = r => r.purchase_date_time || r.order_date;
    // Word match: "Unshipped" and "PartiallyShipped" are not shipped yet, so they are not waiting for a settlement.
    const old = lines.rows.some(r => placedOf(r) && +now - +new Date(placedOf(r)) > SETTLEMENT_GRACE_DAYS * 86_400_000 && /\b(shipped|delivered)\b/i.test(`${r.item_status} ${r.order_status}`));
    if (old && !settlementRows.rows.length) flag('settlement_pending', `Placed more than ${SETTLEMENT_GRACE_DAYS} days ago and shipped, but no settlement line carries this order id yet.`);
  } else {
    flag('order_missing', 'No order line is stored for this order id; the data below is not linked to an order.');
  }
  if (lines.rows.length) {
    const r = orphan(returns.rows); if (r.length) flag('return_sku_not_in_order', `Returned SKU not on this order: ${r.join(', ')}`);
    const m = orphan(reimbursements.rows); if (m.length) flag('reimbursement_sku_not_in_order', `Reimbursed SKU not on this order: ${m.join(', ')}`);
    const s = orphan(settlementRows.rows); if (s.length) flag('settlement_sku_not_in_order', `Settled SKU not on this order: ${s.join(', ')}`);
  }

  const found = lines.rows.length + returns.rows.length + reimbursements.rows.length + settlementRows.rows.length > 0;
  return {
    found, orderId,
    lines: lines.rows.map(r => ({ ...r, final_invoice_amount: r.final_invoice_amount === null ? null : money(r.final_invoice_amount), shipping_fee: r.shipping_fee === null ? null : money(r.shipping_fee) })),
    returns: returns.rows,
    reimbursements: reimbursements.rows.map(r => ({ ...r, amount_per_unit: money(r.amount_per_unit), amount_total: money(r.amount_total) })),
    settlements: [...bySettlement.values()],
    settlementTotals,
    reimbursementTotal: money(reimbursements.rows.reduce((n, r) => n + num(r.amount_total), 0)),
    timeline,
    flags,
    syncedThrough: Object.fromEntries(cursors.rows.map(r => [r.stream, new Date(r.synced_through).toISOString()])),
  };
}
