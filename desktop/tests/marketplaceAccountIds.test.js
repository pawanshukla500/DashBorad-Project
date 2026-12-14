import test from 'node:test';
import assert from 'node:assert/strict';
import { isMarketplaceAccountId, revealMarketplacePasswordViaApi } from '../workerClient.js';

// Production account ids are 19-digit BIGINT values, above JavaScript's safe integer range.
// The saved-login pop-up failed on every account while the client checked Number.isSafeInteger.
test('production account ids are accepted, whatever their size up to the BIGINT maximum', () => {
  for (const id of ['1201998811011645441', '1200529514864574465', '7', '9223372036854775807', 1201998811011645441n]) {
    assert.equal(isMarketplaceAccountId(id), true, String(id));
  }
});

test('ids that are not positive BIGINT values are refused', () => {
  for (const id of ['0', '', '012', '12a', '1.5', '-1', '9223372036854775808', '99999999999999999999', null, undefined]) {
    assert.equal(isMarketplaceAccountId(id), false, String(id));
  }
});

test('the password reveal refuses a malformed id before any request is made', async () => {
  await assert.rejects(revealMarketplacePasswordViaApi(null, '0'), /Invalid marketplace account/);
  await assert.rejects(revealMarketplacePasswordViaApi(null, '12a'), /Invalid marketplace account/);
});
