# ReconCentral

Multi-marketplace seller finance & reconciliation dashboard (Flipkart-first, Amazon growing).

Includes the **SOR Level Payment Reco** workspace for invoice-grain reconciliation
across Myntra Jabong India Pvt Ltd, Zepto Limited, Reliance Retail Ltd (AJIO),
and Cocoblu Retails — see [`docs/SOR_LEVEL_PAYMENT_RECO.md`](docs/SOR_LEVEL_PAYMENT_RECO.md).

**Marketplace Analysis** (Analytics) keeps a searchable library of imported
marketplace reports (sales, returns, settlement, ads, inventory, traffic), each
with key insights, recommendations and an action plan — see
[`docs/MARKETPLACE_ANALYSIS.md`](docs/MARKETPLACE_ANALYSIS.md).

**Payment Check** (Reconciliation) is the one place that compares charged
marketplace fees with the rate card, per marketplace and seller account — see
[`docs/FEE_AUDIT.md`](docs/FEE_AUDIT.md).

## Stack

- **Frontend:** React 18 + Vite + Tailwind (`frontend/`)
- **Backend:** Express + PostgreSQL (`backend/`)
- **Auth:** Firebase Auth + Postgres roles (`viewer` · `analyst` · `operator` · `admin`)

## Quick start (local)

1. Ensure the Hostinger PostgreSQL database is reachable through `DATABASE_URL` or `PG_*`.
2. Copy `backend/.env.example` → `backend/.env` (or use existing `.env`) with `DATABASE_URL` / `PG_*`.
   For the local SSH tunnel (`npm run tunnel`), the backend opens the tunnel itself only when
   `DB_TUNNEL_AUTOSTART=true` and the `DATABASE_URL` port equals `DB_TUNNEL_LOCAL_PORT` (default 5432),
   and never under tests. `START.bat` sets `DB_TUNNEL_AUTOSTART=true` for the backend it starts. Tests never load any
   `.env` either, so `npm test` cannot see the production `DATABASE_URL` — see
   [`docs/HOSTINGER_DEPLOY.md`](docs/HOSTINGER_DEPLOY.md#local-windows-development-encrypted-ssh-tunnel).
3. From repo root:

```bat
START.bat
```

Or run each service separately:

```bash
cd backend && npm run dev
cd frontend && npm run dev
```

- App: http://localhost:5173  
- API: http://localhost:3001  

### Share with teammates (same Wi‑Fi / office LAN)

1. You run `START.bat` on your PC (backend + frontend).
2. The batch file prints a **Team URL** like `http://192.168.1.40:5173`.
3. Teammates open that link in their browser — they do **not** need the repo or START.bat.
4. First time only: run `START.bat` **as Administrator** so Windows Firewall allows ports **5173** and **3001**.
5. If login fails from their browser, add your LAN IP under Firebase Console → Authentication → Settings → **Authorized domains**.

Detect IP anytime:

```bat
powershell -File scripts\lan-ip.ps1
```

## Roles

| Role | Access |
|------|--------|
| viewer | Read dashboards |
| analyst | Read + **export** reports |
| operator | Upload / Data Hub / return tracking |
| admin | Users, rate cards, clear data, charges |

## Data Center uploads

The Uploads page deliberately shows only the file types supported by the
selected marketplace. Do not add a generic/overlapping button: each selection
must use the importer for its own source layout.

| Selection | Buttons shown, in upload order |
|---|---|
| **Flipkart** | Sales / orders → Returns → FK settlement report |
| **Amazon** | Sale orders → FBA returns → Flex returns → Settlement (payment). The API fetches orders, FBA returns, payments and settlements automatically from 1 April, with a progress card on this page ([`docs/AMAZON_SPAPI_SYNC.md`](docs/AMAZON_SPAPI_SYNC.md), data layout in [`docs/AMAZON_SPAPI_DATA_STRUCTURE.md`](docs/AMAZON_SPAPI_DATA_STRUCTURE.md)); Flex Returns always stay a manual upload, the other uploads only backfill. Expected fees: [`docs/AMAZON_RATE_CARD.md`](docs/AMAZON_RATE_CARD.md) |
| **Myntra (EJ)** | Sales / orders → Returns → Invoice / payment |
| **Myntra (VB)** | Sales / orders → Returns → Invoice / payment |
| **Meesho** | Sales / orders → Returns → Settlement (payment). Native jobs; see [`docs/MEESHO_RECONCILIATION.md`](docs/MEESHO_RECONCILIATION.md) |
| **AJIO** | AJIO invoices (also refreshes the SOR ledger for Reliance Retail Ltd (AJIO)) |

Marketplace SKU → VB EXPORT SKU mappings can also be fetched from OMSGuru: [`docs/OMSGURU_SYNC.md`](docs/OMSGURU_SYNC.md).

Payment Check and SOR link here; they do not upload these files themselves.
The links (`/upload?marketplace=&account=&dataset=`) are shown only to
operators and admins.

Uploads is also the only data-health page. **Current data coverage** shows,
for the selected source (Flipkart, Amazon, Myntra EJ / VB, Meesho or AJIO),
each dataset's stored business-date range, row count and last successful
upload, all from one scoped calculation in `GET /api/upload/status`. Admin
Center links here instead of keeping its own counts.

For Myntra, select the correct account before upload. Every Order and Return
row validates its seller ID before any data is saved: EJ is `45833`; VB is
`10708`. The third Myntra step is its account-scoped Invoice / payment importer,
not a Flipkart settlement file.

After every successful upload, the operator can save an optional batch remark.
The UI reports it as saved only after PostgreSQL confirms that the matching
`upload_log` row was updated. The remark then remains visible in both upload
history views after refresh.

Clearing a dataset requires an administrator-provided reason. It removes the
imported business rows but retains the filename, counts, remark, clearing user,
time, reason, and deleted-row counts in **All upload history** under **Cleared
data**. The Upload status board's clear button acts on the clicked card's
marketplace, never on the source selected at the top of the page.

See [docs/DATA_CENTER_UPLOADS.md](docs/DATA_CENTER_UPLOADS.md) for the UI,
endpoint, and regression-test contract. Myntra parser and data-model details
remain in [docs/MYNTRA_HANDOFF.md](docs/MYNTRA_HANDOFF.md).

## Money glossary

- **Gross Revenue** — invoice / sale amount  
- **Bank Received** — net settlement credited (legacy UI may still say “My Share”)  
- **Marketplace Fees** — the order-level settlement fees in `SETT_FEE_SQL` (commission, fixed, collection, pick & pack, shipping, reverse shipping, franchise, TCS, TDS, GST on fees, other; Flipkart fee reversals count as credits); ads, storage, EMI and other non-order deductions are not in it; see Analytics › Profit & Loss  
- **Fee variance** — charged minus rate-card expected marketplace fees on settled orders a DB rate card covers (positive = overcharged); a fee line is an issue only beyond ±₹2. Shown only in Reconciliation › Payment Check ([`docs/FEE_AUDIT.md`](docs/FEE_AUDIT.md))
- **Unsettled** — orders with no settlement row  

## Production

See [docs/DEPLOY.md](docs/DEPLOY.md) for the Hostinger VPS Docker production
setup. The final database target is PostgreSQL running in Docker on the VPS and
reached by the API through `DATABASE_URL`.

## Desktop Application & Scraper Client

For automated rate card scraping and live portal extraction without browser extensions:
- **Installer:** Windows standalone setup executable located in [`released/ReconCentral-RateCard-Worker-Setup.exe`](released/ReconCentral-RateCard-Worker-Setup.exe) (portable build available in [`released/ReconCentral-RateCard-Worker-Portable.exe`](released/ReconCentral-RateCard-Worker-Portable.exe)).
- **Documentation:** Complete setup and authorization guide in [`released/INSTALLATION_AND_AUTHORIZATION_GUIDE.md`](released/INSTALLATION_AND_AUTHORIZATION_GUIDE.md).
- **Authentication:** Authenticates securely against Firebase Auth and PostgreSQL role claims. Zero administrative secrets or raw database credentials are stored in the client binary.
- **Unattended agent:** queued delivery, missed-date recovery, sign-in pauses and the web page Data & Setup → Desktop Agent, documented in [`docs/DESKTOP_AGENT.md`](docs/DESKTOP_AGENT.md).
- **Fee monitoring:** extraction, anomaly detection, approval, rate card versioning, rollback and Email/WhatsApp alerts are one audited chain, documented in [`docs/RATE_CARD_FEE_MONITORING.md`](docs/RATE_CARD_FEE_MONITORING.md).
- **Marketplace Accounts:** Administration → Marketplace accounts (`/admin-center?tab=marketplace`) is the single seller-account registry: add, deactivate (soft, never deleted) and restore accounts there, with AES-256-GCM encrypted portal credentials. Rate Cards only picks an account and links back ("Manage accounts"). The desktop worker reads the list through `GET /api/marketplace-accounts`, which needs an analyst, operator or admin role.

## AI Agents & Contributor Tooling (mandatory)

Every coding agent (Claude Code, Codex, Gemini CLI / Antigravity, Cursor,
Copilot, …) bootstraps two tools before any other work, as
[AGENTS.md section 0](AGENTS.md#0-mandatory-agent-bootstrap-graphify--ponytail)
requires:

- **[graphify](https://github.com/Graphify-Labs/graphify)**: a local, code-only
  knowledge graph of this repo in `graphify-out/` (git-ignored). Agents query it
  (`graphify query`, `explain`, `path`, `affected`) before grepping or reading
  whole files.
- **[ponytail](https://github.com/DietrichGebert/ponytail)**: the "lazy senior
  dev" ruleset and skills (smallest complete change; never cut validation, error
  handling, security or accessibility).

```bash
npm run agent:bootstrap   # first run / after tooling changes: install graphify, build the graph, hooks, ponytail
npm run agent:check       # every session (Claude Code runs the --session variant automatically)
npm run graph:update      # after code changes
```

Every change also updates the project context and docs it affects (AGENTS.md
section 0.4). Full guide: [docs/AGENT_TOOLING.md](docs/AGENT_TOOLING.md).

## Architecture and Development

Order-wise expected vs actual settlement: [docs/ORDER_WISE_RECONCILIATION.md](docs/ORDER_WISE_RECONCILIATION.md)
and [docs/MARKETPLACE_DEDUCTION_MAPPING.md](docs/MARKETPLACE_DEDUCTION_MAPPING.md). Performance:
[docs/PERFORMANCE_OPTIMIZATION_REPORT.md](docs/PERFORMANCE_OPTIMIZATION_REPORT.md).

Stored report totals (when a report may read them, and how they stay correct):
[docs/STORED_TOTALS_DESIGN.md](docs/STORED_TOTALS_DESIGN.md).

To call ReconCentral from another program with an API key, see [docs/API.md](docs/API.md);
the public reference is served at `/docs`.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the route/service/data
structure, database connection resilience, permission boundaries, and rules used to prevent duplicate report
implementations.

For the production data-quality, freshness, security, and maintenance baseline,
see [docs/SAAS_OPERATING_BASELINE.md](docs/SAAS_OPERATING_BASELINE.md).

What became of each V3 audit finding, what every figure means and what waits for the
owner: [docs/V3_AUDIT_2026-12-26.md](docs/V3_AUDIT_2026-12-26.md).

## Verification & Testing

- **Backend Test Suite:** From `backend/`, run `npm test` (or `node ./node_modules/vitest/vitest.mjs run`).
  - Must pass 100% green (on `master` as of 2026-11-18: 104 test files / 840 tests, of which 1 file / 8 tests are skipped).
- **Desktop Auth Suite:** From root, run `node desktop/tests/test_desktop_auth.js` (6 tests passing).
- **Frontend Production Build:** From `frontend/`, run `npm run build` (Rollup vendor chunks, ~5.0s build).

## Task & Work Tracking (TaskFlow Pro)

All development tasks, audits, bug fixes, and feature progress are tracked in real-time on **TaskFlow Pro**:
- **TaskFlow App**: [https://task.youthnic.shop/](https://task.youthnic.shop/)
- **Integration Guide**: [docs/TASKFLOW_INTEGRATION.md](docs/TASKFLOW_INTEGRATION.md)
- **Agent Rules**: Configured in [GEMINI.md](GEMINI.md) and [AGENTS.md](AGENTS.md) to automatically synchronize all coding sessions.

## Security

- Never commit `.env` or service-account JSON (see `.gitignore`).
- All at-rest marketplace portal passwords use AES-256-GCM encryption with environment keys (`CREDENTIALS_ENCRYPTION_KEY`, `ENCRYPTION_KEY`, or `JWT_SECRET`), strictly prohibiting unkeyed fallbacks in production.
- Unauthenticated access to report, export, and mutation endpoints is rejected with 401.
- Public health endpoints use `publicDatabaseStatus` to isolate internal database connection details (`transport`, `pool`, `lastError`).
- Prefer `VITE_FIREBASE_*` and `ADMIN_SEED_*` env vars over hardcoded seeds.
