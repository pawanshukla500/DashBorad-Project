import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  captureMyntraLogistics, compareCaptures, isPdfBytes, selectLogisticsDocs, verifyBootSeller,
} from '../myntraLogisticsCapture.js';

const PDF = Buffer.from('%PDF-1.7 fake card bytes');
const sha = buf => createHash('sha256').update(buf).digest('hex');

function fakeFetch({ sellerId = '10708', storeId = 2297, docs = [], pdfs = {} } = {}) {
  return async (url) => {
    const u = String(url);
    if (u.endsWith('/api/boot/partners')) {
      return { ok: true, status: 200, json: async () => ({ session: { sellerId, storeList: [{ newId: storeId }] } }) };
    }
    if (u.includes('/ratecard/user?storeId=')) {
      return { ok: true, status: 200, json: async () => ({ data: docs }) };
    }
    if (u.includes('/api/file-manager/getDownloadUrl?url=')) {
      const docUrl = decodeURIComponent(u.split('url=')[1]);
      const body = pdfs[docUrl];
      return {
        ok: body !== undefined, status: body !== undefined ? 200 : 404,
        arrayBuffer: async () => Buffer.from(body || Buffer.alloc(0)),
      };
    }
    throw new Error(`unexpected url ${u}`);
  };
}

const VB_DOCS = [
  { id: 1, name: 'Logistics & Other Charges Rate Card', description: 'old', enabled: true, createdOn: 100, documentURL: 'https://x/old.pdf' },
  { id: 2, name: 'Logistics & Other Charges Rate Card', description: 'nov', enabled: true, createdOn: 300, documentURL: 'https://x/nov.pdf' },
  { id: 3, name: 'Logistics & Other Charges Rate Card', description: 'apr', enabled: true, createdOn: 200, documentURL: 'https://x/apr.pdf' },
  { id: 4, name: 'Logistics & Other Charges Rate Card', description: 'disabled newest', enabled: false, createdOn: 999, documentURL: 'https://x/off.pdf' },
  { id: 5, name: 'Brand Commission', description: 'other', enabled: true, createdOn: 888, documentURL: 'https://x/comm.pdf' },
];

test('selectLogisticsDocs keeps the two newest enabled logistics docs', () => {
  assert.deepEqual(selectLogisticsDocs(VB_DOCS).map(d => d.id), [2, 3]);
  assert.deepEqual(selectLogisticsDocs(null), []);
});

test('verifyBootSeller returns seller+store and refuses a wrong-account session', () => {
  const boot = { session: { sellerId: 10708, storeList: [{ newId: 2297 }] } };
  assert.deepEqual(verifyBootSeller(boot, '10708'), { sellerId: '10708', storeId: 2297 });
  assert.throws(() => verifyBootSeller(boot, '45833'), /wrong_account: expected seller 45833, portal session is 10708/);
  assert.throws(() => verifyBootSeller({ session: { sellerId: 10708, storeList: [] } }, '10708'), /no store id/);
  assert.throws(() => verifyBootSeller({}, '10708'), /wrong_account/);
});

test('captureMyntraLogistics downloads, PDF-checks and checksums both cards', async () => {
  const fetchFn = fakeFetch({ docs: VB_DOCS, pdfs: { 'https://x/nov.pdf': PDF, 'https://x/apr.pdf': PDF } });
  const out = await captureMyntraLogistics({ fetchFn, headers: { Cookie: 'x=y' }, account: 'myntra_vb' });
  assert.equal(out.sellerId, '10708');
  assert.equal(out.storeId, 2297);
  assert.deepEqual(out.captures.map(c => c.id), [2, 3]);
  assert.equal(out.captures[0].checksum, sha(PDF));
  assert.equal(out.captures[0].size, PDF.length);
});

test('capture refuses the wrong account, unknown account and non-PDF bodies', async () => {
  const wrong = fakeFetch({ sellerId: '45833', docs: VB_DOCS, pdfs: {} });
  await assert.rejects(() => captureMyntraLogistics({ fetchFn: wrong, account: 'myntra_vb' }), /wrong_account/);
  await assert.rejects(() => captureMyntraLogistics({ fetchFn: wrong, account: 'myntra_xx' }), /Unknown Myntra logistics account/);
  const html = fakeFetch({ docs: VB_DOCS, pdfs: { 'https://x/nov.pdf': Buffer.from('<html>no</html>'), 'https://x/apr.pdf': PDF } });
  await assert.rejects(() => captureMyntraLogistics({ fetchFn: html, account: 'myntra_vb' }), /not a PDF/);
  assert.equal(isPdfBytes(PDF), true);
  assert.equal(isPdfBytes(Buffer.from('<html>')), false);
});

test('capture refuses when fewer than two logistics docs are enabled', async () => {
  const none = fakeFetch({ docs: VB_DOCS.map(d => ({ ...d, enabled: false })), pdfs: {} });
  await assert.rejects(() => captureMyntraLogistics({ fetchFn: none, account: 'myntra_vb' }), /two latest enabled Logistics/);
  const one = fakeFetch({
    docs: [{ id: 9, name: 'Logistics & Other Charges Rate Card', enabled: true, createdOn: 1, documentURL: 'https://x/only.pdf' }],
    pdfs: { 'https://x/only.pdf': PDF },
  });
  await assert.rejects(() => captureMyntraLogistics({ fetchFn: one, account: 'myntra_vb' }), /found 1\. Refusing a partial capture/);
});

test('compareCaptures classifies new, unchanged and changed by checksum', () => {
  const current = [{ id: 1, checksum: 'a' }, { id: 2, checksum: 'b2' }, { id: 3, checksum: 'c' }];
  const previous = [{ id: 1, checksum: 'a' }, { id: 2, checksum: 'b1' }];
  assert.deepEqual(compareCaptures(current, previous), [
    { id: 1, checksum: 'a', status: 'unchanged' },
    { id: 2, checksum: 'b2', status: 'changed' },
    { id: 3, checksum: 'c', status: 'new' },
  ]);
  assert.deepEqual(compareCaptures(current, null).map(c => c.status), ['new', 'new', 'new']);
});
