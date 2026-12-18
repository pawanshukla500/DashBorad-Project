// Myntra Logistics & Other Charges capture from the signed-in partner portal.
// Sequence proven against the live portal (2026-12-18): boot asserts the
// seller, the rate-card doc list is filtered per account store, and each PDF
// downloads through the portal's own getDownloadUrl endpoint. Fail closed on
// every mismatch: a wrong-account session, a missing store, a non-PDF body or
// a missing doc throws instead of staging partial evidence.
import { createHash } from 'node:crypto';

export const MYNTRA_PORTAL_API = 'https://partnersapi.myntrainfo.com';

// Seller IDs mirror backend MYNTRA_SELLER_IDS; a backend drift test
// (myntraLogisticsCaptureDrift.test.js) fails if the two copies diverge.
export const MYNTRA_LOGISTICS_ACCOUNTS = {
  myntra_vb: { sellerId: '10708' },
  myntra_ej: { sellerId: '45833' },
};

export function selectLogisticsDocs(docs) {
  return (Array.isArray(docs) ? docs : [])
    .filter(doc => doc?.enabled && /logistics & other charges/i.test(doc.name || ''))
    .sort((a, b) => (b.createdOn || 0) - (a.createdOn || 0))
    .slice(0, 2);
}

export function verifyBootSeller(boot, expectedSellerId) {
  const sellerId = String(boot?.session?.sellerId || '');
  if (sellerId !== String(expectedSellerId)) {
    throw new Error(`wrong_account: expected seller ${expectedSellerId}, portal session is ${sellerId || 'none'}. Sign in the ${expectedSellerId} account first.`);
  }
  const storeId = boot.session?.storeList?.[0]?.newId;
  if (!storeId) throw new Error('Portal boot session carries no store id; refusing to guess the store.');
  return { sellerId, storeId };
}

export function isPdfBytes(bytes) {
  return Boolean(bytes?.length > 5) && Buffer.from(bytes.subarray(0, 5)).toString('latin1') === '%PDF-';
}

export const sha256Hex = bytes => createHash('sha256').update(bytes).digest('hex');

async function fetchJson(fetchFn, url, headers, stage) {
  const res = await fetchFn(url, { headers });
  if (!res?.ok) throw new Error(`${stage} failed (HTTP ${res?.status || 'none'}).`);
  return res.json();
}

export async function captureMyntraLogistics({ fetchFn = fetch, headers = {}, account } = {}) {
  const expected = MYNTRA_LOGISTICS_ACCOUNTS[account];
  if (!expected) throw new Error(`Unknown Myntra logistics account "${account}".`);
  const boot = await fetchJson(fetchFn, `${MYNTRA_PORTAL_API}/api/boot/partners`, headers, 'boot');
  const { sellerId, storeId } = verifyBootSeller(boot, expected.sellerId);
  const docsBody = await fetchJson(fetchFn, `${MYNTRA_PORTAL_API}/api/partners/rate-cards/ratecard/user?storeId=${storeId}`, headers, 'rate-card docs');
  const selected = selectLogisticsDocs(docsBody?.data);
  if (selected.length < 2) throw new Error(`Expected the two latest enabled Logistics & Other Charges docs; found ${selected.length}. Refusing a partial capture.`);
  const captures = [];
  for (const doc of selected) {
    const url = `${MYNTRA_PORTAL_API}/api/file-manager/getDownloadUrl?url=${encodeURIComponent(doc.documentURL)}`;
    const res = await fetchFn(url, { headers, redirect: 'follow' });
    if (!res?.ok) throw new Error(`Logistics PDF download failed for doc ${doc.id} (HTTP ${res?.status || 'none'}).`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (!isPdfBytes(bytes)) throw new Error(`Logistics download for doc ${doc.id} is not a PDF; refusing to stage it.`);
    captures.push({
      id: doc.id, name: doc.name, description: doc.description, createdOn: doc.createdOn,
      checksum: sha256Hex(bytes), size: bytes.length, bytes,
    });
  }
  return { account, sellerId, storeId, captures };
}

// Daily data verification: classify each captured doc against the previous
// staged report by sha256. Unchanged means no re-seed is needed; changed/new
// means the card was republished and must be parsed and reviewed.
export function compareCaptures(current, previous) {
  const prev = new Map((Array.isArray(previous) ? previous : []).map(c => [String(c.id), c.checksum]));
  return (Array.isArray(current) ? current : []).map(c => ({
    id: c.id,
    checksum: c.checksum,
    status: !prev.has(String(c.id)) ? 'new' : (prev.get(String(c.id)) === c.checksum ? 'unchanged' : 'changed'),
  }));
}
