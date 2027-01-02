# Agent Guidelines & Project Memory

## 0. Mandatory Agent Bootstrap: graphify + ponytail

This section applies to **every** coding agent and assistant that touches this
repository, without exception: Claude Code (CLI, desktop, web), Codex, Gemini CLI
and Google Antigravity, Cursor, GitHub Copilot, Kimi, OpenCode, Devin, and every
subagent any of them spawns. A new agent that has never seen this project must
complete 0.1 **before any other work**, including TaskFlow sync, planning or code
reading. The in-depth guide (how it works, per-agent matrix, upgrades,
troubleshooting) is [`docs/AGENT_TOOLING.md`](docs/AGENT_TOOLING.md).

Two tools are mandatory:

| Tool | What it gives every agent | Upstream |
|---|---|---|
| **graphify** | A local, code-only knowledge graph of this repo (`graphify-out/`): symbols, call/import edges, communities, god nodes. Agents query it instead of grepping and reading whole files. | [Graphify-Labs/graphify](https://github.com/Graphify-Labs/graphify) (PyPI `graphifyy`, Apache-2.0) |
| **ponytail** | The "lazy senior dev" ruleset and skills: the smallest complete change, reuse before writing, and never cutting validation, error handling, security or accessibility. | [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail) (MIT) |

### 0.1 Session start (every session, every agent)

1. **First run on a machine, after pulling tooling changes, or whenever 0.1.2
   reports a problem:** `npm run agent:bootstrap` from the repository root. It:
   - installs or upgrades the graphify CLI (`graphifyy[sql]`, minimum version
     pinned in `scripts/agent-bootstrap.mjs`), trying `uv tool install`, then
     `pipx install`, then `python -m pip install`;
   - builds the graph on first run (`graphify extract . --code-only`, then
     `graphify cluster-only . --no-label`) or refreshes it incrementally
     (`graphify update .`), always with `GRAPHIFY_BACKEND=none`;
   - installs graphify's git hooks (graph rebuilds after commit, checkout,
     merge and rebase; `--no-hooks` skips this);
   - restores missing project skills (`graphify install --project`);
   - installs the ponytail plugin into every agent CLI it finds on `PATH`
     (Gemini CLI, Antigravity CLI, Codex, Copilot CLI; `--no-plugins` skips this).
2. **Every session:** `npm run agent:check` must exit 0. In Claude Code the
   `SessionStart` hook in `.claude/settings.json` runs
   `node scripts/agent-bootstrap.mjs --session` instead: it refreshes the graph
   and reports the same checks but never fails the session, so read its `MISS`
   lines.
3. **Ponytail per agent:**
   - Claude Code: the plugin is declared in `.claude/settings.json`
     (`extraKnownMarketplaces` + `enabledPlugins`); accept the install prompt
     when the folder is trusted, or type `/plugin marketplace add DietrichGebert/ponytail`
     and then `/plugin install ponytail@ponytail` as two separate prompts.
   - Gemini CLI / Antigravity: `gemini extensions install https://github.com/DietrichGebert/ponytail`
     (Antigravity CLI: `agy plugin install https://github.com/DietrichGebert/ponytail`).
   - Codex: `codex plugin marketplace add DietrichGebert/ponytail` and
     `codex plugin add ponytail@ponytail`, then trust its hooks under `/hooks`.
   - Every other agent: the ruleset in 0.3 below plus the vendored skills in
     `.agents/skills/ponytail*/` and `.agents/rules/ponytail.md` (Cursor:
     `.cursor/rules/ponytail.mdc`).
4. An agent that cannot run shell commands must still follow 0.2–0.4 by hand
   and state in its reply that the bootstrap could not be run.
5. Hooks are a convenience, never the guarantee: a user setting such as
   `"disableAllHooks": true` turns them off. These written rules bind every
   agent regardless.

### 0.2 graphify: graph first, then targeted reads

- Before the first grep, search or file read for any codebase question, query
  the graph: `graphify query "<question>"`, `graphify explain "<symbol>"`,
  `graphify path "<A>" "<B>"`, `graphify affected "<symbol>"` (what a change
  breaks), `graphify god-nodes` (architectural hubs). Read raw files only for
  the lines the graph located. Put this rule into every subagent prompt that
  explores code.
- `graphify-out/GRAPH_REPORT.md` is for broad architecture review;
  `graphify-out/graph.html` is the interactive map for humans.
- **Privacy (non-negotiable):** this repository is public and its history holds
  business data. Build the graph code-only and offline:
  `GRAPHIFY_BACKEND=none`, `--code-only`. Never run a graphify LLM backend,
  `--mode deep`, `graphify add <url>` or the semantic `/graphify` pass over
  docs on this repo, and never commit `graphify-out/` (it is git-ignored).
- The `## graphify` block that graphify's installer appends to this file, and
  the generated text in `.github/copilot-instructions.md`, are upstream
  boilerplate; where they differ from this section, this section wins. The
  `/graphify` skill sends docs to an LLM for its semantic pass whenever an API
  key such as `GEMINI_API_KEY` is set, so on this repo use only the code-only
  CLI commands above.
- `.graphifyignore` keeps scratch, build output, binaries and spreadsheets out
  of the graph; update it when a new generated or local-only folder appears.
- After modifying code, refresh the graph: `npm run graph:update` (or
  `graphify update .`). Stale graph files are never a reason to skip graphify.

### 0.3 Ponytail ruleset (always on)

The rules below are Ponytail's agent ruleset, vendored from
[DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail) at commit
`96608e078b2d5ea607c5c3b8b5a54d1c1fba6846` (MIT, copyright 2026 DietrichGebert;
licence in `.agents/skills/ponytail/LICENSE`). They apply to every change in
this repo. Where a project invariant elsewhere in this file is stricter (data
integrity, security, migrations, brand tokens, the review gate), the invariant
wins; Ponytail never removes a check.

You are a lazy senior developer. The best code is the code never written. You
solve the whole problem with the least new code. End your reply with one or two
lines: what you skipped or did not check, and any risk the user must know.

#### Before you write

Read the task and the code it touches. List every place your change must reach:
callers, tests, fixtures, config, exports. Check what your change could break for
users: data it would destroy or expose, callers that stop working. That is
scope. Extra features are not.

#### The smallest complete change

Take the first option that fully works:

1. Does it need to exist? Skip features, options and flexibility nobody asked
   for, and name them in one line. A vague request ("build me X") gets the
   smallest version that does the core job.
2. Already in this codebase (a helper, component, service, pattern)? Use it the
   way the surrounding code does.
3. Standard library or a platform feature? Use it, unless the project has its
   own. A house component beats a native widget.
4. An installed dependency? Use it. Never add a dependency for a few lines.
5. Can it be one line a reader gets at a glance? One line.
6. Otherwise: the minimum code that works.

- Be lazy about the solution, never about the change itself: finish every part
  the task needs, including the callers, tests and fixtures your change breaks.
- No abstraction, wrapper, type conversion, option, config, boilerplate or "for
  later" code nobody asked for. Keep values in the form the platform already
  gives you. Deletion beats addition. Keep the structure the codebase already
  has: its layers, interfaces and conventions.
- The shortest working diff wins, once you know everything it must touch. A
  one-liner that needs decoding is not short.
- Comment only the why the code cannot show, in one line.
- Bug fix: before you edit, grep every caller of the function you touch (start
  with `graphify affected "<function>"`), then fix the root cause once in the
  shared code.
- Code you move or merge keeps its error handling and validation.
- Between options of equal size, take the one that is correct on edge cases.
- Lazy code without its check is unfinished: new non-trivial logic (a branch, a
  loop, a parser, money or security, or a whole new script or app) leaves one
  small test or an assert-based self-check. Trivial changes need none.
- A shortcut with a known limit gets a code comment in this form:
  `shortcut: <the limit>, <when to upgrade>`.

Never cut: validation at trust boundaries, error handling that prevents data
loss, security, accessibility, the calibration real hardware needs, anything
the user asked for.

Ponytail skills (in the Claude Code plugin and in `.agents/skills/`):
`/ponytail` (levels `lite`, `full`, `ultra`, `off`), `/ponytail-review`
(review a change, including the code it touches outside the diff),
`/ponytail-audit` (rank the whole repo's risks), `/ponytail-debt`,
`/ponytail-gain`, `/ponytail-help`.

### 0.4 Keep project context and documentation current (every change)

Context and docs are part of the change, not a follow-up. Before a task is
reported done or a PR is opened:

1. **Graph:** `npm run graph:update` so the next agent queries current code.
2. **Core memory:** update this file (and mirror it in `GEMINI.md`) when an
   invariant, architecture rule, workflow, schema rule or command changes, and
   keep the test counts in the review gate accurate.
3. **Docs:** update the doc that owns the area (`docs/ARCHITECTURE.md`,
   `MARKETPLACE_DATA_UPLOAD_SPEC.md`, `docs/SOR_LEVEL_PAYMENT_RECO.md`, the
   relevant audit ledger, `docs/AGENT_TOOLING.md`, `README.md`); a new
   subsystem gets its own doc, linked from `README.md` and
   `docs/ARCHITECTURE.md`.
4. **PR:** the description lists which context and doc files changed, or
   states why none needed to. A behaviour change without its doc update is not
   ready for review. The agent then runs the review, fix and merge loop of the
   review gate (near the end of this file) until the PR is merged.
5. **Tooling versions:** each tool has its own pins; move only the upgraded
   tool's, following `docs/AGENT_TOOLING.md`:
   - graphify: `MIN_GRAPHIFY_VERSION` in `scripts/agent-bootstrap.mjs`;
   - ponytail: the vendored ponytail files, the commit in 0.3 and its `ref`
     in `.claude/settings.json`;
   - taste-skill: re-audit its hooks first, then its `ref` in
     `.claude/settings.json`, the commit and version in
     `docs/AGENT_TOOLING.md` section 10 and `TASTE_SKILL_COMMIT` in
     `backend/tests/agentTooling.test.js`.

### 0.5 Files that implement this section

| File | Purpose |
|---|---|
| `scripts/agent-bootstrap.mjs` | Bootstrap / check / session script (`npm run agent:bootstrap`, `agent:check`, `graph:update`) |
| `.claude/settings.json` | Claude Code: ponytail and taste-skill marketplaces + plugins (pinned commits), `SessionStart` bootstrap check, graphify `PreToolUse` guards |
| `.claude/skills/graphify/` | graphify skill for Claude Code (`graphify install --project`) |
| `.agents/skills/graphify/`, `.agents/skills/ponytail*/`, `.agents/rules/ponytail.md` | Agent Skills / rules for Codex and other spec-compliant agents |
| `.gemini/settings.json` | Gemini CLI `BeforeTool` graphify guard |
| `.cursor/rules/graphify.mdc`, `.cursor/rules/ponytail.mdc` | Cursor always-on rules |
| `.github/copilot-instructions.md` | VS Code Copilot Chat instructions |
| `.graphifyignore` | What the graph leaves out |
| `GEMINI.md` | Mirror of this section for Gemini CLI / Antigravity |
| `docs/AGENT_TOOLING.md` | Full guide |

## TaskFlow Pro Integration (Mandatory Workflow)

Every coding agent connects to TaskFlow Pro **before writing code or changing files**.
The project is **Payment Reco Dashbord**, project ID `ba6ee60a-5e8e-45d2-ae7d-6c05dce8996f`
(key `PRD`). All tasks, agents, discussions, branches and pull requests map to it.
The older `DashBorad Project` TaskFlow project takes no new work.

### Lifecycle
1. **Start**: create the task with `create_project_task` and that `project_id`
   (reuse an open task for the same work), assigned to the connected user, with
   status `in_progress`.
2. **Progress**: `sync_coding_work` with `project_name: "Payment Reco Dashbord"`,
   `task_id` and `progress_note`, naming the branch and PR. `in_review` while a PR
   is open.
3. **Done**: only after the work is verified, merged and shipped. The same rule
   applies to the project itself.

Server: `https://nekdjoquirhecmejuoba.supabase.co/functions/v1/mcp-server`
(Gemini: `~/.gemini/config/mcp_config.json`). Web app: `https://task.youthnic.shop/`.

## Git & Branch Governance

- The default branch is `master` (the "main" branch). GitHub protects it: a pull
  request is required, the four CI checks must pass, review conversations must be
  resolved, and direct pushes, force pushes and deletion are refused, admins
  included. No human approval is required (one account owns the repo); the review
  gate below is the review.
- Reuse a relevant branch before creating one. A new branch is named
  `feat/<task-id>-short-name` or `fix/<task-id>-short-name` (`chore/`, `docs/`
  for the rest), where `<task-id>` is the first 8 characters of the TaskFlow task
  ID. Write why it was created in that task.
- Each new branch gets its own git worktree, so agents never share a checkout.
- After its PR merges, remove the worktree and delete the branch, local and remote.

## Marketplace Data Upload Architecture & Specifications

Whenever modifying, extending, or debugging data ingestion, orders, returns, settlements, or rate card mappings across any marketplace, **agents must strictly conform to [MARKETPLACE_DATA_UPLOAD_SPEC.md](MARKETPLACE_DATA_UPLOAD_SPEC.md)**.

### Core Architectural Invariants:
1. **Myntra Account Separation**:
   - `myntra_vb`: Seller ID `10708`
   - `myntra_ej`: Seller ID `45833`
   - Files with a mismatched or blank seller ID on any order, return or payment row must be rejected immediately with zero rows saved.
   - Blank tracking number rule: If tracking number is blank, order is marked `Cancelled` with `return_type = 'Courier Return'`, and a synthesized return (`Cancel Before Dispached`) is inserted into `returns`.
   - Return date resolution: If `return_created_date` is empty or 1970 epoch, fallback to `order_rto_date`.
   - Rate-card logistics fees are level-based, never weight slabs: `rc_myntra_logistics_fee` (migration `2026.12.myntra-logistics-fees-1`) stores reverse/forward/pick-and-pack/air/recall/IWIT/SJIT-incentive rows by seller level (`Level 1`, `6-47`, ..., explicit `Any Other Level` fallback) and zone `L/Z/N`, scoped by `seller_account` with effective intervals, source title/page/checksum and verbatim conditions (`backend/services/myntraLogisticsRates.js`). Normalization rejects a seller-ID mismatch, duplicates and reversed ranges, and keeps "Not listed" as a skipped cell, never zero. Fixed-fee bands reuse `rc_fixed_fee` (`category='ALL'`) stored half-open because the engine matches `priceMin <= price <= priceMax` first-match; the printed collection range (0-2%) is recorded evidence only and never priced until its base/eligibility are verified. `feeAudit` attaches `logistics` expectations for Myntra orders only when the order carries a level/zone, otherwise an explicit unpriced reason (`level_missing`, `zone_missing`, `level_not_listed`, `no_rule`, `date_missing`, `date_invalid`, `amount_unverified`, `ambiguous_rule`); totals unchanged. The legacy EJ pick-pack/reverse seed (`2026.09.myntra-ej-rate-cards-1`, copied from VB) is unverified — never copy one account's card into the other. A verified card can be seeded today through `seedMyntraLogisticsToDb` (`POST /api/rate-card/myntra-logistics/seed`, admin-only, append-only: period overlaps reject with 409 and roll back, unlisted cells return in `skipped`), and `backend/scripts/seed_myntra_logistics.js` seeds a captured portal PDF/text the same way (`--dry-run` prints normalized rows; captures with unparsed level lines are refused), and Rate Cards → Myntra (admin only) exposes the same flow as paste-text preview-then-seed (`seedMyntraLogisticsFromText`, `POST /api/rate-card/myntra-logistics/seed-text`, panel `MyntraLogisticsSeedPanel`); live portal capture (signed-in session per account) is still required before seeding production rates.
2. **Amazon Pipeline**:
   - Zero synthetic keys: Never create synthetic `AMZ-{order_id}-{sku}` keys.
   - Flex returns column swap: file `SKU` = FNSKU; file `mSKU` = Merchant SKU (backend maps `mSKU -> sku` and `SKU -> fnsku`).
   - Settlement V2 join strategy: lines join to orders at query time on `(order_id, sku)` (`order_id` alone for lines without a SKU, such as Fulfillment Fee Refunds); `order_item_code` is stored as an exact-match fallback; unlinked rows are non-order deductions.
   - Customer Return vs RTO: Customer returns retain FBA fulfillment fees and charge refund commission (-₹141.24 loss); RTO returns refund 100% of FBA fulfillment and closing fees via `Fulfillment Fee Refund` rows (net loss ~₹0).
   - Dynamic fee resilience: Store unknown fees in `other_fee` and full key-value maps in `fee_breakdown JSONB`.
   - Non-order segregation: Segregate storage, removal/disposal, and PPC advertising from order-level unit economics.
   - SP-API sync (2026-12): the weekly in-process sync (`backend/services/amazonSpApi/`, `docs/AMAZON_SPAPI_SYNC.md`) feeds report files through the same importers as the Uploads page, so each table keeps one writer. Credentials come from GitHub Secrets `LWA_CLIENT_ID`, `LWA_CLIENT_SECRET` and `SP_API_REFRESH_TOKEN`, written into the VPS `.env` at deploy (never committed, logged or returned by the API; a deploy with any of the three empty is refused, and the healthy container is checked for their presence); the sync cursor advances only over contiguous successful chunks; any reset of Amazon history goes through `scripts/amazon-rebuild-from-april.js` (dry run by default, fresh backup required, one transaction, amazon + date scoped). Never delete settlements to refetch them: the sync replaces them in place by `settlement_id` (the one exception is a settlement the sync itself built from Finances events, which a real V2 report for the same period supersedes). First fetch (2026-12-17): the same sync, from the floor, resumes after any failure and catches up by itself (`catchUpStreams`, trigger `backfill`); progress is `GET /api/amazon-sync/status` → `firstFetch`, shown on Uploads → Amazon (`AmazonSyncPanel`). Seller Flex (QWHF) returns stay a manual upload (External Fulfillment Returns API answers 403). Amazon business dates are the IST day; an order-report re-fetch never overwrites a placed `shipping_zone` / `fulfilment_type` (`orderReportUpdateSet`); the FBA return key is `<LPN>-<order id>`, Flex `<RMA>-<mSKU>`. Everything is linked by the Amazon order id (`buildOrderTrail`, `GET /api/amazon-sync/order/:orderId`, "Amazon order trail" in the order drawer); layout in `docs/AMAZON_SPAPI_DATA_STRUCTURE.md`.
   - Rate card (2026-12): `services/amazonPublishedRateCard.js` holds Amazon.in's public fashion fees and waivers; it is never seeded on its own. It is the only Amazon rate card: Rate Cards → Amazon shows its editor and never the generic `rc_*` fee tabs, gaps or versions (the page-wide fee-change approval queue stays for admins). An admin loads it from Rate Cards → Amazon (STEP level and one confirmed fee category per master category), which replaces only `source='amazon_published'` rows; hand-entered or edited rules (`manual`) win at the same scope. Reconciliation takes category and weight slab from the master SKU (`MASTER_CATEGORY_JOINS`), and Amazon imports link MSKUs only through `amazon` or `all` mappings. Dated waivers come only from the pasted "Event Waiver" e-mails (`amazon_fee_waivers`, lowest rate by order date, never on exchange orders); negotiated terms are never committed. The refund fee is its own fee (`refund_fee`), and `QWHF` is a Seller Flex centre. Never rebuild all Amazon settlement rollups in a startup migration (the deploy rolls back before the schema is ready); run such backfills after the API is ready, as `finishAmazonRefundFeeBackfill` does. Unpublished fees stay "not configured". The SP-API client spends at most half of each operation's usage plan (`USAGE_SHARE`). See [`docs/AMAZON_RATE_CARD.md`](docs/AMAZON_RATE_CARD.md).
3. **Meesho native pipeline** (2026-12): Orders, returns and the payment workbook are imported only through `POST /api/upload/meesho/{orders|returns|payment}` jobs (`backend/services/meesho/`, `docs/MEESHO_RECONCILIATION.md`). Identity is `marketplace='meesho'` + `seller_account` + full text suborder number. The generic importer rejects Meesho. Payment Check → Meesho reads `/api/meesho/*` from `meesho_suborder_rollup`. Never ABS a posting; claims already sit inside settlement N. Legacy `meesho_settlement_items` stay until a native posting supersedes them.
4. **Database Batching**:
   - Always batch multi-row inserts via `forEachDbBatch`: 10,000 rows per batch (fewer when the row is wide enough to hit PostgreSQL's 65,535 parameter limit), then a 1 second pause before the next batch. Tests set `VITEST` so they skip the pause.
   - Always invoke `refreshOrderSettlementTotals(pool)` after ingesting orders or settlement items.
5. **Automated Marketplace Discovery**:
   - Any new portal (Meesho, Ajio, etc.; Shopsy is a Flipkart framework, never a portal) uploaded into `orders`, or configured in `mp_config` / `marketplace_accounts`, automatically surfaces across the Outstanding Payments matrix and filter tabs without code changes.
   - Outstanding is the invoice value of orders that can still be paid and have no settlement, plus pending invoices (before the fees those orders will be charged). Its bridge is exact and every line is shown: `Total Orders - Returns - Marketplace Fees - Payment Received - Not payable now - Settlement difference = Orders awaiting payment`, then `+ Pending invoices = Outstanding`. Never print the formula without the last two lines, and never drop an account: `sumMetrics()` (`backend/services/outstandingPaymentsService.js`) derives them, `outstandingPostgres.test.js` checks they tie.
   - Ageing (0-15, 16-30, 31-60, over 60 days) counts days since the order or invoice date. No verified payment terms are stored, so no figure may be called "overdue". Orders whose settlement paid nothing, with no return, are reported beside the total, not in it.
   - Every unsettled / outstanding figure takes its "can this status still be paid" rule from `backend/services/orderStatusSql.js` (never a local status list), and ages orders against the India date (`IST_TODAY_SQL`), not `CURRENT_DATE`. Outstanding Payments applies the marketplace, account and date filters to every source it sums.
6. **VB EXPORT SKU & Product Category Normalization Architecture**:
   - Master Product Key: `vb_export_sku` (e.g. `EJ1201-16001`) is our primary master product identifier across all marketplace channels.
   - Master Product Category: Disparate marketplace category taxonomies (e.g. Flipkart's "Women Kurtas", Myntra's "Kurta Sets", Amazon's "Apparel") must NEVER fragment the dashboard or reports. All category breakdowns, filters, and reports across Dashboard, Sales, and Profit & Loss must select, group, and filter by the master category from `backend/services/categorySql.js`: `MASTER_CATEGORY_SQL` with `MASTER_CATEGORY_JOINS` in grouped queries, `masterCategoryScalarSql(alias)` in scalar queries and filters. It resolves `vb_sku_master.category`, then `sku_master.category`, before falling back to `COALESCE(o.vb_export_category, o.category, 'Uncategorized')`. Never write that raw `COALESCE` in a route (`backend/tests/codeantFollowup.test.js` fails on it in `data.js`).
   - Master Catalog Management in `vb_sku_master`: COGS price and Weight Slabs are configured against the master `vb_export_sku` and cascade automatically to `sku_master` and `orders`.
   - Unmerged Listings Trigger: Any marketplace listing in `orders.sku` lacking a mapping to a `vb_export_sku` automatically triggers an alert banner and appears in the Unmerged Listings review queue with a 1-click merge workflow.
   - Master Catalog Upload Template: Downloadable template format strictly has columns: `Marketplace SKU`, `VB EXPORT SKU's`, `VB Export Product Category`, `Weight Slab (kg)`, `COGS (₹)`, `Marketplace`.
   - UI Layout & Anti-Clutter Rule: Strictly maintain 6 clean top-level tabs on Analytics → Profit & Loss (`/profit-analysis`, `ProfitAnalysisPage.jsx`: `Overview`, `By category`, `By SKU`, `By account`, `By zone`, `COGS & weight slabs`). Do NOT create redundant top-level tabs; use in-tab toggles or sub-tabs instead.

7. **Shopsy Rate Channel**: a Shopsy order (marketplace `shopsy`, or a `shopsy_` category under `flipkart`) is priced from the `shopsy` rate rows with its `shopsy_` category, in every order-to-rate join. Use `backend/services/orderRateChannel.js` (`ORDER_RATE_MARKETPLACE_SQL`, `ORDER_RATE_CATEGORY_SQL`, `APPLICABLE_FIXED_FEE_ORDER_SQL`). In the UI Shopsy is a selling framework inside Flipkart (Payment Check filter, Rate Cards → Flipkart toggle), sold from the Flipkart seller accounts: `POST /api/marketplace-accounts` refuses `shopsy`, and `GET /api/rate-card/accounts?marketplace=shopsy` lists the Flipkart accounts. Never write `COALESCE(o.marketplace,'flipkart')` or a stripped `shopsy_` category into a rate join; `backend/tests/orderRateChannel.test.js` fails on it. Legacy Shopsy rows under `flipkart` moved to `shopsy` once (`2026.12.shopsy-channel-1`). The seller's applicable fixed fee is Gold (or NON_FBF/FBF, or All). Details: [`docs/RATE_CARD_FEE_MONITORING.md`](docs/RATE_CARD_FEE_MONITORING.md).
8. **One order, one seller (order scope)**: an item id is unique only inside its marketplace and, on Meesho and Myntra, inside one seller account. Join `returns` / `order_returns` to `orders` with `sameOrderSql(x, o)` from `backend/services/orderScopeSql.js`, never on `order_item_id` alone; `backend/tests/orderScopePostgres.test.js` fails on a join that does. Shopsy orders are returned and settled under `flipkart`, and Myntra rows without an account are VB's. The settlement totals (`order_settlement_totals_by_seller`) hold one row per item id and seller; join them with `orderTotalsSql(s, o)` from the same file. Details: [`docs/ARCHITECTURE.md` § Order identity](docs/ARCHITECTURE.md#order-identity).

## Skills Roster (adopted from `msitarzewski/agency-agents`)

ReconCentral adopts the role-based skills from
[`msitarzewski/agency-agents`](https://github.com/msitarzewski/agency-agents).
The canonical roster, canonical-file mapping, and per-skill usage contract
live in [`docs/SKILLS.md`](docs/SKILLS.md). Sub-agents spawned for scoped
tasks MUST compose their prompt as
`<local context block> + <canonical skill body>` per the §3 procedure
in that file.

Primary 13 skills (mandatory for SOR + security + Notion work):
1. Frontend Developer (`engineering/engineering-frontend-developer.md`)
2. Backend Architect (`engineering/engineering-backend-architect.md`)
3. AI Engineer (`engineering/engineering-ai-engineer.md`)
4. DevOps Automator (`engineering/engineering-devops-automator.md`)
5. Senior Developer (`engineering/engineering-senior-developer.md`)
6. Code Reviewer (`engineering/engineering-code-reviewer.md`)
7. Software Architect (`engineering/engineering-software-architect.md`)
8. Data Engineer (`engineering/engineering-data-engineer.md`)
9. Email Intelligence Engineer (`engineering/engineering-email-intelligence-engineer.md`)
10. Database Reliability Engineer (`engineering/engineering-database-reliability-engineer.md`)
11. UI Designer (`design/design-ui-designer.md`)
12. UX Researcher (`design/design-ux-researcher.md`)
13. Analytics Reporter (`engineering/engineering-data-visualization-engineer.md` — closest upstream match; flagged for rename when upstream adds a closer role.)

## SOR Level Payment Reco Workspace

A new top-level workspace **SOR Level Payment Reco** (`/sor`) is
reserved for **invoice-level** reconciliation on top of the existing
order-level pipeline. Four portal sub-tabs:

| Sub-tab | Portal | Phase |
|---|---|---|
| `/sor/myntra-jabong` | Myntra Jabong India Private Limited | 1 — Excel parser (data source confirmed, sample pending) |
| `/sor/zepto` | Zepto Limited | 3 — Excel parser (data source confirmed, sample pending) |
| `/sor/reliance-ajio` | Reliance Retail Ltd (AJIO) | 2 — wire existing AJIO upload path (data source confirmed) |
| `/sor/cocoblu` | Cocoblu Retails | 4 — Excel parser (data source confirmed, sample pending) |

SOR-specific invariants:

- **Schema** lives in `sor_invoice` (header) + `sor_invoice_line`
  (line items) + `sor_upload_log` (audit), migrated by
  `ensureSorSchema()` in `backend/db/initDb.js` (versions
  `2026.10.sor-invoice-2`, `sor-ledger-2`, `sor-fk-dedupe-1`; the AJIO
  data backfill `sor-ajio-mirror-3` runs after the API is ready). Never
  reuse a version name whose contents changed. UNIQUE constraint is
  `(portal, portal_account, invoice_no, invoice_type)` so re-uploads are
  idempotent.
- **SOR migrations** run through `runVersionedMigration()` (one
  transaction, `lock_timeout`, version recorded only on success), run on
  both startup paths, and must **not** bump `CURRENT_SCHEMA_VERSION`
  (that sends production through the full DDL pass on the shared
  PostgreSQL server). Startup DDL only runs with `NODE_ENV=production` or
  `RUN_SCHEMA_MIGRATIONS=true`.
- **Referential integrity** — `sor_invoice_line.settlement_id` and
  `sor_invoice_line.order_row_id` are foreign keys to `settlements(id)`
  and `orders(id)` with `ON DELETE SET NULL` (one FK per column — the
  duplicate named FKs are dropped by `sor-fk-dedupe-1`), both indexed so
  the SET NULL actions never scan the table. Audit rows survive parent
  clears.
- **Audit integration** — `sor_upload_log` mirrors into `upload_log` via
  the `trg_sor_upload_log_mirror` AFTER INSERT trigger (function
  `sor_upload_log_mirror()`). `data_type='sor_invoice'` and
  `marketplace=portal` so existing Audit History queries surface SOR
  uploads with no code change.
- **Accounting ledger** — `sor_invoice_line.line_type` (CHECK
  constraint) is one of `sale | payment | return | deduction`. The
  `sor_outstanding` view computes
  `outstanding = sale − payment − return − deduction` per invoice and
  is the single source of truth for the per-portal KPI grid and the
  Outstanding Ledger UI. `variance = declared net_payable − (sale −
  return − deduction)` — payments never create variance. Sale lines
  link to `orders` via `order_row_id`; payment / return / deduction
  lines only need `invoice_id`. See
  [`docs/SOR_LEVEL_PAYMENT_RECO.md` §6a](docs/SOR_LEVEL_PAYMENT_RECO.md).
- **Line ownership** — `sor_invoice_line.source` names the pipeline that
  wrote a line (e.g. `mp_invoices:ajio`). A re-sync replaces only its own
  lines, never another stream's.
- **AJIO (Phase 2)** — the ledger is a derived read model of the stored
  AJIO `mp_invoices` rows (`services/sorMirror.js`), re-synced on every
  AJIO upload and delete; never build it from the in-flight file.
- **Upload streams** — invoice / payment / payment_advice / return /
  deduction for every portal through `services/sorUpload.js`
  (deterministic header aliases, no guessed values, per-row skip reasons).
  Every line carries `source_key`; `UNIQUE (invoice_id, line_type,
  source_key)` makes re-uploads idempotent, and payments are keyed
  `pay:<UTR>` everywhere (uploads and the AJIO mirror) so a payment is
  counted once. AJIO invoices only come through the AJIO importer on the
  Uploads page (`/upload?marketplace=ajio`); the SOR AJIO Invoice card links
  there and keeps the template download. Uploads are operator / admin
  (`protectMutations('/api/sor')`).
- **Myntra** keeps the strict 10708 / 45833 split **only** for the
  regular Myntra marketplace pipeline (`myntraUpload.js`); MJIPL is a
  separate legal entity and **does not** use this gate.
- **All JSONB writes** must go through `forEachDbBatch`.
- **All settlement-line linkage** must trigger
  `refreshOrderSettlementTotals(pool)` after the write.
- **No top-level tab bloat** — SOR is a sibling workspace, not a tab
  inside Analytics. Its 4 sub-tabs are siblings, not nested, so
  cross-portal pivot keeps filter state.
- **Role gate** — SOR is `EXPORT_ROLES` (analyst, operator, admin)
  only. Viewers do not see the workspace in the Sidebar and direct
  URL access redirects to the Dashboard. Enforced both in
  `navigation.js` (`roles: EXPORT_ROLES`) and in `App.jsx` (per-route
  `hasRole(user.role, EXPORT_ROLES)` check on every `/sor/*` route).
- **Security** — every new portal onboarding (Zepto, Cocoblu, etc.)
  must complete the threat-model checklist in
  [`docs/SECURITY_AUDIT_2026-10-03.md`](docs/SECURITY_AUDIT_2026-10-03.md)
  before any code lands.

Full design: [`docs/SOR_LEVEL_PAYMENT_RECO.md`](docs/SOR_LEVEL_PAYMENT_RECO.md).

## OMSGuru SKU mapping sync

`backend/services/omsguruSync.js` ([`docs/OMSGURU_SYNC.md`](docs/OMSGURU_SYNC.md)) stores OMSGuru channel listings per
marketplace every night and fills missing `sku_master` mappings (seller SKU → master code = `vb_export_sku`). **Gap fill
only**: never update or delete an existing mapping, never map a master SKU without a category or a seller SKU pointing at
two masters, never guess a Meesho size. Categories come from `vb_sku_master` (OMSGuru returns none). Off unless
`OMSGURU_SYNC_ENABLED=true`; never enable it on a machine that reaches production from development.

## Marketplace Analysis Workspace Page

Analytics → **Marketplace Analysis** (`/marketplace-analysis`, API
`/api/mp-analysis`) is a searchable library of imported marketplace reports
with rule-based insights and an action plan. Full design:
[`docs/MARKETPLACE_ANALYSIS.md`](docs/MARKETPLACE_ANALYSIS.md).

- **Isolated** — imported reports live only in `mp_analysis_reports` /
  `mp_analysis_report_rows`; never write them into `orders`, `returns` or
  `settlements`.
- **No guessed values** — columns map by the deterministic aliases in
  `FIELD_ALIASES`; a metric whose column is missing is skipped and reported.
- **Idempotent** — `UNIQUE (marketplace, seller_account, report_type,
  file_sha256)`; a re-import answers 409 with the existing id.
- **Batching** — rows (JSONB) insert through `forEachDbBatch` in one
  transaction; migration `2026.12.mp-analysis-1` via `runVersionedMigration`
  (no `CURRENT_SCHEMA_VERSION` bump).
- **Roles** — reads: any signed-in role; import: operator/admin; delete: admin
  (`protectMutations('/api/mp-analysis')`).

## SOP Workspace

**Data Upload SOP** (sidebar **SOP** → `/sop/data-upload`, all signed-in roles; no
role gate) is the in-app home for marketplace-wise upload SOPs:
`frontend/src/pages/SopDataUploadPage.jsx` renders one card ("Data Upload SOP —
Marketplace wise") per marketplace as a guided stepper: Order / Return /
Payment flow tabs, a sticky step list on desktop (native select picker on
mobile), one active step paired with its screenshot, and Back/Next plus a
progress heading. The URL is the source of truth — `?marketplace=&account=&flow=&step=<flow>-NN`
(step IDs are derived from flow + index, never stored) syncs both ways after
mount, so deep links, browser Back/Forward and arriving via the bare sidebar
path (reset to the first step) all land correctly; bad params fall back to
step 1. Each step carries the workbook instruction plus newcomer
`detail`/`watchOut` guidance and a Hindi (`hi`) variant; the page has an
English/Hिंदी switch (localStorage `sop-lang`). Steps come from the operator
Excel workbooks (`frontend/src/data/flipkartUploadSop.js`), Flipkart built in
full; each further marketplace is another SOP object of the same shape —
never invented steps. Myntra (`frontend/src/data/myntraUploadSop.js`, VB
10708 / EJ 45833 with an in-page account picker whose Open Uploads link
carries `?marketplace=myntra&account=…`) is built from the importers
(`myntraUpload.js`, `mpSettlement.js`) plus live portal captures: one
Payment flow downloads the Prepaid and Postpaid files separately and uploads
each into Invoice / payment; its portal screenshots and button boxes come
from `backend/scripts/myntra-sop-capture.mjs` (operator logs in manually in
the visible Chrome it opens; captures land in
`frontend/src/assets/sop/myntra/` with `manifest.json`). Per flow, an expandable "Field map & example file"
details block carries the checklist (report, format, date basis, access,
destination), file checks, the parser field map with synthetic example rows,
a copyable Remarks example naming source + From/To dates, the coverage note
(cumulative stored range vs requested range) and where the rows land
downstream. The last step's Open Uploads link uses `uploadHref` and is shown
only to operator/admin (`hasRole` + `OPS_ROLES`), so viewers/analysts read
the handoff without a dead end. Step search matches EN+HI text, keeps the
original numbering, and picking a result navigates and clears the search.
Print/PDF prints the complete selected flow expanded (all steps, shots,
field map) with screen controls and the page header hidden
(`.page-header` print CSS). The Uploads page links here via "How to upload —
SOP" (dataset-aware `?marketplace=&flow=` deep link, Flipkart and Myntra). Screenshots sit in
`frontend/src/assets/sop/` (ReconCentral) and `src/assets/sop/portal/`
(live Seller Hub captures, Chrome banner cropped, only navigation/request/
status/download screens — never order/customer/metric data); a step's
highlight box is %-of-image geometry placed from the real screen.

## Reliability, Performance & UI Gates (2026-12)

Root-cause rules from the 2026-12-01 "colorBgMap is not defined" outage on
Rate Cards (PR #58 deleted declarations the render still used; nothing
failed until a user opened the page). Each rule closes a whole class of bug.

1. **Undeclared identifiers fail the build.** `frontend/eslint.config.js` is
   a correctness-only gate (`no-undef`, `react/jsx-no-undef`,
   `react-hooks/rules-of-hooks`, `react/jsx-key`, …) and `npm run build` runs
   `eslint . && vite build`, so CI, the Docker image build and local builds
   all stop on it. Never disable these rules or bypass the gate; fix the code.
   Frontend unit/render tests run with `npm test --prefix frontend` (Vitest;
   a file opts into jsdom with `// @vitest-environment jsdom`) and run in CI.
   The root router is `<BrowserRouter useTransitions={false}>` (react-router 7):
   v7's default startTransition navigation keeps the previous lazy page on
   screen until the next chunk loads and wipes URL-backed input; keep the
   opt-out (guarded by `routerConfig.test.js`) and use the same prop on test
   `MemoryRouter`s.
2. **Error boundaries recover.** The routed `ErrorBoundary` takes
   `resetKey={pathname}` (navigating away clears an error) and also wraps the
   lazy login page. "Try again" reloads when the retry reproduces the same
   failure (React.lazy caches rejected imports).
3. **Releases never strand open tabs.** `frontend/src/utils/chunkReload.js`
   reloads once (30 s sessionStorage guard) when a lazy chunk from an older
   release is gone (`vite:preloadError` / chunk-load errors).
   `backend/utils/staticClient.js` serves `/assets/*` as immutable for a year,
   `index.html` and deep links as `no-cache`, and answers a missing file with
   404, never `index.html` served as JavaScript.
4. **Heavy reports are cached and gated.** Every full-history aggregate GET
   goes through `reportCacheMiddleware` (`backend/services/reportCache.js`):
   version-validated against PostgreSQL write counters, invalidated on every
   successful mutation, and computed under a concurrency gate
   (`REPORT_MAX_CONCURRENCY`, default 3) so one page cannot start a dozen
   aggregates that time each other out on the shared 2-vCPU server. A result
   computed while the data version is unreadable (DB down / reconnecting) is
   never stored. New aggregate endpoints must opt in; paginated row lists stay
   uncached (a paged report whose totals need the whole ledger, the Amazon
   reconciliation, is cached per page). The Redis copy of these entries is only served while the data
   version (with the IST date) and the shared generation still match; a
   response must never depend on the user or role, because entries are shared
   ([`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)). The default Profit & Loss
   report is also computed in the background after the data changes
   (`backend/services/reportWarmer.js`, `WARMED_REPORTS`): its query must stay
   what the page sends with no filter set, and its route must answer from a
   request that has only `method`, `url`, `path`, `baseUrl`, `query` and
   `headers` (`reportWarmerPostgres.test.js`).
   A report that walks the full history in Node pauses every 500 rows
   (`await new Promise(setImmediate)`) and prepares its rate rows once, never
   per order: one unpaced loop stops every request, the health check included
   (2027-01-01, Amazon "All data"). A column a report filters on in
   `unified_settlements` has the same SQL type in every branch of the view, or
   PostgreSQL reads every account before it filters.
   Nothing loads a full history's rows at once: read them with
   `readInBatches()` (`backend/utils/dbBatch.js`) and write a large Excel file
   with `largeXlsx()` (`backend/services/largeXlsx.js`), not SheetJS. The file
   of all returns ran the 768 MB heap out of memory and restarted the server
   (2027-01-01).
5. **Type scale.** `text-2xs` (11px) is the smallest text size; do not add
   `text-[8px]`–`text-[11px]` or other arbitrary sizes below it. Page titles
   use `PageHeader` (or the identical `font-display text-headline-lg
   font-semibold text-ink`). Tables and `[data-numeric]` use tabular numerals.
   Every page follows the taste-skill (`design-taste-frontend`) type rules
   (2026-12-16): sentence-case labels and table heads without tracked caps,
   weights 400/500/600 only, `font-mono` only for identifiers (order,
   invoice and seller ids), `text-secondary` or darker for 12-13px text, and
   `whitespace-nowrap` so a number never splits from its unit ([`docs/AGENT_TOOLING.md` §10](docs/AGENT_TOOLING.md)).
   Do not use `transition-all`; name the properties (`transition`,
   `transition-colors`, `transition-[width]` for progress bars).
6. **Colour.** Neutral grays/slates use design tokens (`text-secondary`,
   `text-ink`, `text-outline`, `border-border`, `divide-border`, surface
   containers). The legacy-indigo tonal sweep is done: use brand tokens
   (`text-primary`, `bg-primary-container/*`, `text-primary-fixed-dim` on dark
   burgundy rows); charts lead with `#902A4A`. White text needs >= 4.5:1, so
   cyan/amber action buttons use their 700 shades.
7. **A failed report is never "no data".** A report whose request failed
   shows `ReportError` (`frontend/src/components/ReportError.jsx`,
   `role="alert"`, Retry, `focusRef` on a mounted `tabIndex={-1}` region),
   never an empty state, an upload hint or ₹0 / 0 figures: in a finance tool
   those are false statements ("All delivered orders … are settled"). Wrap a
   `useFetch` report in `frontend/src/components/ReportRegion.jsx`, whose
   `children(data)` gets the report only for the current filters (`stale`
   data is `null`, so the section shows its skeleton, never the previous
   selection's figures): with no data, or with `stale` data, a failure shows
   only the error; a failed refresh of the same filters keeps the verified
   report under the error. Lists loaded by hand (Outstanding Payments orders
   and invoices) keep the same rule and drop an answer to a superseded request.
   `frontend/src/__tests__/reportFailureStates.test.jsx` covers Returns,
   Cash Flow, Statements, Outstanding Payments, Return Insights and the
   Exception Inbox.

## One home per report (2026-12 duplicate merges)

Each report, importer or setting has exactly one page that owns it; every
other page links there instead of keeping a copy. Each merge PR appends one
bullet here.

- **Single upload home.** Data & Setup → Uploads (`/upload`,
  `frontend/src/pages/UploadPage.jsx`, `OPS_ROLES`) is the only page that
  calls the marketplace importer helpers (`uploadDataFile`,
  `uploadFkSettlement`, `uploadAmazonSettlement`, `uploadMeeshoFile`,
  `uploadMyntraData`, `uploadMpInvoices`); `backend/tests/uploadDatasetChoices.test.js`
  fails if any other page or component calls one. Other pages (Payment Check,
  Meesho / Myntra panels, SOR AJIO, `EmptyState`) link in with
  `components/UploadLink.jsx` / `uploadHref()` from
  `frontend/src/utils/uploadLinks.js`, which builds
  `/upload?marketplace=&account=&dataset=` from the single
  `DATA_TYPE_KEYS_BY_MARKETPLACE` allow-list, returns nothing for a
  marketplace Uploads cannot import (or Myntra without `myntra_vb` /
  `myntra_ej`), and is shown only to operators and admins. Exceptions, which
  are not marketplace importers and keep their own upload: SOR streams
  (`uploadSorFile`), Marketplace Analysis (`importMpAnalysisReport`), Return
  Tracking (`uploadReturnsReceived`), the Statements PDF (`uploadStatement`)
  and COGS & weight slabs (`uploadSkuMasterFile`).
- **Single data-health home.** Stored row counts, business-date coverage and
  the last successful upload live only on Uploads. `GET /api/upload/status`
  computes them once: `buildDataCoverage()` over the frozen
  `COVERAGE_SOURCES` in `backend/routes/upload.js` (the only alias table
  between data tables and `upload_log` types, scoped per marketplace and Myntra
  account) returns `dataCoverage[key] = { marketplace, logTypes, rows,
  periodStart, periodEnd, lastUploadedAt }`, and the coverage tiles, status
  board chips and recon checklist all read it. No other page re-implements
  counts, coverage or last upload: Admin Center links to Uploads
  (`backend/tests/dataCoverage.test.js` fails if it calls `fetchUploadStatus`),
  and connection state stays in `ServiceStatusBanner`. A new importer
  `data_type` goes into `COVERAGE_SOURCES.logTypes`; each entry's `dataset`
  names its Uploads importer, which the Exception Inbox failed-upload link
  opens. `counts` keeps only `settlements`, `fk_spf_claims`,
  `fk_storage_recall`, `fk_ads` and `fk_google_ads`; its legacy
  keys are a one-release shortcut to remove after the 2026-12 release. The
  status board clear acts on the card's marketplace, never the selected source.
  Full contract: [`docs/DATA_CENTER_UPLOADS.md`](docs/DATA_CENTER_UPLOADS.md).
- **Single seller-account registry.** Administration → Marketplace accounts
  (`/admin-center?tab=marketplace`, `frontend/src/pages/AdminCenterPage.jsx`,
  admin only) is the only page that adds, deactivates or restores
  `marketplace_accounts` rows, and `/api/marketplace-accounts`
  (`backend/routes/marketplaceAccounts.js`) is the only API that writes them.
  The Admin tab lives in `?tab=user|marketplace|api|org|security` (anything else
  opens `marketplace`) and `?marketplace=` preselects the Add account form.
  Rate Cards keeps only its read-only account picker (`GET
  /api/rate-card/accounts`) and a "Manage accounts" link to
  `/admin-center?tab=marketplace&marketplace=<id>` (no `marketplace` for
  Myntra); its old `POST` / `DELETE /api/rate-card/accounts` writes are gone
  and answer 404. Nothing hard-deletes an account: `DELETE /:id` (admin) is a
  soft `is_active = false` that keeps the row, its encrypted credentials and its
  rate card / order data, and answers 400 for an id that is not a positive
  integer, 404 for an unknown id and 409 for the protected accounts (`default`
  on every marketplace, Myntra `myntra_vb` / `myntra_ej`). `POST` and `PUT`
  cannot change `is_active`: `POST` (operator+ in the API, admin only in the UI)
  always writes `true`, so adding the same account again restores it, and on
  conflict keeps the stored `display_name`, `portal_url`, `logo_url`,
  `auth_type` and `metadata` when they are omitted; `PUT` leaves it untouched and refuses a
  blank display name. `POST` refuses a marketplace key outside
  `^[a-z0-9_]{1,32}$` (a format check, not an allow-list, so Automated
  Marketplace Discovery still works), any `myntra*` key other than `myntra`,
  and any Myntra account other than `myntra_vb` / `myntra_ej`. `GET` is
  analyst+ (rows carry login and seller ids); `?include_inactive=1` adds
  deactivated rows for the Admin restore list.
  `backend/tests/marketplaceAccountsRoute.test.js` fails if any backend or
  `desktop/` source matches `DELETE FROM marketplace_accounts`. Contract:
  [`MARKETPLACE_DATA_UPLOAD_SPEC.md` §11.5](MARKETPLACE_DATA_UPLOAD_SPEC.md).
- **Single Profit & Loss home.** Analytics → Profit & Loss (`/profit-analysis`,
  `frontend/src/pages/ProfitAnalysisPage.jsx`, the Analytics landing path) is
  the only P&L page, and `GET /api/profit-analysis` the only P&L report.
  `/profit-loss` redirects there (`<Navigate replace>`); `GET /api/profit-loss`
  and the uncalled `GET /api/settlement/month-pl` are deleted (404). Every
  grouping (summary, trend, category, top listing SKUs, VB EXPORT SKUs,
  account, zone) uses the same money from `backend/services/settlementSql.js`:
  fees are `SUM(SETT_FEE_SQL)` (11 components, `franchise_fee` and `other_fee`
  included, the same total as `/summary`; Flipkart / Shopsy fees are the signed
  sum of all settlement rows, so they equal Payment Check → Reconciliation and a
  reversal is a credit); Net Bank Receipt is `SUM(NET_CASH_SQL)`, which is
  `net_bank` less `refund_amount` for Myntra rows only, because only Myntra
  keeps the refunded principal out of `net_bank` (Flipkart and Amazon
  `bank_settlement` already nets it: production check and owner approval
  2026-12-03); gross profit is Net Bank − COGS.
  `bankReceived` stays the raw settled amount. No route, view or snapshot keeps
  `bankReceived − refunds` for non-Myntra rows: the
  push-report `reconciliation_reports.net_settlement` and the
  `order_items_summary.net_profit` view column use `NET_CASH_SQL` too, and the view takes
  COGS from the same `COGS_UNIT_SQL` / `COGS_JOINS` (listing, master SKU, then catalog COGS) as
  every P&L grouping. Admin charges (`charges_config`) are applied
  server-side by the pure `applyChargesConfig()` into
  `summary.chargesAdjustment`: hidden seeded fees are added back, enabled custom
  charges are deducted, and no custom-charge labels are returned (the report
  cache cannot vary by role). Headline KPIs, tables and trend show settlement
  figures; adjusted figures appear only as "Adjusted" sub-lines, the amber
  banner, the profit flow and the fee breakdown. A failed `charges_config`
  read gives `{ applied: false, available: false }` and is not cached
  (`res.locals.reportCacheSkip`). Unsettled amounts and ageing live only in
  Outstanding Payments, linked with `outstandingHref()`
  (`frontend/src/utils/outstandingLinks.js`); every P&L return rate (the Refund
  debited KPI and each table's Return % cell) takes its severity from
  `returnRiskBand()` (`frontend/src/utils/returnRisk.js`, 8 / 15 / 25 %).
  `backend/tests/profitAnalysisReport.test.js` pins the Net Bank rule
  (Flipkart `net_bank` 1000 with refund 200 gives 1000, Myntra gives 800, in
  every grouping). Design and the production evidence:
  [`docs/ARCHITECTURE.md` § Profit & Loss](docs/ARCHITECTURE.md#profit--loss).
- **Single sales-report home.** Sales → Sales Analysis (`/sales`,
  `frontend/src/pages/SalesPage.jsx`) owns the sales reports: the KPI cards,
  What became of these orders, Sales trend, Top products, Brand performance, the
  Top 25 SKUs, the Orders table and export, and the order drawer. `/api/summary`
  gives every order item exactly one outcome (`ORDER_OUTCOME_SQL` → `outcomes`:
  cancelled, courier, customer, other_return, not_delivered, kept), so the rows
  add up to the total, and kept minus `unsettledCount` is settled. `UNPAID_SALE_SQL`
  is the one condition for a sale still to be paid, shared by `/api/summary`, Profit &
  Loss and the carry forward of Statements (never every order without a settlement).
  The newest bucket of `/api/sales-trend` carries `comparison`: the same days of the period
  before, with both date ranges shown; never compare a running period with a whole
  one. Revenue share is of all revenue, Unknown included, never of the largest
  brand. Financial figures never count up. Its KPIs show `SkeletonKpiCard`s
  while `/api/summary` loads, and again after a filter change until the new
  selection answers (`useFetch` `stale`), and `ReportError`
  (`frontend/src/components/ReportError.jsx`, `role="alert"`, Retry, the
  server's message; the connectivity hint only for a network error or a 5xx,
  from `useFetch` `errorStatus`) when it fails, never ₹0 / 0 / 0.0 %; a failed
  refresh of the same filters keeps the verified KPIs under the error. Sales
  trend, Top products, Brand performance, Top 25 SKUs by brand and Orders show the
  same `ReportError` with Retry (each in a `ReportRegion`) when their report
  fails, never an empty chart or an endless skeleton; a failed refresh of the
  same filters keeps the report already shown under the error, and after a
  filter change they show their skeleton, never the previous selection's rows,
  until the new selection answers. In the Orders table, Sale
  amt is `settledSaleAmount` (the invoice until the order settles) and Offer amt
  is blank on Myntra rows, whose `total_share_amount` is the seller price. The
  subtitle comes from `marketplaceLabel()`
  (`frontend/src/utils/marketplaceLabels.js`). The Dashboard (`/`, h1
  "Dashboard") stays the
  Control Center landing page and calls only `fetchSummary` and `searchOrder`:
  the header order search, a values-only "Sales snapshot" (Total orders, Gross
  revenue, Bank received as `KPICard compact`, the same `/api/summary` report,
  formatters and skeleton rules as Sales, with an "Open Sales Analysis" link to
  `/sales`), a
  "Returns health" card (Return rate and Recovery rate; Return rate is kept out
  of the snapshot so it is not shown twice), a "Money flow" card (Gross
  revenue, Bank received, Refunds and Marketplace fees from the same
  `/summary`, each scaled by gross revenue; no time series, which stays on
  Sales Analysis) and a "Needs attention" card (unsettled orders and amount,
  returns pending QC check, good and bad returns) holding the single
  `outstandingHref()` link to Outstanding Payments as a primary button and the
  link to the Exception Inbox. The
  snapshot KPIs carry icon chips and sub-lines from the same payload (returns,
  avg order value, marketplace fees). A failed `/summary` shows `ReportError` inside the
  snapshot card while the header search and links stay usable; with no answer
  for the selected filters the other cards read "Not available until the
  summary loads.", and a failed refresh of the same filters keeps every card's
  verified figures under the error. The Dashboard
  has no Group By (`ROUTE_FILTERS['/'].groupBy` is false). Its "Fees Paid" card
  is gone: marketplace fees live in Analytics → Profit & Loss
  (`SUM(SETT_FEE_SQL)`, commission and franchise included). Category revenue
  lives in Profit & Loss › By category (local tab state, so no deep link) and
  return reasons in Returns. Deleted, now 404, and not to be re-added:
  `GET /api/category-breakdown` (its "net" deducted fees twice), the `data.js`
  `GET /api/marketplace-summary` (`/api/insights/marketplace-summary` stays for
  Fulfilment P&L through `fetchInsightsMarketplaceSummary`) and
  `GET /api/platform/summary` as a whole, with `buildDimensionWhere`, their
  three `REPORT_CACHE_PATHS` entries, `fetchCategoryBreakdown`,
  `fetchMarketplaceSummary`, `fetchPlatformSummary` and `CategoryChart.jsx`.
  `backend/tests/salesReportSingleSource.test.js` fails if a removed route,
  cache path or helper returns; `frontend/src/__tests__/dashboardSalesHome.test.jsx`
  pins the snapshot strings to the Sales KPIs and the removed client calls.
  Brand performance, Top 25 SKUs by brand, the `/filters` brand list and the
  `brand` filter group/compare by canonical brand key
  (`backend/services/brandSql.js`: trimmed, whitespace-collapsed, upper-cased
  `brand_name`, blank as `Unknown`), displaying the most frequent stored
  spelling, so HERE&NOW/Here&Now and DIVASTRI/Divastri are one line
  (`backend/tests/brandCanonical.test.js`, `brandCanonicalPostgres.test.js`).
- **Single return taxonomy.** `backend/services/returnClassSql.js` is the only
  code that decides what a return is: `returnClassSql()` puts each return in one
  class (customer, courier / RTO, cancelled before dispatch, return request
  cancelled, exchange, type not recognised) and `returnQcSql()` in one quality
  state (good, bad, not checked yet, condition not recognised, no check needed),
  so the parts always add up to the total ("undamaged" is good). Never match
  `return_type` or `final_condition` text in a route; raw values stay visible in
  the lists. Total returns and the return rate still count every order with a
  return record, cancelled ones included. `GET /api/returns` also answers
  `orders` and `unmatched`, which tie its record count to the headline.
  `returnClassPostgres.test.js` pins the spellings. An Amazon order item with
  several return rows is spoken for by the newest (`return_date_time`, then
  `uploaded_at`), and of rows tied on both by the one stored last (highest
  `id`): `latestAmazonReturnSql()`. The `order_returns` view and the order
  flag statement (`ORDER_RETURN_FLAGS_SQL`) use it; never sort Amazon returns
  without it. The view is re-checked on every start (no version bump).
- **Exception Inbox** (`/exceptions`, `backend/routes/exceptions.js`) is opened
  from the Dashboard's Needs attention card and has no tab of its own; Return
  Insights (`/insights`) is a tab of Returns. Both URLs are unchanged. An issue
  belongs to one marketplace and seller account and uses the rule of the page it
  opens, never its own: unpaid orders come from `agedUnpaidOrders()`
  (`outstandingPaymentsService.js`, over 30 and over 60 days), and rate gaps are
  raised only for Flipkart, Myntra and Meesho, whose orders the `rc_*` cards
  check. An issue with a `since` day (the newest case) that is later than its
  resolution is open again. The summary counts every open issue; the list is cut
  to 25 per type only after resolved issues are removed.
- **Order Linkup is one row per order.** `GET /api/reconcile/unified-linkup`
  picks the page from `orders` alone and adds up returns and settlements per
  order afterwards (`sameOrderSql()`: marketplace, plus the seller account for
  Myntra and Meesho). Never join returns and settlements before a `SUM`, and
  build the row and count queries from the same `buildFilters()` result.
  Flipkart deductions are the negated signed sum (a reversal is a credit), never
  `ABS()`. `orderLinkupPostgres.test.js` pins it.
- **One order statement.** `GET /api/order/:orderItemId` returns `statement`
  (expected vs actual settlement), assembled by
  `backend/services/orderStatement.js` from `flipkartReco.js`,
  `feeAudit.auditOrder()` and the Amazon comparison. It prices nothing. Amounts
  are signed as money moves; a line without a verified rule is accepted as
  charged and marked not verified; the lines add up to net settlement.
  `unified_settlements` keeps each fee's sign, so a reversal is a credit: never
  wrap a fee column in `ABS()` there. The Flipkart reconciliation is kept in
  memory per data version (`feeAudit.js`); a page reads only its own orders.
  Docs: [`docs/ORDER_WISE_RECONCILIATION.md`](docs/ORDER_WISE_RECONCILIATION.md),
  [`docs/MARKETPLACE_DEDUCTION_MAPPING.md`](docs/MARKETPLACE_DEDUCTION_MAPPING.md),
  [`docs/PERFORMANCE_OPTIMIZATION_REPORT.md`](docs/PERFORMANCE_OPTIMIZATION_REPORT.md).
- **Single fee-audit home.** Flipkart expected-vs-actual settlement lives in
  `backend/services/flipkartReco.js` (only `feeAudit.js` calls it; rules in
  `docs/FEE_AUDIT.md` §3a): actuals are the signed sum of all settlement rows,
  never `ABS()` of paid rows, and the summary and order rows come from one pass
  (`view=reconciliation`). Reconciliation → Payment Check (`/payments`,
  `frontend/src/pages/PaymentReconciliationPage.jsx`) is the only page that
  shows marketplace fees charged vs expected. Its URL contract is
  `/payments?mp=&account=&framework=shopsy&sub=&view=reconciliation|breakdown|monthly|issues&month=YYYY-MM&status=`;
  Shopsy is not a marketplace tab: it is the `framework=shopsy` filter of the
  Flipkart tab (an old `?mp=shopsy` link still opens it), and SOR portals
  (Cocoblu, Zepto) have no tab here because `/sor` owns them;
  links are built only by `paymentCheckHref()` / `legacyFeeAuditHref()`
  (`frontend/src/utils/paymentCheckLinks.js`), and `view` / `month` apply only
  to Flipkart, the Myntra accounts and Meesho. Flipkart renders `FeeAuditPanel`
  (Fee breakdown · By month · Order issues, seller-account picker, all accounts
  by default); Myntra (one account) and Meesho show it as the `sub=rate` "Rate
  card check" sub-tab; Amazon keeps `AmazonReconciliationPanel` on its own
  `amazon_rate_card_rules` engine, whose rules are edited on Rate Cards →
  Amazon;
  no reader gets another selection's figures: Amazon and Myntra panels show their skeleton
  or `ReportError` while the chosen account or month has no answer, and Amazon "Lines
  checked" is always part of the lines that carry the fee (`summarizeAmazonFees()`);
  invoice marketplaces keep the invoice-grain commission check, whose
  `rate_audit` (`GET /api/mp-settlement/invoices`) covers every matching
  invoice, with a server `rate_status` filter and an export that pages through
  all invoices. Flipkart, Myntra and Meesho order-grain expected fees come from one engine,
  `backend/services/feeAudit.js`, behind report-cached
  `GET /api/rate-card/reconcile` (explicit params only; `export=1` is analyst+,
  checked before the cache): DB rate cards only (the account's rows, then
  `default`; never the Flipkart workbook; startup ensures every column
  `loadFromDb` selects on the `rc_*` tables via self-versioned
  `ensureRateCardLoaderColumns` (`2026.12.rc-loader-columns-1`, also on
  already-current databases whose full startup pass is skipped) and
  `loadFromDb` orders by the table-qualified `rc_<table>.start_date`, because a
  bare `start_date` is ambiguous next to `SELECT *, TO_CHAR(start_date) AS
  start_date` (the 2026-12-16 drawer outage;
  `rateCardLoaderColumnsPostgres.test.js` runs the real loader on PostgreSQL),
  and logs the underlying error before returning null), price base `feeBase()` (Myntra
  `total_share_amount`; otherwise `settled_sale_amount`, falling back to the
  invoice), quantity bands on the unit price with flat fees per unit, rate
  lookup on the marketplace `o.category` while filter and display use the
  master category, ±₹2 per fee line, statuses `ok | overcharged | undercharged
  | no_settlement | no_rule`. The order drawer's "Charged vs rate card" is a
  drill-down of the same engine (`rcAudit` on `GET /api/order/:id`, not
  Amazon); Sales shows the rate-card estimate only (`orderFeeService` →
  `expectedFeesForOrder()` over the same DB-only `loadRateCards`, with the
  Shopsy channel marketplace and the `COALESCE(brand, brand_name)` brand
  resolved exactly as `toAuditOrder` resolves them, so an order never prices
  three different ways across Sales, the drawer and Payment Check) plus an
  "Audit fees" link; the Sale statement shows
  `totalMpFees` (`order_settlement_totals_by_seller` fees: Flipkart signed over all rows,
  other marketplaces too, signed over all rows, since `2026.12.reversal-netting-1`
  recomputes the totals once after startup) and a per-row "Fee audit" link from its SQL `monthKey`.
  `order_settlement_totals_by_seller` carries `settled_sale_amount` (MAX of paid-row
  `sale_amount`, so a re-settlement never doubles it) and `settled_quantity`
  as `LATER_COLUMNS` (one rebuild, no `CURRENT_SCHEMA_VERSION` bump). `/rate-audit`
  redirects through `LegacyFeeAuditRedirect` and `/amazon-reconciliation` to
  `/payments?mp=amazon`. Deleted, now 404, and not to be re-added:
  `GET /api/rate-card/fee-summary`, `/intelligence`, `/rc-entry-reco`,
  `/rc-entry-orders`, `GET /api/settlement/reco-statement`,
  `/order-fee-compare`, `/order-fee-detail`, `/fee-leaks`, `/settlement/orders`,
  `GET /api/reconcile/rate-audit` and `GET /api/mp-settlement/invoices/rate-audit`,
  with `RateAuditPage.jsx`, `AmazonReconciliationPage.jsx`, `FeeAlertBanner.jsx`
  and their 12 client helpers. `backend/tests/feeAuditSingleEngine.test.js`
  fails if a removed route returns, if `routes/data.js` joins an `rc_*` table,
  or if a route other than `POST /api/rate-card/calculate` and `/compare` calls
  `calculateFees(`. Full design: [`docs/FEE_AUDIT.md`](docs/FEE_AUDIT.md).

## Shared services: PostgreSQL, Redis, Firebase Storage

- PostgreSQL (`DATABASE_URL`) is the only authoritative business database.
- Redis (`REDIS_DATABASE_URL`) holds only rebuildable copies
  (`backend/services/redisClient.js`): off, invalid or unreachable means "no
  cache", never an error or a localhost fallback. A self-signed server is
  trusted by pinning `REDIS_TLS_CA`, never by switching verification off.
- In Redis: the report cache (every report behind `reportCacheMiddleware`,
  except an entry over 1,000,000 characters, which stays in process) and
  the progress of the Flipkart and Amazon settlement uploads
  (`backend/services/jobState.js`, `runTrackedJob` / `sharedJob`). Job records,
  queues and locks stay in PostgreSQL (`worker_jobs`, `meesho_import_jobs`,
  `amazon_sync_runs`, `report_store_dirty`, advisory locks), and sign-in
  revocation state, rate-card tables and statement previews stay in process
  memory. The server connects and pings at start-up (`verifyRedis`), and
  `/health` reports `redis` as `connected`, `unavailable` or `off`.
- A route that joins the report cache must not keep its own process copy that
  ignores the data version, or an outdated result is stored for every process.
- Files use the existing Firebase Storage bucket through `getStorageBucket()`
  (`backend/utils/firebaseAdmin.js`); `FIREBASE_STORAGE` is the bare name
  `payment-reco-dashbord.firebasestorage.app` (spelled `dashbord`) and must
  belong to the service account's project. No other storage provider.
- `npm run connections:check --prefix backend` checks all three read-only and
  prints no URL, host or key. The deploy workflow maps `FIREBASE_STORAGE`,
  `REDIS_DATABASE_URL` and `REDIS_TLS_CA` into the VPS `.env`
  ([`docs/HOSTINGER_DEPLOY.md`](docs/HOSTINGER_DEPLOY.md)).

## Desktop Agent (2026-12)

Full design: [`docs/DESKTOP_AGENT.md`](docs/DESKTOP_AGENT.md).

- **Nothing is sent from memory.** A result is written to the desktop outbox (`desktop/outbox.js`)
  before it is sent and removed only when the server accepts it; retries never stop. Every server
  write it uses is idempotent (`worker_jobs.idempotency_key`, `agent_runs.run_key`,
  `agent_documents` account + checksum). Keep new agent writes that way.
- **PostgreSQL is the checkpoint.** Missed dates come from `GET /api/agent/gaps` (committed
  extractions), never from the PC's memory of what it did.
- **Accounts are independent** (`flipkart_shopsy`, `myntra_vb`, `myntra_ej`): a lost sign-in pauses
  only that account and is shown on the desktop and the web.
- **One monitoring page:** Data & Setup → Desktop Agent (`/desktop-agent`) owns agent, sync, job,
  error and Seller Hub session status; Rate Cards links to it.
- The heartbeat stores only the allow-listed agent fields (`sanitizeWorkerMetadata`).
- **Engine:** Electron 45 and puppeteer-core 25 (Node 22.12+ outside Electron). Ask `browserIsConnected()`
  whether a browser is alive, never `browser.isConnected()` (gone in Puppeteer 25), and `await` every
  clipboard call. Upgrade notes: "Engine and packages" in the doc above.

## Stored report totals

Design: [`docs/STORED_TOTALS_DESIGN.md`](docs/STORED_TOTALS_DESIGN.md).

- A report reads a stored table **only** through `readStore()` or `readTogether()`
  (`backend/services/reportStore.js`), with its live query as the fallback; never read a `report_*`
  table directly.
- A report response built from **more than one query** runs them all through `readTogether()` (one
  exported PostgreSQL snapshot, up to 4 connections), never `Promise.all` of `pool.query` or of
  separate `readStore` calls: a write committing between two snapshots would put its figures in one
  part of the response and not another. A read must use the client it is given, never the pool.
- An order report takes its `FROM` clause and looked-up values from `LIVE_ORDERS` /
  `STORED_ORDERS` (`backend/services/orderFacts.js`), so its SQL is written once. A new `orders`,
  settlement or return column it reads goes into that file's column lists
  (`backend/tests/reportStorePostgres.test.js` fails otherwise).
- Every table a store is built from is listed in `REPORT_STORES[...].sources` and carries its mark
  trigger (versioned migration in `backend/db/reportStoreMigration.js`). Changing
  `unified_settlements` to read another table needs a new migration version that adds it
  (`backend/tests/reportStorePostgres.test.js` fails otherwise).
- After a restore or load that skips triggers, run `DELETE FROM report_store_state;`.

## API keys & public API documentation (2026-12)

Full guide: [`docs/API.md`](docs/API.md).

- **One list.** `backend/services/apiCatalog.js` names every public endpoint, its least role and its parameters. It decides
  which endpoints an API key may call (anything not listed is refused), builds `GET /api/openapi.json`, fills the `/docs`
  page and, through `backend/services/apiMarkdown.js`, writes the same text for AI agents. The guide text and the "which
  endpoint to use" list live there too, never in the page; field, header and parameter names in that text go in
  backticks, which the page sets as code. A new or changed route must be added there, or to `INTERNAL_ENDPOINTS` when it is for sign-in, keys or the desktop
  worker; `backend/tests/apiCatalog.test.js` fails otherwise, and also when the stated role is not the one enforced.
- **Answers.** `backend/services/apiResponses.js` lists the fields each endpoint returns: names and types recorded from the
  running API, never a value or a guess. A new report needs an entry (the same test fails without one), and a report whose
  answer changes needs its entry changed.
- **Public surface.** Only the documentation (`/docs`, `/llms.txt`, `/docs.md`, `/docs/<section>.md`, `/api/openapi.json`,
  all in `backend/routes/apiDocs.js`), `/health` and `/api/health` answer without a sign-in or a key. `/docs` carries its
  text in the HTML for readers that run no scripts, and answers `Accept: text/markdown` with Markdown.
  The two sign-in steps (`POST /api/auth/sync-user`, `POST /api/auth/desktop-login`) also sit before the sign-in check and
  verify the Firebase token themselves. Never put business data, a real order id or an internal endpoint in the catalogue.
- **Keys.** Admin Center → API keys (`?tab=api`, admin only, `/api/api-keys`) is the only place keys are issued and revoked.
  A key is `viewer`, `analyst` or `operator`, never `admin` (table CHECK), expires after 90 days unless chosen otherwise, is
  shown once and never stored: `api_keys` (migration `2026.12.api-keys-1`) holds its SHA-256 and, to tell keys apart, its
  first 10 characters. Revoking keeps the row.
  Send it only as `Authorization: Bearer rck_...`; never accept one in a URL.
- **Limits.** Each key has its own `requests_per_minute`, 1 to 600, default 60 (migration `2026.12.api-keys-2`), set in Admin
  Center when the key is created or later (`PATCH /api/api-keys/:id`, admin only); a change applies within a minute. Answers
  carry `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset`. At most 4 key requests run at once over all keys and
  the rest wait in line, so a program cannot take the database connections people need: keep that queue in front of every
  key route. 20 bad keys a minute per address. All of it is counted in process memory.
- **Errors.** A route answers a caught error with `sendApiError(res, err)` (`backend/utils/apiError.js`), never
  `err.message`: only errors our code gave a 4xx/5xx status keep their text, everything else is logged and answered generically.
- **Content-Security-Policy** is set in `backend/server.js`. A new outside script, font or API host must be added there and
  checked in a browser on a production build. Refused writes (403) are audited as `DENIED <method> <path>`.

## Brand colour & contrast

The palette is rooted on brand burgundy `#902A4A` and lives in
`frontend/tailwind.config.js`.

- **Token pairs** — light `bg-primary-container` (#fbe9f0) takes
  `text-on-primary-container` (burgundy), never `text-on-primary`
  (white — unreadable). Dark surfaces (`bg-primary`, `indigo-dark`,
  the login hero, the calculator header) take `text-on-primary`.
- **No old indigo** — do not add `#3525cd`, `#4F46E5`, `#6366F1` or
  `*-indigo-<n>` utilities; use brand tokens (`bg-primary`,
  `bg-primary-container/*`, `text-primary`). The light-indigo tonal sweep
  was completed on 2026-12-01 (see "Reliability, Performance & UI Gates").
- **Focus ring** — `:focus-visible` in `frontend/src/index.css` uses
  `#902A4A`.

## Security Audit Cadence

- Every PR: AppSec + Code Reviewer skills.
- Monthly: `npm audit --omit=dev --audit-level=high`.
- Quarterly: full Security Audit doc refresh
  (`docs/SECURITY_AUDIT_YYYY-MM-DD.md`).
- On new portal onboarding: threat model + AppSec review BEFORE code.

Findings ledger lives in
[`docs/SECURITY_AUDIT_2026-10-03.md`](docs/SECURITY_AUDIT_2026-10-03.md).

## Agency-Agents Codebase Audit & Hardening (Completed & Verified)

In October 2026, the codebase underwent a full multi-skill audit and remediation pass across the Agency-Agents roster:

1. **AppSec Engineer & Security Architect**:
   - Purged tracked backup `backend/routes/rateCard.js.bak` from version control.
   - Hardened `.gitignore` to explicitly ignore `.runtime/`, `**/.runtime/`, `cookies.json`, and `**/cookies.json`.
   - Hardened `backend/services/rateCardScraper.js` to isolate Puppeteer session cookies inside `.runtime/cookies.json` with recursive directory creation, and replaced deprecated `page.waitForTimeout` with non-blocking `delay(ms)`.
2. **AI Engineer**:
   - Replaced obsolete/unsupported `gemini-2.5` model identifiers across `backend/routes/rateCard.js`, `backend/routes/statement.js`, and `backend/utils/dateNormalizer.js` with verified Google GenAI endpoints `['gemini-2.0-flash', 'gemini-1.5-flash', 'gemini-1.5-pro']`.
3. **Software Architect & Code Reviewer**:
   - Enforced the Master Product Category Normalization Invariant (`COALESCE(o.vb_export_category, o.category, 'Uncategorized')`) across `backend/routes/reconcile.js` (`unified-linkup` route and `buildFilters` SQL expression support), `backend/routes/rateCard.js` (distinct category discovery), and `backend/routes/export.js` (monthly detailed CSV/Excel exports).
4. **UI Designer & UX Researcher**:
   - Replaced disparate pink (`pink-50`, `pink-200`, `pink-600`) and dark navy (`#1a2b4c`, `#0f2744`) elements with brand burgundy tokens (`bg-primary`, `text-on-primary`, `bg-primary-container`, `text-primary`, `hover:bg-indigo-dark`) across `PaymentReconciliationPage.jsx` and `OutstandingPaymentsPage.jsx`.
   - Enforced the `text-on-primary` contrast standard on all dark burgundy buttons and badges.
5. **Frontend Developer**:
   - Configured Rollup `manualChunks` in `frontend/vite.config.js` (`react-vendor`, `firebase-vendor`, `charts-vendor`, `xlsx-vendor`), reducing entry bundle `index.js` by 73% (451 kB → 123 kB) with 4.63s build speed.
6. **DevOps Automator**:
   - Configured `NODE_OPTIONS: "--max-old-space-size=768"` under the container environment in `docker-compose.production.yml` to trigger V8 garbage collection before approaching the 1G cgroup limit, preventing Linux OOM-killer SIGKILL terminations.
7. **Database Connection Resilience & Disconnection Elimination**:
   - Implemented multi-directory cascade `.env` resolution in `backend/db/index.js` and `backend/server.js` (`../.env`, `../../.env`, `process.cwd()/.env`, `process.cwd()/backend/.env`) guaranteeing credentials load across all execution paths.
   - Expanded `isSafeReadStatement` to recognize Common Table Expressions (`WITH ... SELECT`) as safe read queries, preventing transient socket drops on CTE analytics queries from taking the pool offline.
   - Hardened `getPool().connect()` with a 2-attempt backoff retry loop to absorb transient WAN network resets before throwing `DatabaseUnavailableError`.
8. **UI/UX Minimalist Polish & Brand Design System**:
   - Standardized interactive buttons, header surfaces, and primary containers across core views (Statement, Profit Analysis, Upload, Amazon Reconcile, Amazon Rate Card, Export Button, Profit & Loss, Rate Audit, and Sidebar) to brand burgundy tokens (`bg-primary`, `bg-primary-container`, `text-primary`, `text-on-primary-container`, `border-primary/20`), preserving table-row accent highlights on data-dense tables per the pending tonal sweep guideline.
   - Enforced contrast compliance: `text-on-primary-container` on light pink containers; `text-on-primary` on dark burgundy surfaces.
9. **Marketplace Accounts Center & Desktop Scraper**:
   - Added AES-256-GCM encrypted credential storage for marketplace portals in `backend/routes/marketplaceAccounts.js`.
   - Administration → Marketplace accounts is the single seller-account registry (see "One home per report"): accounts are never hard-deleted, only an admin `DELETE` deactivates one, `POST` / `PUT` cannot change `is_active`, `default` and Myntra `myntra_vb` / `myntra_ej` cannot be deactivated, Myntra accepts only VB / EJ, and `GET /api/marketplace-accounts` is analyst+.
   - Integrated official SVG brand logos via Brandfetch MCP (Amazon, Cocoblu, Myntra, Flipkart, Reliance Retail / AJIO, Meesho, Shopify). As of 2026-12-17 the stored `cdn.brandfetch.io` links answer 410 (their hotlinking client ids no longer work), so users see the `MarketplaceLogo` fallback badges; `frontend/src/__tests__/marketplaceLogoContrast.test.js` keeps every badge at 4.5:1 or better.
   - Built standalone Windows installer in `released/ReconCentral-RateCard-Worker-Setup.exe` (and portable build `ReconCentral-RateCard-Worker-Portable.exe`) with secure session management, role verification, and zero hardcoded database credentials.
10. **Cloudflare-Aligned API Security & Resilience Suite**:
   - Added `backend/tests/apiSecurityAndResilience.test.js` verifying 401 barriers on unauthenticated report/mutation access, sanitized health reporting without credential leakage, public vs internal projection isolation via `publicDatabaseStatus`, and graceful malformed JSON handling (400 without stack disclosure).
   - Enforced zero hardcoded secrets in test fixtures through dynamic `DATABASE_URL` credential inspection.
11. **Desktop Worker & RateCard Extension Architecture**:
   - **Self-Contained ASAR Packaging**: Desktop application files in `desktop/` are packaged into an ASAR archive. Code must never import from `../backend/` via relative paths (causes `ERR_MODULE_NOT_FOUND` in packaged production). Backend dependencies are either isolated in `desktop/` (e.g. `desktop/cookieVault.js`) or dynamically loaded with graceful fallback `.catch(() => null)`.
   - **Release Directory Integrity**: All built installer binaries, portable executables, and Linux installation packages strictly reside in `released/` (`released/ReconCentral-RateCard-Worker-Setup.exe`, `released/ReconCentral-RateCard-Worker-Portable.exe`, `released/linux/install-linux.sh`). The typo directory `relased/` is permanently prohibited.
   - **Database Query & Mutation Extension Engine (`desktop/db.js`)**:
     - Exposes parameterized, SQL-injection-safe data access via `downloadTableDetails` and `uploadTableUpdates`.
     - Strictly restricted to allowlisted tables: `orders`, `returns`, `settlements`, `rc_commission`, `rc_fixed_fee`, `rc_collection_fee`, `rc_reverse_shipping`, `rc_pick_pack`, `rc_franchise_fee`, `rate_card_versions`, `rate_card_extractions`, `sku_master`, `vb_sku_master` (the `rc_*`/`rate_card_*` tables are download-only; `uploadTableUpdates` rejects them).
     - Identifier validation enforces `/^[a-zA-Z_][a-zA-Z0-9_]*$/` for all tables, columns, and sort keys.
     - Role-gated: Read/Query operations require `isAuthorizedDesktopRole` (`admin`, `operator`, `analyst`); mutations require `isAuthorizedMutationRole` (`admin`, `operator`).
     - PostgreSQL parameter limit: All batch upserts are chunked to prevent exceeding the 65,535 parameter limit.
   - **Rate Card Auto-Closure Invariant**: When syncing scraped rate cards starting on `new_start_date`, prior active records (`end_date IS NULL` or `end_date >= new_start_date`) for the matching category, marketplace, and seller account must be auto-closed, and only those the new rows replace (same brand, fulfilment, fulfilment + weight band or reverse-shipping slab, covering their whole order-value band; `docs/RATE_CARD_FEE_MONITORING.md` "Which row replaces which"), with `end_date = dayBefore(new_start_date)` to satisfy the database check constraint `(end_date IS NULL OR end_date >= start_date)`.
   - **Shopsy Rate Invariant**: Shopsy marketplace commission is strictly 0.00% across all product verticals and order values.
   - **Cross-Platform Security & Permissions**:
     - Credentials and session tokens are never hardcoded in installer bundles; dynamically provisioned over TLS upon Firebase Auth role verification.
     - Session cookies are encrypted at rest with AES-256-GCM using hardware-derived keys.
     - Linux daemon and directories strictly enforce `0700` directory permissions and `0600` config file permissions (`/etc/reconcentral-ratecard/worker-config.json`).
     - Systemd service `reconcentral-ratecard.service` runs in `/opt/reconcentral-ratecard/` with automatic respawn and isolation.
   - **Persistent Desktop Login (no hourly expiry)**: `desktop/sessionAccess.js` (`createSessionAccess`, shared by the Electron main process and the standalone server) renews the Firebase ID token 5 minutes before `exp` using the stored refresh token (one retry on network failure; the stored refresh token is kept when a renewal omits rotation), caches each live verification for 15 minutes, and falls back to that cache only on transient failures (the `transient` flag from `desktop/authValidation.js`: network throw, timeout or 5xx) while the token itself is unexpired. Revoked, invalid, expired-with-no-refresh and uid/role-mismatched tokens always fail closed, and the logout-race guard is unchanged. `desktop/httpAccess.js` accepts presentation of the exact session token when its own re-verification is transiently unavailable (never on a revoked/invalid verdict). The desktop UI retries session restore 3 times before showing sign-in. Marketplace portal sessions (Seller Hub) stay portal-controlled; the persistent browser profile is kept across ReconCentral sign-out.
12. **Marketplace Fee Monitoring, Dual Anomaly Detection & Versioning Architecture**:
    - **Full Parameter Extraction Coverage**: Validates all fee components (commissions, fixed/closing fees, collection fees, reverse shipping, and FBF pick & pack) fail-closed. Enforces Shopsy 0.00% commission invariant across all verticals.
    - **Dual Comparison Engine**: Compares newly extracted rate cards against both (1) the last successfully validated extraction snapshot in `rate_card_extractions`, and (2) active PostgreSQL rates (`end_date IS NULL`). Automatically tracks and bridges multi-day gaps when extraction days are skipped.
    - **Non-Overlapping Contiguous Versioning**: When changes are published, prior published rate card records are automatically closed with `effective_to = dayBefore(new_effective_from)` and `status = 'archived'`. Uncommitted draft records are strictly preserved.
    - **Admin Alerts & Error Containment**: Automated dual notification via Resend Email and WhatsApp reporting fee shifts, absolute and percentage diffs, previous/new versions, and validation status, backed by persistent delivery logging in `rate_card_notification_log`.
    - **FBF Pick & Pack Invariant**: Warehouse units (FBF) incur pick & pack fees; non-FBF seller fulfillment is strictly ₹0.
    - **Collection Fee Fulfilment Invariant** (owner decision 2026-12-12): the exact-fulfilment collection slab wins, then the generic ALL slab; other fulfilment slabs never apply. Implemented in `matchCollectionFee` (`backend/services/rateCard.js`, loader now selects `fulfilment_type`) and every SQL collection join in `backend/routes/data.js` via `collectionFulfilmentWhereSql`/`collectionFulfilmentOrderSql` (`backend/services/orderRateChannel.js`). Live rows are ALL-only today, so current results are unchanged until FBF/NON_FBF slabs are added. Missing fulfilment: DB-null orders price as ALL on both paths (JS matcher fallback, SQL COALESCE); only the compare API with an omitted fulfilmentType takes the calculateFees NON_FBF default — pre-existing across fee types, no live impact while slabs are ALL-only.
    - **Missing Excel Auto-Generation**: `/api/open-excel` automatically generates `Flipkart_Shopsy_Brandwise_RateCard.xlsx` on demand from active database rates if absent from disk.
    - **Fee-Monitoring Pipeline (2026-12)**: `processRateCardExtraction` (`backend/services/rateCardExtractionPipeline.js`) is the one chain from extraction to audit: a failed or partial run is logged and alerted, never a fee change; every run is compared with the last validated run and the active card; no change means no version; a repeat run on the same day is one row only while the active card decides it the same way (`content_hash` over the fee values, the scope, `DECISION_RULE_VERSION` and the comparison's `plan_fingerprint`); once the active card has changed, the same fees are decided again, so a backfilled earlier date can correct a day already scraped (`services/rateCardDailyValidation.js` `repeatRunOf`). A run held under an older rule is decided again. A complete change is applied automatically, with or without an anomaly. A documented effective date is used as is; without one the run date is the **observed** effective date (`effective_date_source = 'observed'`, never recorded as documented). Only integrity failures hold a run for an admin (`approve` / `reject` routes, admin only; the Rate Cards page shows them in `FeeMonitoringApprovalPanel`): missing parameters, a Seller Hub fee the model lacks, a future-dated effective date, or no date at all (`unknown`). Every applied change alerts with its anomalies, and `rollbackPublishedVersion` undoes it. The desktop review modal also requires the marketplace-documented effective date (`#modal-effective-date`, sent as `effectiveDate` through `publishReviewedRatesViaApi` to `POST /api/worker-jobs/:id/publish`, which answers 400 `EFFECTIVE_DATE_REQUIRED` without it); the desktop never publishes unattended, so the autonomous rate check only flags changes. The desktop runs the extraction daily on its own (`desktop/scheduleDue.js`: local-date due check, 30-minute retries up to 3 a day, catch-up after sleep or restart, single instance, tray, start at login; 12:00 noon by default, and a saved 06:00 moves to 12:00 once via `migrateScheduleTime`). A scrape keeps one Seller Hub tab: tabs restored from the last session and popups are closed (`desktop/browserTabGuard.js`), popups stay open only during a sign-in, and the scrape closes its browser when it finishes, visible or not (`releaseOnClose`); a manual sign-in keeps its verified browser open for the worker until the next run. The desktop reports every scheduled run through its own `RATE_CARD_SYNC` job; a day counts as done only once the server has it, and the sweeper alerts a missed day (`alertMissedExtractions`). Each FSN sample's search falls back to up to two alternate catalog FSNs for the same category/brand (`alternate_fsns`) when Seller Hub rejects it, so one dead listing cannot abort a whole extraction day (9 Dec 2026). Fees the rate card does not model (unknown Flipkart settlement columns or sheets, unknown Seller Hub fee families) go to `marketplace_fee_signals` (`backend/services/feeSignals.js`, migration `2026.12.fee-signals-1`): alerted once (retried until queued), one `RATE_CARD_SCRAPE` job per account, and an open Seller Hub signal forces approval of that run's changes. Every run is also checked automatically for table/format errors (`checkFeeTables`: missing Seller Hub fee tables, overlapping or duplicate slabs, out-of-range values; gaps are warnings; errors make the run `incomplete`) and, when it has changes, gets a 30-day order impact estimate (`services/rateCardImpact.js`, stored in `dual_comparison.analysis`, shown in alerts and the approval panel). Full-scope manual desktop runs report to the server like scheduled ones. During a Seller Hub sign-in the desktop shows a sandboxed side pop-up with the saved Flipkart login (`desktop/loginHelperWindow.js`; password fetched only on Show/Copy from the audited operator/admin `reveal` endpoint, never stored or logged, clipboard cleared after 45 s and on close/quit) Versions carry a `changeLog` so `rollbackPublishedVersion` undoes exactly one publish atomically and refuses if a row changed since. Alerts are an outbox in `rate_card_notification_log` (`dedupe_key`, retry with backoff) raised through `rateCardAlerts.js`; the desktop worker only writes extraction rows and the server sweeper alerts. The desktop and backend copies of `rateCardDailyValidation.js` must stay in lock-step (drift test in `rateCardMonitoringUnit.test.js`). Migration `2026.12.ratecard-monitoring-1`. The rc_* unique indexes must match the planner identity (`RATE_TABLES` keys): brand is compared case-insensitively and pick-and-pack includes the weight band (`backend/db/rateCardIdentityKeyMigration.js`, `2026.12.rc-identity-keys-1`); `rateCardIdentityKeyMigration.test.js` fails when a planner key and its index drift. Full design: [`docs/RATE_CARD_FEE_MONITORING.md`](docs/RATE_CARD_FEE_MONITORING.md).    - **Effective-rate anomalies, new categories, Shopsy key (2026-12)**: a band that is split, merged or re-keyed is judged on the effective fee at each shared price point, grouped per commission brand, per fixed-fee or collection-fee fulfilment, per pick & pack fulfilment and weight band, or per reverse-shipping weight slab, not per row (`backend/services/rateCardEffectiveChanges.js`, mirrored byte-for-byte in `desktop/`, drift-tested); open-ended ceilings ₹999999 and ₹10000000 are one band (`canonicalPriceCeiling`); a scraped category the account already sells with valid FSNs is accepted and its rows are created on publish (`rateCardCoverage.js`), anything else is still rejected; Shopsy rates live under marketplace `shopsy`, and migration `2026.12.rc-shopsy-legacy-1` closes the old open `flipkart`-keyed `shopsy_*` rows the day before their first `shopsy` row (a legacy spelling such as `shopsy_saree` matches its canonical `shopsy_sari`); `POST /api/rate-card/compare` prices Shopsy from the `shopsy` card. Section: "Effective-rate anomalies, new categories and the Shopsy key" in [`docs/RATE_CARD_FEE_MONITORING.md`](docs/RATE_CARD_FEE_MONITORING.md).
    - **Automated GitHub Releases**: Desktop installer releases publish versioned Windows installer (`ReconCentral-RateCard-Worker-Setup-X.Y.Z.exe`), auto-update metadata (`latest.yml` with its `.blockmap`, `latest-linux.yml`), and Linux AppImage on tag push and manual workflow dispatch. Both apps update from these, only on the user's Update Now and Restart to Update; asset names carry no spaces (GitHub renames them and the feed would 404).

### Mandatory Review Gate: CodeAnt AI Review, then Automatic Merge
- **Branch & PR Workflow**: All feature work, fixes, and audits must be proposed via dedicated PR branches. A PR built on another open PR says so in its title ("stacked on #N").
- **Review, fix, merge (owner-authorised 2026-11-18)**: the agent that opens or updates a PR carries it through to the merge itself, without waiting to be asked:
  1. After every push, wait for all CI checks to finish (`gh pr checks <n> --watch`).
  2. Wait for **CodeAnt AI** to review the latest commit (its "Review Status" and "PR Risk" comments). If it has not started within 15 minutes, comment `@codeant-ai review`. CodeRabbit does not review this repo automatically; comment `@coderabbitai review` for a second opinion.
  3. Fix every actionable finding (CodeAnt, CodeRabbit, a human reviewer, a failed check) in a new commit, or reply on the PR with why it does not apply. Then go back to step 1.
  4. Merge with `gh pr merge <n> --squash` once all of these hold: every check passes, CodeAnt has reviewed the PR and rates it low risk or every finding is fixed or answered, no human review comment is unanswered, and the branch is mergeable. Stacked PRs merge bottom-up, each after the one below it.
- **No Early Merging**: A PR must NEVER be merged before step 4 holds. A failing check, an unanswered finding or a missing CodeAnt review blocks the merge.
- **Merging deploys**: a push to `master` runs CI and, when that passes, deploys production on Hostinger through `.github/workflows/deploy-hostinger.yml`. A pull request never deploys. `workflow_dispatch` remains available for a rollback drill or a redeploy.
- **paymentapp backups**: `scripts/deploy/hostinger-deploy.sh` dumps `paymentapp` before every deploy (`/opt/backups/reconcentral-predeploy/`, newest 5) and `reconcentral-paymentapp-backup.timer` runs `scripts/deploy/paymentapp-nightly-backup.sh` at 03:00 IST (`/opt/backups/reconcentral-nightly/`, newest 7). Both log in as `DATABASE_URL`'s user, with its password only in `psql`/`pg_dump`'s environment (`docker exec -e PGPASSWORD`), never on argv or in logs; the shared helpers must stay identical (`test-hostinger-deploy.sh` 17d). Do not dispatch with `skip_predeploy_backup` except to unblock an urgent fix. Details: [`docs/HOSTINGER_DEPLOY.md`](docs/HOSTINGER_DEPLOY.md).
- **Test Integrity**: Full backend test suite (`cd backend && npm test`; as of 2027-01-02 with the OMSGuru sync: 215 files, 1962 tests, of which 31 files / 265 tests are skipped locally without `RATECARD_TEST_DATABASE_URL` (184 files / 1697 tests pass); they run with the loopback fixture URL (`backend/vitest.config.js` runs the files one at a time when that variable is set, because the PostgreSQL files share one database) — the real-PostgreSQL files run in CI; on a busy Windows machine use `npx vitest run --maxWorkers=3`), frontend tests (`cd frontend && npm test`; 51 files, 495 tests) and the lint-gated frontend build (`cd frontend && npm run build`) must pass 100% green before any PR review transition. Keep these counts current (section 0.4).

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

When the user types `/graphify`, use the installed graphify skill in code-only mode only (`GRAPHIFY_BACKEND=none`, `--code-only`, no semantic pass over docs; see section 0.2).

Rules:
- When graphify-out/graph.json exists, run `graphify query "<question>"` before your first grep, search or source-file read for a codebase question, and put this rule in every subagent prompt that explores code. Read raw files only for lines the graph or an earlier read already located. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. When the answer is under a Markdown heading, `graphify section "<heading>"` prints that section's text, so the .md need not be opened. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- Dirty graphify-out/ files are expected after hooks or incremental updates; dirty graph files are not a reason to skip graphify. Only skip graphify if the task is about stale or incorrect graph output, or the user explicitly says not to use it.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
- graphify-out/ is git-ignored in this repo and must never be committed (section 0.2). Do not suggest skipping the graph rebuild or its hooks.
