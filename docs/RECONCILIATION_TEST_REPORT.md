# Reconciliation test report (December 2026)

## Runs

| Run | Result |
|---|---|
| Backend, `npm test`, with a loopback `RATECARD_TEST_DATABASE_URL` (PostgreSQL 17) | 196 files, 1842 tests passed before merging `master` on 2026-12-28; after it, 1630 pass and 220 PostgreSQL tests run in CI only |
| Frontend, `npm test` | 47 files, 466 tests passed |
| Frontend, `npm run build` (ESLint gate and Vite) | passed |

## Scenarios

| Scenario | Test |
|---|---|
| Settled, short, excess, line mismatch, partial, pending, missing rate card | `flipkartReco.test.js` |
| Full return, partial customer return, RTO, cancellation, quantities, multiple cycles, commission reversal | `flipkartReco.test.js`, `feeAudit.test.js` |
| Drawer statement equals the reconciliation; unpriced fee not expected 0 | `orderStatement.test.js` |
| Pending order: whole expected net outstanding, nothing short | `orderStatement.test.js` |
| Myntra reversal nets as a credit; refunded principal taken off once | `orderStatement.test.js`, `myntraSettlementUnifiedSelect.test.js` |
| Amazon fee reversal is a credit; unpriced fees not verified | `orderStatement.test.js`, `settlementReadModels.test.js` |
| Unknown Amazon deduction raises a fee signal and never fails the import | `amazonUnknownCharges.test.js` |
| Paged reconciliation equals the full computation | `flipkartRecoPaging.test.js` |
| Order lookups and lists scoped as before | `orderLookupScope.test.js`, `listPagingPostgres.test.js` |
| Rapid order switching in the drawer; sign and colour of statement and cycles | `feeAuditEntryPoints.test.jsx` |
| Redis unavailable, stale cache, report invalidation, failed reports never zero | existing `reportCache`, `redisClient` and `reportFailureStates` tests |
| Duplicate settlement upload, same order id in two accounts, wrong account | existing upload and Meesho account tests; `orders.order_item_id` is unique |

## One production order, read-only

One Flipkart order was reconciled through the branch's drawer route against
production with a read-only session: a fully returned customer return with
three settlement cycles. The particulars summed to the net settlement, the
result matched Payment Check's engine, and the response took under 0.8 s
through the SSH tunnel. Amounts are not recorded here: the repository is public.

## Not covered

- No browser end-to-end run against real data; the drawer was checked with
  synthetic data.
- Ajio has no order-grain statement (invoice marketplaces).
- Myntra and Meesho unknown columns raise no fee signal.
