// Status vocabularies of the three exports. Raw values are always kept next to the normalized code.

const key = raw => String(raw ?? '').trim().toUpperCase().replace(/[\s-]+/g, '_');

/** Order file "Reason for Credit Entry". */
export const ORDER_STATUS = {
  DELIVERED: { code: 'DELIVERED', label: 'Delivered' },
  CANCELLED: { code: 'CANCELLED', label: 'Cancelled' },
  RTO_COMPLETE: { code: 'RTO_COMPLETE', label: 'RTO complete' },
  DOOR_STEP_EXCHANGED: { code: 'EXCHANGE', label: 'Exchange' },
  LOST: { code: 'LOST', label: 'Lost' },
  DISPOSED: { code: 'DISPOSED', label: 'Disposed' },
};

/**
 * @returns {{ code: string, known: boolean, key: string }} unknown or blank -> code 'UNKNOWN';
 *   `key` is the normalized raw text, so two different unknown statuses still make two different events.
 */
export function normalizeOrderStatus(raw) {
  const k = key(raw);
  const hit = ORDER_STATUS[k];
  return hit ? { code: hit.code, known: true, key: hit.code } : { code: 'UNKNOWN', known: false, key: k };
}

const LIVE_STATUS = { DELIVERED: 'DELIVERED', RETURN: 'RETURN', RTO: 'RTO', SHIPPED: 'SHIPPED', EXCHANGE: 'EXCHANGE', CANCELLED: 'CANCELLED' };

/** Order Payments "Live Order Status": blank -> { code: null }, unlisted -> 'UNKNOWN'. */
export function normalizeLiveStatus(raw) {
  const k = key(raw);
  if (k === '') return { code: null, known: true };
  const code = LIVE_STATUS[k];
  return code ? { code, known: true } : { code: 'UNKNOWN', known: false };
}

const RETURN_TYPE = { CUSTOMER_RETURN: 'customer_return', 'COURIER_RETURN_(RTO)': 'courier_return' };

/** 'Customer Return' -> 'customer_return', 'Courier Return (RTO)' -> 'courier_return', anything else null (reject). */
export const normalizeReturnType = raw => RETURN_TYPE[key(raw)] ?? null;

export const KNOWN_SUBTYPES = new Set(['FIRST_RET', 'SECOND_RET', 'FORWARD_RTO', 'EXCHANGE_RTO']);

/** Upper-case with spaces/hyphens as underscores ('forward_RTO' -> 'FORWARD_RTO'); blank -> null. */
export const normalizeSubtype = raw => key(raw) || null;

/** Return file "Status": 'Delivered' is the portal's own delivered state. */
export function normalizeReturnStatus(raw) {
  const k = key(raw);
  if (k === '') return { code: null, known: true };
  return k === 'DELIVERED' ? { code: 'delivered_portal', known: true } : { code: k.toLowerCase(), known: false };
}
