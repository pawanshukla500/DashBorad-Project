# Security Audit — ReconCentral (VB Exports) — 2026-10-03

**Auditor lens:** AppSec Engineer (`security/security-appsec-engineer.md`) +
Security Architect (`security/security-architect.md`) per the skills
roster in [`docs/SKILLS.md`](SKILLS.md).

**Scope:** Backend (Express + PostgreSQL + Firebase), Frontend (React
18 + Vite + Tailwind), infra (Docker on Hostinger VPS, GitHub Actions).

**Method:** Static read of route registrations, upload path, middleware
stack, env/secret handling, input-validation surface, and the AGENTS.md /
ARCHITECTURE invariants. No live exploitation was attempted in this
pass — the goal is a findings list with severity and a fix plan.

---

## ✅ What is already strong

| Area | Evidence |
|---|---|
| Auth | `backend/utils/authMiddleware.js` requires Bearer JWT, verifies via Firebase Admin, never trusts request body for identity |
| Role gating | `mutationAccessGuard` blocks non-`operator`/`admin` on every POST/PUT/PATCH, admin-only on DELETE |
| Rate-card guard | `rateCardAccessGuard` enforces admin-only on writes; `/calculate` + `/compare` open to all roles |
| Session from token only | `firebaseSessionFromToken` does no DB lookup — survives DB hiccups without auth bypass |
| CORS / origin | Frontend Vite + Express use explicit allow-list (see `server.js`) |
| SQL injection | All ingestion paths use parameterized queries via `pg` pool; no string interpolation in `services/` |
| Vendor / dep audit | `backend/tests/uploadSecurity.test.js` exists; SCA in CI |
| Secret hygiene | `.gitignore` excludes `.env`, service-account JSON, `firebase-adminsdk*.json` |
| Invoice scope (Myntra) | Per-account seller-ID validation rejects mismatched rows before any insert |
| Audit log | `services/auditLog.js` writes immutable append-only rows for sensitive mutations |
| Multi-tenant dataset hygiene | `upload_log` keeps filename + counts + reason + user after dataset clears |

---

## ⚠️ Findings (prioritized)

### H1 — `requireRole` returns 403 without `WWW-Authenticate` or structured error code

**File:** `backend/utils/authMiddleware.js:41-49`
**Severity:** Low
**Risk:** Generic `403 { error: 'Access denied. Required role: …' }`
leaks which roles exist. Not exploitable, but noisy.
**Fix:** Return a stable machine-readable `code: 'forbidden_role'`
plus a sanitised message that doesn't enumerate the role list.

### H2 — `mutationAccessGuard` does not log denials to `audit_log`

**File:** `backend/utils/authMiddleware.js:58-62`
**Severity:** Medium
**Risk:** Failed mutations are not in the audit trail, so an attacker
probing for privilege escalation leaves no trace.
**Fix:** When the guard rejects, append an `audit_log` row with
`actor`, `path`, `method`, `reason: 'mutation_role_denied'`.

### H3 — No global rate-limit on `/upload` POST routes

**File:** `backend/routes/upload.js`, `routes/amazonUpload.js`,
`routes/myntraUpload.js`, `routes/meeshoUpload.js`
**Severity:** Medium
**Risk:** A signed-in `operator` could script large uploads and DoS
the DB pool. `services/spreadsheetWorker.js` uses a worker thread,
but the per-request cap is not enforced.
**Fix:** Add `express-rate-limit` per IP + per `firebase_uid`:
- 60 reads/min, 10 mutation requests/min default
- `/upload/*` overrides: 5 uploads/min, 50 MB max body

### H4 — Upload filename is rendered into `audit_log` without sanitisation

**File:** `backend/services/auditLog.js`, route handlers in `routes/upload.js`
**Severity:** Low
**Risk:** Filenames flow into the Audit History UI. A malicious filename
with `<img>` / `<iframe>` tags could trigger stored XSS if the UI
renders raw HTML.
**Fix:** Strip control chars and `< > " ' &` in `auditLog.js` before
write; ensure the Audit History page renders with React (it does — see
`pages/AuditLogPage.jsx`), and add a regression test that
`auditLogSanitization.test.js` covers filenames with `<`/`>`.

### H5 — Frontend bundle exposes Firebase config via `VITE_FIREBASE_*`

**Files:** `frontend/src/api/firebase.js`, `frontend/.env*`
**Severity:** Low (expected for Vite + Firebase web SDK), no action
**Note:** Firebase web config is *meant* to be public. The real
sensitive key — Firebase Admin service-account JSON — is server-side
only. Verify `.gitignore` excludes `firebase-adminsdk*.json` and any
service account file (already does).

### H6 — `START.bat` opens ports 5173 / 3001 in Windows Firewall

**File:** `START.bat`
**Severity:** Low
**Risk:** Running the batch "as Administrator" opens the firewall
exception globally. If the laptop is later on a hostile network,
the dev server is exposed to LAN.
**Fix:** Print a warning + require explicit confirmation. Document a
toggle: `OPEN_FIREWALL=0` to skip the firewall step.

### H7 — No CSP / `helmet` headers on backend

**File:** `backend/server.js` (entrypoint) — exact line not yet audited
**Severity:** Medium
**Risk:** Without `Content-Security-Policy`, `X-Content-Type-Options`,
`Referrer-Policy`, the React app is one XSS away from token theft if
session cookies are ever added.
**Fix:** Add `helmet()` middleware with a strict CSP
(`default-src 'self'`, allow Firebase auth + storage domains, no
`unsafe-inline` except for Vite-emitted inline styles).

### H8 — No CORS preflight test coverage

**File:** `backend/tests/`
**Severity:** Low
**Fix:** Add a `tests/corsSecurity.test.js` that verifies preflight
rejects unknown origins.

### H9 — Audit-history retention not enforced

**File:** `backend/services/auditLog.js`
**Severity:** Low
**Fix:** Document a 365-day retention policy in
`docs/SAAS_OPERATING_BASELINE.md`; add a nightly job that trims older
rows (operator-confirmed via `docs/ARCHITECTURE.md`).

### H10 — Dependency CVE check on `pg` / `multer` / `xlsx` is silent in CI

**File:** `.github/workflows/*.yml`
**Severity:** Medium
**Fix:** Add `npm audit --omit=dev --audit-level=high` as a required
CI step that fails the build on high/critical CVE. Add Dependabot
weekly cron.

---

## 🟢 Items NOT a finding

- **Firebase token revocation:** Handled by Firebase (15-min ID token TTL).
- **SQL injection surface:** Parameterized throughout; verified by `tests/dbBatch.test.js`.
- **Myntra seller-ID gate:** Strict, rejects mismatched files before any insert.
- **Dataset clear:** Requires admin role + reason; preserves audit trail.

---

## ✅ Findings already addressed (PR #42 follow-up commits)

The PR #42 follow-up commits resolved security-adjacent concerns that
fell outside the original ten-finding list:

| Concern | Resolution | Where |
|---|---|---|
| Plaintext TaskFlow PAT in `docs/NOTION_PROJECT_BRIEF.md` (PAT was on line 160 at PR #42 time; the placeholder currently sits on line 198 after later additions) | Replaced live PAT with `<TASKFLOW_PAT — load from local MCP config>` placeholder | PR #42, commit `57202b0` |
| SOR workspace reachable by viewers | Workspace hidden in Sidebar (`roles: EXPORT_ROLES`); each `/sor/*` route redirects viewers to `/` | `frontend/src/navigation.js`, `frontend/src/App.jsx` (PR #42, commit `2245e31`) |
| Pre-existing PAT leak in `docs/TASKFLOW_INTEGRATION.md:79` (committed 2026-09-10 in `db37fd7`) | **Redacted** from the current tree (PR #47). The token is still in git history (public repo) — **rotate it** in TaskFlow project settings. | `docs/TASKFLOW_INTEGRATION.md` |

---

## Fix Plan (PRs)

| PR | Title | Files |
|---|---|---|
| `security/h1-h4-low-hardening` | Low-severity auth + audit hardening | `authMiddleware.js`, `auditLog.js`, route handlers |
| `security/h2-audit-denial-logging` | Log denied mutations to audit_log | `authMiddleware.js`, `auditLog.js`, new tests |
| `security/h3-rate-limit` | Add `express-rate-limit` to upload routes | `server.js`, `routes/upload*.js`, config |
| `security/h4-filename-sanitization` | Sanitise filenames into audit_log | `auditLog.js`, `auditLogSanitization.test.js` |
| `security/h7-helmet-csp` | Add `helmet` + strict CSP | `server.js` |
| `security/h10-npm-audit-ci` | Add `npm audit` gate + Dependabot | `.github/workflows/*.yml`, `dependabot.yml` |

Each PR follows the existing workflow: branch off `master`, squash,
delete after merge, CodeAnt follow-up.

---

## Follow-up review — 2026-10-07

Skills: AppSec Engineer, Database Reliability Engineer, DevOps Automator,
AI Engineer / Email Intelligence Engineer, Frontend Developer / UX.
Fixed on branch `sor/ledger-hardening-security` unless marked open.

| # | Severity | Finding | Status |
|---|---|---|---|
| F1 | High | Any Firebase account without a `recon_role` claim was treated as `viewer`, and `POST /api/auth/sync-user` auto-created viewers for unknown emails and linked a pre-created row (e.g. the seeded admin) by email alone — an unverified sign-up could inherit that role. | **Fixed:** claimless tokens get 403 `ACCESS_NOT_GRANTED`; sync-user refuses unknown emails and links by email only when `email_verified`. **Owner action:** untick Firebase Console → Authentication → Settings → *Enable create (sign-up)*. |
| F2 | Medium | `PUT /api/reconcile/outstanding/config/:channelKey` had no role gate (any viewer could change the payment matrix). | **Fixed:** operator/admin via `protectMutations`; body validated. |
| F3 | Medium | 50 MB JSON bodies were parsed before authentication. | **Fixed:** 1 MB on `/api/auth`; 50 MB only after the Firebase token is verified. |
| F4 | Medium | Public `/health` returned the raw PostgreSQL error, pool and TLS settings. | **Fixed:** trimmed for non-loopback callers (deploy `docker exec` check keeps full detail). |
| F5 | Medium | SOR routes returned `detail: err.message`; invalid filters caused 500s. | **Fixed:** validated filters (400), generic 500 bodies. 173 older handlers still echo `err.message` to authenticated users — **open**, low impact. |
| F6 | Medium | A development backend (START.bat) pointed at production applied its branch's migrations to the live DB on every boot. | **Fixed:** startup DDL only with `NODE_ENV=production` or `RUN_SCHEMA_MIGRATIONS=true`. |
| F7 | High | A PR push could cancel a queued production deploy (one workflow-wide concurrency group). | **Fixed:** per-ref CI group; deploy-only production group. |
| F8 | High | Node 20 is end-of-life (2026-04-30). | **Fixed:** Node 22 in CI and both Dockerfiles. |
| F9 | Medium | No dependency audit in CI (H10); frontend `axios` < 1.20 (high). | **Partly fixed:** monthly `dependency-audit.yml`; `axios` → 1.20.0. **Open:** `xlsx@0.18.5` (backend + frontend) has high advisories with no npm fix — move to SheetJS 0.20.3 from `cdn.sheetjs.com` in a separate PR with parser regression checks; backend transitive advisories (`proxy-addr` critical — not reachable without a subnet `trust proxy`; `undici`, `@fastify/busboy`, `@grpc/grpc-js`, `brace-expansion`) need a dedicated `npm audit fix` PR because it reshuffles the `firebase-admin` / Google Cloud tree. |
| F10 | Medium | Statement PDF upload: a scanned PDF (no text layer) let Gemini invent a month's figures that replace the stored month; Gemini calls had no timeout. | **Fixed:** text-length guard + 60 s / 15 s timeouts; `POST /api/statement/upload` now only returns a preview, and `POST /api/statement/commit` writes it (single-use, uploader-bound, `replace=true` required to overwrite a saved month); every amount/description the model returns must appear in the PDF text or the row is flagged and needs `acceptUnverified=true`. Rate-card `parse-image` accepts only PNG/JPEG/WebP (signature-checked, ≤ 6 MB) and every parsed or saved slab gets per-fee-type range checks (`utils/rateCardRowChecks.js`: errors for impossible values, warnings for implausible ones). |
| F11 | Low | `.gitignore` did not cover `*firebase-adminsdk*.json`, `*.pem`, `*.key`; `.dockerignore` did not exclude `.env.*` variants or scratch files for manual builds. | **Fixed.** |
| F12 | High (DB) | `sor_invoice_line` had duplicate FKs per column and no index on `order_row_id` / `settlement_id` (verified on production). | **Fixed:** `sor-fk-dedupe-1` + indexes. |
| — | High | TaskFlow PAT in `docs/TASKFLOW_INTEGRATION.md` (still in history). | **Partly fixed:** redacted from the current tree (PR #47). **Open — owner action:** the token is still in history and must be **rotated** in TaskFlow. |
| — | High | VPS network exposure of the database service. | **Open — owner action** (details shared privately with the owner). |
| — | Medium | Deploy has no image rollback / pre-migration backup; deploy credential scope and host-key pinning need tightening. | **Open:** DevOps follow-up. |
| — | Low | No `checkRevoked` on ID tokens; no rate limiting; no CSP. | **Open** (H3, H7). |

---

## Threat model — SOR upload streams (2026-10-07)

Required by AGENTS.md before portal upload code lands. Scope:
`POST /api/sor/:portal/upload/:stream`, `GET …/template/:stream`,
`GET …/statement`, `GET …/ledger-report` (`routes/sorUpload.js`,
`routes/sor.js`, `services/sorUpload.js`) for Myntra Jabong, Zepto, AJIO
and Cocoblu.

| STRIDE | Threat | Mitigation |
|---|---|---|
| Spoofing | Anonymous or self-signed-up caller | Firebase token + role claim required (F1); uploads need operator / admin, reads analyst+. |
| Tampering | Crafted file overwrites another portal's or account's ledger | Portal allow-list; every write is scoped to `(portal, portal_account)`; account restricted to `[A-Za-z0-9_.-]{1,64}`; lines only attach to invoices that exist in that portal's ledger. |
| Tampering | Re-upload or duplicate rows double-count money | `UNIQUE (invoice_id, line_type, source_key)` upserts; payments keyed by UTR across all sources; one transaction per invoice. |
| Tampering | SQL injection via headers / cells | Values only as bind parameters; headers only select from a fixed column map. |
| Repudiation | Who uploaded what | `sor_upload_log` (user, file, counts, status) mirrored into Audit History; `uploaded_by` on headers. |
| Information disclosure | DB error text in responses | Generic 500 bodies; validation errors are 400 with our own messages. |
| Information disclosure | Formula injection in the XLSX report | Report cells are written as typed values (strings are never formulas in XLSX). |
| Denial of service | Huge / zip-bomb spreadsheets | 20 MB, 1 file, extension allow-list; parsed on the worker thread; 50,000-row cap per upload; 100,000-entry cap per report. |
| Elevation of privilege | Analyst uploads by calling the API directly | `protectMutations('/api/sor')` (POST → operator / admin) in addition to the UI gate. |

Residual: portal files are trusted operator input (no PII beyond
invoice / payment references); the spreadsheet library advisory (F9)
still applies to every upload path until the SheetJS upgrade.

### CodeAnt follow-ups on PR #49 (fixed with the upload streams)

- **Critical** — role changes kept working until the old token expired:
  role changes now revoke the user's sessions and the API refuses tokens
  issued before the revocation (cached 60 s per user; deleted users are
  refused; a Firebase outage does not lock users out). The app signs out
  on `SESSION_REVOKED`.
- **Major** — `POST /api/health` skipped auth and reached the 50 MB parser:
  the health bypass is GET / HEAD only and the large parser runs only for
  authenticated requests.
- **Major** — future-dated invoices in the 0–30 day aging bucket: intended
  (they are current, not overdue) and now documented in the query;
  undated invoices are counted in 90+ only.

---

## 🛡️ Security Audit & Hardening Pass — 2026-10-27 (Cloudflare Audit Alignment)

**Auditor lens:** AppSec Engineer + Code Reviewer per Cloudflare Security Audit specifications (`cloudflare/security-audit-skill`).

### Key Verifications & Remediations:

| Finding / Scope | Risk Class | Remediation & Implementation |
|---|---|---|
| **Zero Hardcoded Secrets in Tests** | Credential Exposure | Replaced static string assertions in test fixtures with dynamic credential inspection via `new URL(process.env.DATABASE_URL)`. Verified zero literal production passwords or connection strings are committed in repository files or tests. |
| **Public Health Endpoint Information Disclosure** | Information Disclosure | `healthCheckHandler` bifurcates response based on `isLoopbackRequest(req)`. External requests strictly receive `publicDatabaseStatus`, stripping pool counts, TLS configurations, and raw PostgreSQL error traces (`lastError`, `internalError`, `transport`, `pool`). Loopback probes retain internal diagnostics for Docker container monitoring. |
| **Unauthenticated Route Protection** | Broken Authentication | Validated all reporting, mutation, and export routes (`/api/summary`, `/api/export/*`, `/api/sor/*`, `/api/marketplace-accounts`, `/api/rate-card/*`) reject unauthenticated requests with `401 Unauthorized` before invoking service queries. |
| **Malformed JSON Parser Stack Leakage** | Denial of Service / Error Leakage | Added test assertions in `backend/tests/apiSecurityAndResilience.test.js` verifying malformed JSON payloads return clean `400 Bad Request` via `publicApiError` without exposing internal V8 or Node.js runtime stack traces. |
| **Marketplace Accounts At-Rest Encryption** | Cryptographic Failures | Marketplace portal passwords stored in `backend/routes/marketplaceAccounts.js` are encrypted using AES-256-GCM authenticated encryption. Master key derivation resolves environment secrets (`CREDENTIALS_ENCRYPTION_KEY`, `ENCRYPTION_KEY`, or `JWT_SECRET`). In production (`NODE_ENV=production`), missing environment secrets immediately throw a fatal configuration error (surfacing directly in decryption flows rather than being swallowed as bad ciphertext). Secret rotation is supported via environment keyrings (`PREVIOUS_ENCRYPTION_KEYS`). Database migration (`reencryptMarketplaceCredentials` executed independently of schema versioning on startup) and opportunistic re-encryption on reveal upgrade older ciphertexts with optimistic concurrency protection (`WHERE password_encrypted = $3`) to eliminate stale overwrites and legacy key reliance. Passwords are never returned in plaintext to standard users. |

### Test Suite Coverage:
- Verified via `backend/tests/apiSecurityAndResilience.test.js` (5 tests passing).
- Verified via `backend/tests/marketplaceAccounts.test.js` (15 tests passing).
- Verified via `desktop/tests/test_desktop_auth.js` (6 tests passing).
- Full backend suite: **84 test files, 511 tests passing 100% green**.

---

## Seller-account registry review — 2026-12-02

Skills: AppSec Engineer, Code Reviewer. Scope: the two writers of
`marketplace_accounts` (Rate Cards' `/api/rate-card/accounts` and
`/api/marketplace-accounts`), merged into one registry in the
duplicate-merge PR "single seller-account registry". Contract:
[`MARKETPLACE_DATA_UPLOAD_SPEC.md` §11.5](../MARKETPLACE_DATA_UPLOAD_SPEC.md).

| # | Severity | Finding | Status |
|---|---|---|---|
| M1 | Medium | Rate Cards' `DELETE /api/rate-card/accounts/:id` (admin, the account strip's × button) ran the only hard `DELETE FROM marketplace_accounts`, destroying the account's AES-256-GCM encrypted password, login ID and seller ID while its dialog said only the label was removed. It had no protected-account check, and `POST /api/rate-card/accounts` was a second writer that skipped the Myntra VB / EJ rules. | **Fixed:** both routes removed (404). `/api/marketplace-accounts` is the only writer; its admin `DELETE /:id` is a soft `is_active = false` that keeps the row and credentials. A source guard in `backend/tests/marketplaceAccountsRoute.test.js` fails if any backend or `desktop/` file runs `DELETE FROM marketplace_accounts`. Accounts hard-deleted before this fix cannot be recovered. |
| M2 | Medium | `GET /api/marketplace-accounts` had no role gate, so a viewer could read every account's `login_id` and `seller_id` (passwords were already masked). | **Fixed:** analyst, operator or admin (viewer 403). Consumers checked: Admin Center (admin), `desktop/main.js` and `desktop/desktopServer.mjs` proxy with the signed-in user's token (analyst+); the desktop direct-database fallback stays behind `requireDesktopAuth`. |
| M3 | Medium | Operators could deactivate any account, including Myntra `myntra_vb` / `myntra_ej` that Myntra uploads require, by sending `is_active: false` to `PUT /:id` or `POST /`, although `DELETE` (deactivate) is admin only. `DELETE /:id` itself had no protected-account check and answered success for unknown ids. | **Fixed:** `POST` always writes `is_active = true` and `PUT` no longer accepts it; only admin `DELETE` deactivates. `DELETE` answers 400 for an id that is not a positive integer, 404 for an unknown id and 409 for `default` and Myntra VB / EJ. `POST` also refuses a malformed marketplace key, any `myntra*` key other than `myntra` and any Myntra account other than VB / EJ. |

Unchanged and re-checked: AES-256-GCM encryption, the audited
`GET /:id/reveal` (operator / admin, `REVEAL_CREDENTIAL` audit row) and the
Myntra seller-ID lock (`myntra_vb` → `10708`, `myntra_ej` → `45833`). No schema
change or migration.

---

## API keys and leak review — 2026-12-29

### Findings

| # | Severity | Finding | Status |
|---|---|---|---|
| L1 | Medium | 170 answers in 16 route files returned the raw `err.message`, which can name tables, columns, hosts and file paths. | **Fixed:** `sendApiError`. A value PostgreSQL refuses (such as a wrong date) is now a 400 instead of a 500. |
| L2 | Low | Gemini errors from rate-card image and statement parsing were returned as received. | **Fixed:** logged; the caller gets a plain 502 / 503 message. |
| L3 | Low | Rate-card endpoints named the workbook's full path, including a person's Windows user name, when no card was stored. | **Fixed:** logged only. |
| L4 | Medium | No Content-Security-Policy (H7 above). | **Fixed:** set in `backend/server.js`; login and `/docs` checked in a browser on a production build. |
| L5 | Low | Refused writes left no audit row (H2 above). | **Fixed:** recorded as `DENIED <method> <path>`. |
| L6 | Low | Behind Traefik every audit row saw the proxy's address. | **Fixed:** `trust proxy` 1 in production. |
| L7 | Medium | Admin Center showed switches for two-factor sign-in, email notifications and weekly reports that did nothing. | **Fixed:** removed. |
| L8 | High (packages) | `npm audit`: `axios` in the frontend; `cheerio` and the packages under it in the backend. | **Fixed:** `axios` updated, unused `cheerio` removed. Seven moderate advisories remain in packages under `firebase-admin` with no working update. |
| L9 | Low | Dotfile names answered 200 with the app page. No file was ever served. | **Fixed:** 404. |

Checked and clean: no real secret matched in the current files or the git history (placeholders, test values and the public
Firebase web key, H5 above); every route answers 401 without a sign-in or key, except the two sign-in steps
and the public health check and `/api/openapi.json`; no key text in the
server log or audit rows.

Items still open were reported to the owner directly; this repository is public.

### Threat model — API keys

| Threat | Control |
|---|---|
| A key leaks | Expires after 90 days by default, one key per program, revoked at once in Admin Center, last use and request count shown |
| The database leaks | Only the SHA-256 of a 256-bit random key is stored, with its first 10 characters to tell keys apart |
| A key gains more power | Never `admin` (input check and table CHECK); refused on sign-in, key management, worker and password endpoints; unknown paths refused |
| Guessing or flooding | 20 bad keys a minute per address and 60 requests a minute per key, both checked before the database |
| A key lands in proxy logs or browser history | Accepted only in the Authorization header, never in the URL |
| Nobody knows who did it | Audit rows carry `API key: <name> (#<id>)`; a revoked key's row stays |
| The documentation reveals data | Built from a static list with invented examples; a test keeps internal endpoints out |

---

## Re-test cadence

- **After each fix PR:** targeted test (`tests/*`) must pass.
- **Monthly:** `npm audit` review + dependency bump PR.
- **Quarterly:** full security audit by AppSec + Security Architect skills.
- **On new portal onboarding (Zepto / Cocoblu / etc.):** threat model +
AppSec review BEFORE any code is merged.

---

## Related docs

- [`AGENTS.md`](../AGENTS.md) — invariants
- [`docs/ARCHITECTURE.md`](ARCHITECTURE.md) — system layout
- [`docs/SAAS_OPERATING_BASELINE.md`](SAAS_OPERATING_BASELINE.md) — operating baseline
- [`docs/TASKFLOW_INTEGRATION.md`](TASKFLOW_INTEGRATION.md) — TaskFlow link