import { describe, expect, it } from 'vitest';
import { reconcileFlipkartOrder } from '../services/flipkartReco.js';
import { amazonStatement, flipkartStatement, ledgerStatement } from '../services/orderStatement.js';

const at = (statement, key) => statement.lines.find(item => item.key === key);
const fees = () => ({ commission: 100, fixedFee: 20, collectionFee: 10, reverseShipping: 50 });

describe('order statement', () => {
  it('shows the Flipkart reconciliation lines unchanged, with unpriced fees marked not verified', () => {
    const ledger = { sale_amount: 1000, commission: -130, fixed_fee: -20, collection_fee: -10, pick_pack_fee: -15, marketplace_fee: -175, bank: 800 };
    const reco = reconcileFlipkartOrder({ ledger, invoiceAmount: 1000, quantity: 1, fulfilmentType: 'FBF', expectedFees: fees });
    const statement = flipkartStatement(reco, ledger);
    expect(statement.status).toBe(reco.status);
    expect(at(statement, 'commission')).toMatchObject({ expected: -100, actual: -130, difference: -30, unverified: false });
    // No rule for pick & pack on a warehoused unit: accepted as charged, not expected 0.
    expect(at(statement, 'pick_pack_fee')).toMatchObject({ expected: -15, actual: -15, unverified: true });
    expect(statement.summary.net).toEqual({ expected: reco.expectedNet, actual: reco.actualNet });
    expect(statement.summary.variance).toBe(reco.difference);
  });

  it('shows what the report columns do not explain, so the lines add up to the bank amount', () => {
    const ledger = { sale_amount: 1000, commission: -100, fixed_fee: -20, collection_fee: -10, marketplace_fee: -130, bank: 800 };
    const reco = reconcileFlipkartOrder({ ledger, invoiceAmount: 1000, quantity: 1, expectedFees: fees });
    const statement = flipkartStatement(reco, ledger);
    for (const column of ['expected', 'actual']) {
      const moves = statement.lines.filter(item => !['gross_sales', 'sales_returns', 'net_settlement'].includes(item.key));
      expect(moves.reduce((sum, item) => sum + item[column], 0)).toBeCloseTo(statement.summary.net[column], 2);
    }
    expect(at(statement, 'unexplained').actual).not.toBe(0);
  });

  it('keeps the whole expected net outstanding while nothing is settled', () => {
    const reco = reconcileFlipkartOrder({ ledger: null, invoiceAmount: 1000, quantity: 1, expectedFees: () => null });
    const statement = flipkartStatement(reco, null);
    expect(statement.status).toBe('pending');
    expect(statement.summary).toMatchObject({ variance: 0, excess: 0, outstanding: reco.expectedNet });
    expect(at(statement, 'commission').unverified).toBe(true);
  });

  it('nets a Myntra commission reversal as a credit and takes the refunded principal off the bank amount', () => {
    const rows = [
      { saleAmount: 1000, refund: 0, commission: 100, bankSettlement: 900 },
      { saleAmount: 0, refund: -1000, commission: -100, bankSettlement: 80 },
    ];
    const statement = ledgerStatement({ marketplace: 'myntra', rows, audit: null, invoiceAmount: 1000 });
    expect(at(statement, 'commission').actual).toBe(0);
    expect(statement.summary.net.actual).toBe(-20);
    expect(statement.summary.netSales.actual).toBe(0);
  });

  it('reports an overcharge against a verified rule as short', () => {
    const audit = { status: 'overcharged', lines: [{ key: 'commission', expected: 100 }] };
    const rows = [{ saleAmount: 1000, commission: 130, tcs: 5, bankSettlement: 865 }];
    const statement = ledgerStatement({ marketplace: 'meesho', rows, audit, invoiceAmount: 1000 });
    expect(at(statement, 'commission')).toMatchObject({ expected: -100, actual: -130, difference: -30 });
    expect(at(statement, 'tcs')).toMatchObject({ actual: -5, unverified: true });
    expect(statement.summary).toMatchObject({ net: { expected: 895, actual: 865 }, variance: -30, outstanding: 30, excess: 0 });
  });

  it('keeps unpriced Amazon fees as charged and shows the rest as not itemised', () => {
    const statement = amazonStatement([{
      sale_amount: 500, refund_amount: 0, tcs_amount: -2, tds_amount: -1, net_settlement: 430,
      fees: { commission: { label: 'Referral fee', actualTotal: 60, expectedTotal: null, status: 'not_configured' } },
    }]);
    expect(statement.status).toBe('unverified');
    expect(at(statement, 'commission')).toMatchObject({ expected: -60, actual: -60, unverified: true });
    expect(at(statement, 'unexplained').actual).toBe(-7);
    expect(statement.summary.variance).toBe(0);
  });
});
