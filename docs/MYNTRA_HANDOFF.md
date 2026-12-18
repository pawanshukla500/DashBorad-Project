# Myntra EJ/VB upload handoff

This document is the current source of truth for a coding agent continuing the
Myntra work. It describes what is implemented, what has been verified, and the
boundaries that must not be weakened.

## Current outcome

Data Center has two separate Myntra selections, each with the same three data
types:

| Data Center selection | Seller account | Required seller ID in column A |
|---|---|---:|
| Myntra (EJ) | `myntra_ej` | `45833` |
| Myntra (VB) | `myntra_vb` | `10708` |

Available uploads in each selection are **Sales / orders**, **Returns**, and
**Invoice / payment**. The two accounts share parser logic but never share an
import boundary, data count, upload-history entry, or clear action.

## Safety rules — do not remove

1. A user must select `Myntra (EJ)` or `Myntra (VB)` before Order/Return upload.
2. The importer reads the seller ID from every source row before it writes any
   data. A file is rejected as a whole when even one row has the wrong or blank
   seller ID. No partial import is allowed.
3. The user-facing error says which account was selected, which seller ID it
   accepts, and identifies the other account when the supplied ID is known.
4. PostgreSQL repeats the same protection with check constraints on
   `myntra_order_details` and `myntra_return_details`. Application code alone
   is not the only protection.
5. Keep all account-sensitive SQL scoped by both `marketplace = 'myntra'` and
   `seller_account`. Clearing EJ must never delete VB rows and vice versa.
6. Do not route these layouts through the generic `/api/upload/orders` or
   `/api/upload/returns` mapper. Their keys and meaning are Myntra-specific.

## Files and endpoints

| Purpose | Location |
|---|---|
| Dedicated parser, validation, templates | `backend/routes/myntraUpload.js` |
| Route mount | `backend/routes/index.js` at `/api/upload/myntra` |
| Frontend Data Center UI | `frontend/src/pages/UploadPage.jsx` |
| API client calls | `frontend/src/api/client.js` |
| Schema migrations | `backend/db/initDb.js` |
| Data counts and account-scoped clear | `backend/routes/upload.js` |
| Regression tests | `backend/tests/myntraDataCenter.test.js`, `backend/tests/myntraLayoutMapping.test.js` |

Endpoints:

```text
POST /api/upload/myntra/orders?seller_account=myntra_ej|myntra_vb
POST /api/upload/myntra/returns?seller_account=myntra_ej|myntra_vb
GET  /api/upload/myntra/template/orders
GET  /api/upload/myntra/template/returns
POST /api/mp-settlement/invoices/upload?marketplace=myntra&seller_account=myntra_ej|myntra_vb
```

All are behind the existing Firebase-authenticated upload mutation guard.

## Source-layout mapping

### Order Layout

Reference source: `Myntra Order Layout.xlsx`.

| Excel column | Stored meaning |
|---|---|
| `seller id` | Account guard and raw audit data |
| `order release id` | Canonical Order ID |
| `order line id` | Canonical Order Item ID / import natural key |
| `po_type` | `PPMP` = `Non-FBM`; every other value = `FBM` |
| `created on` | SQL `order_date` |
| `seller sku code` | Seller SKU |
| `myntra sku code` | Myntra FSN-like identifier |
| `brand` | Brand and `brand_name` |
| `article type` | Category |
| `final amount` | Customer sale amount |
| `seller price` | Seller-price fields used for later rate-card analysis |
| `city`, `state`, `zipcode` | Delivery location |
| lifecycle dates and tracking fields | Structured Myntra detail data and raw source JSON |

`order status` is preserved in the detail table. Canonical reporting lifecycle
uses this priority: cancelled → RTO (including blank tracking number) → return
initiated → delivered → raw order status.

### Return Layout

Reference source: `Myntra Return Layout.xlsx`.

| Excel column | Stored meaning |
|---|---|
| `seller_id` | Account guard and raw audit data |
| `order_id` | Links to Order `order release id` |
| `order_line_id` | Links to Order `order line id`; canonical return key |
| `model` | `PPMP` = `Non-FBM`, otherwise `FBM` |
| `type` | Return/RTO type |
| `status`, `return_status` | Return state and result |
| `return_created_date`, `refunded_date`, `order_rto_date` | SQL-compatible lifecycle dates |
| `seller_sku_code`, `myntra_sku_code`, `brand`, tracking fields | Structured detail data and raw source JSON |

## Database model

The importer writes both layers below. Do not remove the raw/detail layer just
because common dashboards currently read the canonical layer.

1. `orders` and `returns`: normalized shared-report rows, scoped by
   `(marketplace, seller_account, order_item_id)`.
2. `myntra_order_details`: structured Myntra-specific fields plus `source_data`
   JSONB containing the full source row.
3. `myntra_return_details`: equivalent Return fields and source JSONB.
4. `mp_invoices`: account-scoped Invoice/Payment data.
5. `upload_log` types: `myntra_ej_orders`, `myntra_ej_returns`,
   `myntra_ej_invoices`, and equivalent `myntra_vb_*` types.

Schema migration markers already applied in PostgreSQL:

```text
2026.08.myntra-ej-vb-order-return-1
2026.08.myntra-seller-id-guard-1
```

## Corrected historical mistake

VB Order and Return files were once imported under EJ. The incorrect data was
removed on 2026-08-18:

- 14,329 EJ order rows removed;
- 5,840 EJ return rows removed;
- matching raw-detail rows and the two erroneous upload-log entries removed;
- no EJ invoice/payment rows were removed.

The supplied files with seller ID `10708` were then tested: both are rejected
under EJ and accepted under VB. They are ready to be uploaded from the **Myntra
(VB)** Data Center selection if the business user chooses to do so.

## Verification before changing this area

```powershell
cd backend
node .\node_modules\vitest\vitest.mjs run tests\myntraDataCenter.test.js tests\myntraLayoutMapping.test.js --pool=forks --maxWorkers=1 --no-file-parallelism

cd ..\frontend
node .\node_modules\vite\bin\vite.js build
```

Also use the application health endpoint. Do not expose the database URL or
other credentials in output, code, documentation, or a frontend build.

## Rate cards and logistics fees

Implemented (2026-12-17, from `Myntra_Rate_Card_Coding_Agent_Brief.docx`):

- `rc_myntra_logistics_fee` (migration `2026.12.myntra-logistics-fees-1`):
  level-based reverse/forward/pick-and-pack/air/recall/IWIT/SJIT-incentive
  rows by `seller_account`, level label/range, zone `L/Z/N`, effective
  interval, source title/page/checksum and verbatim conditions. Levels are
  never weight slabs. Fixed-fee bands reuse `rc_fixed_fee` (stored
  half-open); the printed collection range (0-2%) is evidence only and is
  never priced until its base/eligibility are verified.
- `backend/services/myntraLogisticsRates.js`: pure normalization and PDF
  text parsing with the seller-ID guard (`10708`/`45833`), duplicate and
  reversed-range rejection, "Not listed" kept as skipped (never zero),
  effective-interval document selection, and expected-fee pricing that
  returns an explicit unpriced reason when level/zone are missing.
- `feeAudit` attaches additive `logistics` expectations for Myntra orders
  (totals unchanged); other marketplaces are unaffected.
- The legacy EJ seed (`2026.09.myntra-ej-rate-cards-1`) copied VB
  pick-pack/reverse rows into EJ. Treat those EJ rows as unverified until
  each account has independent portal evidence; never copy one account's
  card into the other.

Captured and dry-verified 2026-12-18 (signed-in portal session, account kept
strictly separate): VB `Logistics & Other Charges Rate Card` PDFs effective
1 Nov 2026 (136 rows) and 13 Apr–31 Oct 2026 (181 rows), and the same two
documents captured from EJ's own signed-in session (45833) the same day —
byte-identical PDFs (same sha256), dry-verifying to the same 136/181 rows. The daily extractor
is built as capture+verify (`desktop/myntraLogisticsCapture.js`,
`node desktop/worker.js --marketplace=myntra_vb|myntra_ej`): boot seller/store
assert, enabled-docs selection, portal download, `%PDF` magic + sha256 check,
and new/changed/unchanged comparison against the last staged report. It
stages files only and never writes the database. Both accounts were seeded
into production on 2026-12-18 through the admin paste-text panel (VB and EJ:
136 rows from 2026-11-01 plus 181 rows for 2026-04-13–2026-10-31; the direct
DB port is unreachable from the operator machine). The first attempt exposed
the zone-check defect fixed by migration `2026.12.myntra-logistics-zone-1`
(#184). Still open: wiring the Electron job flow to the publish pipeline. No production rates
are seeded from the sample until each account's own capture verifies it.
Portal recon details: `docs/RATE_CARD_FEE_MONITORING.md` (Known limits).

## Desktop app Myntra flow (2026-12-18, branch `feat/myntra-desktop-scraper`)

Wiring done in `desktop/main.js`, `desktop/desktopServer.mjs`,
`desktop/worker.js` on the shared `stageMyntraLogisticsCapture()`
(`desktop/myntraLogisticsCapture.js`). Exact operator clicks:

1. **Sign in** — Dashboard → Integrated Marketplace Channels → the
   `Myntra (VB)` / `Myntra (EJ)` card → **2FA Login**. A visible Chrome
   (persistent per-account profile) opens partnerportal, which redirects to
   `partners.myntrainfo.com`. The operator types email + password + OTP
   personally (never tick "Show Password"). Detection is the boot API
   (`GET partnersapi.myntrainfo.com/api/boot/partners`): only the configured
   seller id (VB `10708` / EJ `45833`) counts as signed in; a wrong-account
   session never completes. On success the encrypted per-account vault is
   saved (`cookies/cookies_myntra_vb.json` / `cookies_myntra_ej.json`).
   The Live Browser embedded sign-in uses the same boot check.
2. **Run** — top channel dropdown → `Myntra (VB - 10708)` or
   `Myntra (EJ - 45833)` → **Run Extraction** (same result from
   `node desktop/worker.js --marketplace=myntra_vb|myntra_ej`, the
   standalone server local run, or a claimed remote job). It stages only:
   boot seller/store assert → enabled logistics documents → signed portal
   downloads → private PDFs + JSON report under
   `staging/myntra/<account>/`, with new/changed/unchanged comparison
   against the last staged report. Failures are classified
   (`SIGNIN_REQUIRED`, `WRONG_ACCOUNT`, `MALFORMED_PDF`, ...) and stage
   nothing. It never writes the database and never submits rate cards; a
   remote job ends as `MYNTRA_STAGED_LOCALLY` with the staging path in its
   failure report. Daily scheduling stays off for Myntra until the manual
   acceptance below passes per account.
3. **Publish** — read the staging report, then Rate Cards → Seed Myntra
   logistics card: pick the seller account, paste the captured card text,
   **Preview rows**, then **Seed card** (append-only; overlaps answer 409).

### Portal button map (verified live in the EJ Firefox session, 2026-12-18)

Sidebar **Support → Rate Card** opens `partners.myntrainfo.com/RateCards/Dashboard`:

- **Search Rate Card** tab — filters: Brand (EJ list: Anouk Rustic, DRIP
  CHOWK, fusion by glitchez, KINDA DESI, Pixie lane, SZN, Youthnic),
  Article Type (long alphabetical radio list: enumerate from the
  page/API, never hardcode or guess), Gender (Boys, Girls, Men, Unisex,
  Unisex kids, Women), fulfillment chip (`PPMP`), date picker (defaults
  to today), then **View Rate Card**. Result sections: Commission Fee
  (seller-price range, Standard %, Incentivised % or `-`), Fixed Fee
  slabs (Standard vs Incentivised), Return Fee & Other Charges (Payment
  Fee / Logistics services Fees, often `Not Applicable`), Growth
  Enablement Charge (₹25,000 one-time text, not a per-order fee). The
  top-right **Rate Card** button downloads this selection. Incentivised
  rates are a discount that applies only when the seller settlement is
  at or below the recommended settlement (hover the `ⓘ`; see also
  "View Price Recommendations").
- **Download Brand Commissions** tab — Brand + fulfillment (`PPMP`) +
  date → **Create Commissions File** starts an async job listed under
  **PR Processing Jobs** (Job Id, Job Requested On, Brand, Fulfillment
  Mode, Commissions Snapshot Date, Progress %, Status, Actions →
  Commissions file). Poll until Completed at 100%, then download.
- **Charges and Policies** (link in the result, or
  `/RateCards?storeId=<store>`, EJ `2297`) — 112 documents with
  Document / Description / Document Upload Date / DOWNLOAD; the two
  seeded `Logistics & Other Charges Rate Card` PDFs live here.

EJ desktop acceptance passed 2026-12-18: manual sign-in in the desktop
Chrome profile (seller 45833 verified by the boot check), encrypted
`cookies_myntra_ej.json` saved, and two Run Scraper Worker executions
staging both logistics PDFs (docs 105637/105629, store 2297) — first run
`new`, second run `unchanged`, no re-seed needed. The acceptance exposed
an orphaned async `waitForFunction` in the external sign-in path (the
login redirect chain crosses origins); both engines now poll the boot
check manually. VB desktop acceptance passed the same day: the poll fix
auto-detected seller 10708 and saved cookies, but that first snapshot
raced the login redirect and missed the auth cookies (5 analytics-only
cookies; capture failed WRONG_ACCOUNT, correctly staging nothing) — the
settled snapshot was re-saved and VB then staged both PDFs (docs
105637/105629, store 2297; `new`, then `unchanged`). `captureSettledCookies`
now reads all cookies via CDP `Network.getAllCookies` (`page.cookies()`
filters to the page URL and hides host-only partnersapi cookies) and
polls until the partnersapi `session` cookie appears before saving,
and a failed Myntra capture no longer reports Flipkart/Shopsy manual
jobs. Search/Download/Incentivised extractors are Phase B (staged
capture first; no publishing before the category mapping is reviewed).

Cookie-handling parity (2026-12-18, branch `fix/cookie-parity-browser-handling`):
every sign-in/session snapshot — Flipkart and both Myntra accounts, in
both engines and the scraper — now uses the one `captureAllCookies()`
(CDP `Network.getAllCookies`, `page.cookies()` fallback), so host-only
partnersapi cookies are never lost the way the VB race lost them. The
Myntra run also self-heals an expired vault snapshot: when the boot
check reports no portal session, `refreshMyntraCookiesFromProfile()`
re-saves the vault from the account's still-signed-in persistent
profile and retries once — a wrong-seller session never refreshes. The
Live Browser monitor sign-in buttons open the marketplace selected in
the top dropdown (default Flipkart) instead of always opening Seller
Hub. A stale browser-profile lock whose owner and browser pids are
proven dead is reclaimed immediately instead of waiting out the 120s
proper-lockfile stale window; a live owner still blocks.

## Next work for a coding agent

1. Import real files under their correct account selection only after the user
   requests it.
2. Build Myntra payment reconciliation against account-scoped rate cards; do
   not reuse Amazon or Flipkart fee assumptions.
3. Add rate-card configuration and fee-leak reporting for each Myntra account.
4. Whenever adding an account or changing seller IDs, update all three layers:
   `marketplace_accounts`, importer validation, and SQL constraints/migration.
