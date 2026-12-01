import { describe, expect, it } from 'vitest';
import { rateCardSelectionFromParams } from '../utils/rateCardLinks';

const MARKETPLACES = [
  { id: 'flipkart' },
  { id: 'amazon' },
  { id: 'myntra_vb', defaultAccount: 'myntra_vb' },
  { id: 'myntra_ej', defaultAccount: 'myntra_ej' },
];
const at = query => rateCardSelectionFromParams(new URLSearchParams(query), MARKETPLACES);

describe('rateCardSelectionFromParams', () => {
  it('opens the linked marketplace and account', () => {
    expect(at('marketplace=amazon&account=amz_main')).toEqual({ marketplace: 'amazon', sellerAccount: 'amz_main' });
    expect(at('marketplace=Amazon')).toEqual({ marketplace: 'amazon', sellerAccount: 'default' });
  });

  it('maps a Myntra channel link to the right Myntra account', () => {
    expect(at('marketplace=myntra&account=myntra_ej')).toEqual({ marketplace: 'myntra_ej', sellerAccount: 'myntra_ej' });
    expect(at('marketplace=myntra&account=default')).toEqual({ marketplace: 'myntra_vb', sellerAccount: 'myntra_vb' });
    expect(at('marketplace=myntra_ej')).toEqual({ marketplace: 'myntra_ej', sellerAccount: 'myntra_ej' });
    // An account picked on the page for a Myntra marketplace is kept.
    expect(at('marketplace=myntra_vb&account=vb_outlet')).toEqual({ marketplace: 'myntra_vb', sellerAccount: 'vb_outlet' });
  });

  it('falls back to the first marketplace for unknown or malformed input', () => {
    expect(at('')).toEqual({ marketplace: 'flipkart', sellerAccount: 'default' });
    expect(at('marketplace=nope&account=x')).toEqual({ marketplace: 'flipkart', sellerAccount: 'default' });
    expect(at('marketplace=amazon&account=bad%20account!')).toEqual({ marketplace: 'amazon', sellerAccount: 'default' });
  });
});
