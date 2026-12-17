import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { isMyntraAuthenticated, MYNTRA_PORTAL_URL, MYNTRA_RATE_CARDS_URL } from '../myntraPortalSession.js';

function inspect({ host = 'partners.myntrainfo.com', text = 'Support\nOrders & Returns\nSeller ID: 10708', password = false, hidden = false } = {}, expected = '10708') {
  const nav = { innerText: text, getClientRects: () => hidden ? [] : [{}] };
  const input = { getClientRects: () => [{}] };
  return runInNewContext(`(${isMyntraAuthenticated.toString()})(expected)`, {
    expected, location: { hostname: host },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
    document: { querySelectorAll: selector => selector.startsWith('input') ? (password ? [input] : []) : [nav] }
  });
}

test('Myntra URLs use the partner portal without an account-specific store ID', () => {
  assert.equal(new URL(MYNTRA_PORTAL_URL).hostname, 'partners.myntrainfo.com');
  assert.equal(new URL(MYNTRA_RATE_CARDS_URL).pathname, '/RateCards');
  assert.equal(new URL(MYNTRA_RATE_CARDS_URL).search, '');
});
test('requires the selected seller ID and visible authenticated navigation', () => {
  assert.equal(inspect(), true);
  assert.equal(inspect({}, '45833'), false);
  assert.equal(inspect({ text: 'Support\nOrders & Returns\nSeller ID: 45833' }, '45833'), true);
  assert.equal(inspect({ host: 'partners.myntrainfo.com.example.org' }), false);
  assert.equal(inspect({ password: true }), false);
  assert.equal(inspect({ hidden: true }), false);
  assert.equal(inspect({ text: 'Seller ID: 10708' }), false);
  assert.equal(inspect({}, ''), false);
});
