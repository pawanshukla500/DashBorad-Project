import { cardKey, expectedFeesForOrder, loadRateCards, toAuditOrder } from './feeAudit.js';

/**
 * Computes fees for a batch of order rows based on rate cards.
 * @param {Array} orders - Array of order objects.
 * @returns {Promise<Array>} - Array of orders with attached fee properties.
 */
export async function attachRcFees(orders) {
  if (!orders || orders.length === 0) return orders;

  // Same DB-only cards as Payment Check (feeAudit.loadRateCards): the Sales
  // estimate must never price from the Excel workbook behind getRateCard,
  // and toAuditOrder resolves the Shopsy channel card for legacy orders.
  const pairs = new Map();
  for (const o of orders) {
    const a = toAuditOrder(o);
    pairs.set(cardKey(a.marketplace, a.sellerAccount), [a.marketplace, a.sellerAccount]);
  }
  const rcMap = {};
  await Promise.all([...pairs.values()].map(async ([mp, acct]) => {
    try {
      const cards = await loadRateCards([[mp, acct]]);
      rcMap[cardKey(mp, acct)] = cards.get(cardKey(mp, acct)) || null;
    } catch {
      // One unreadable card leaves its orders unestimated, not the page unserved.
      rcMap[cardKey(mp, acct)] = null;
    }
  }));

  return orders.map(o => {
    const a = toAuditOrder(o);
    const rc = rcMap[cardKey(a.marketplace, a.sellerAccount)];
    if (!rc) return { ...o, rcFees: null };

    // Same engine, price base and quantity as Payment Check (services/feeAudit.js).
    const fees = expectedFeesForOrder(rc, o);

    const cogs         = parseFloat(o.cogs) || 0;
    const rcTotalFees  = fees.totalFees || 0;
    const price        = fees.price || 0;
    const rcProfit     = +(price - rcTotalFees - cogs).toFixed(2);
    const rcMarginPct  = price > 0 ? +((rcProfit / price) * 100).toFixed(2) : 0;

    return {
      ...o,
      rcCommission:    fees.commission,
      rcFixedFee:      fees.fixedFee,
      rcCollectionFee: fees.collectionFee,
      rcPickPack:      fees.pickPack,
      rcGstOnFees:     fees.gstOnFees,
      rcTotalFees:     +rcTotalFees.toFixed(2),
      rcNetToSeller:   fees.netToSeller,
      rcProfit,
      rcMarginPct,
      rcCommissionRate: fees.commissionRate,
    };
  });
}
