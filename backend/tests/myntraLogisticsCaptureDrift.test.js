import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { MYNTRA_SELLER_IDS } from '../services/myntraLogisticsRates.js';

// The desktop worker carries its own copy of the account->seller-ID map
// (desktop/myntraLogisticsCapture.js, ASAR-packaged separately). This guard
// fails if the copies diverge, so a daily capture can never assert the
// wrong seller for an account.
describe('desktop Myntra logistics capture seller ids', () => {
  it('matches MYNTRA_SELLER_IDS for both accounts', () => {
    const src = readFileSync(new URL('../../desktop/myntraLogisticsCapture.js', import.meta.url), 'utf8');
    for (const [account, sellerId] of Object.entries(MYNTRA_SELLER_IDS)) {
      expect(src).toContain(`${account}: { sellerId: '${sellerId}' }`);
    }
  });
});
