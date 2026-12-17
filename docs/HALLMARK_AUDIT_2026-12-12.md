# Hallmark audit of all tabs + Flipkart Upload SOP DOCX gap check (2026-12-12)

Source prompt: `Flipkart_Upload_SOP_Coding_Agent_Prompt (1).docx` (shortened
below as "the DOCX"), sections 1–9. Request added: use the Hallmark skill in
all tabs. Branch audited: `feat/sop-guided` (master = `4545153`, PR #156).

Method: `agent:check` green; graphify queried before reads; DOCX text
extracted from `word/document.xml`; Hallmark `sloplint.mjs --genre
modern-minimal --scope app` run over `frontend/src/pages`,
`frontend/src/components`, `frontend/src/index.css` (65 files). This is the
Hallmark **audit** verb: a report, not a redesign. No layout, copy or wiring
changes were made beyond the two token fixes in §3.

## 1. Hallmark result per tab

Sloplint totals before fixes: 329 FAIL, 20 REFLEX, 85 WARN. FAILs by gate:
67×90, 33×80, 30a×81, 48×31, 63×17, 19×16, 10a×12, 54×1, 20×1.

| Workspace | Tab | Page file | FAIL | Gates |
|---|---|---|---:|---|
| Control Center | Dashboard | `Dashboard.jsx` | 6 | 33×3, 67×3 |
| Control Center | Exception Inbox | `ExceptionInboxPage.jsx` | 1 | 67 |
| Control Center | Seller Intelligence | `InsightsPage.jsx` | 14 | 30a×8, 48×4, 63, 67 |
| Sales | Sales Analysis | `SalesPage.jsx` | 6 | 19, 33×4, 63 |
| Returns | Returns Analysis | `ReturnsPage.jsx` | 20 | 10a, 19, 33×11, 54, 63×3, 67×3 |
| Returns | Return Tracking | `ReturnTrackingPage.jsx` | 3 | 19, 30a, 63 |
| Reconciliation | Payment Check | `PaymentReconciliationPage.jsx` | 6 | 30a×5, 67 |
| Reconciliation | Outstanding Payments | `OutstandingPaymentsPage.jsx` | 11 | 67×11 |
| Reconciliation | Statements | `StatementPage.jsx` | 20 | 19, 30a, 33×4, 48×6, 63×3, 67×5 |
| Reconciliation | Order Linkup | `OrderLifecyclePage.jsx` | 3 | 19, 67×2 |
| Analytics | Profit & Loss | `ProfitAnalysisPage.jsx` | 22 | 10a, 19, 30a×12, 33×3, 63×4, 67 |
| Analytics | Marketplace Analysis | `MarketplaceAnalysisPage.jsx` | 1 | 48 |
| Analytics | Cash Flow | `CashFlowPage.jsx` | 11 | 30a×3, 48, 67×7 |
| Analytics | Fee Calculator | `CalculatorPage.jsx` | 14 | 10a×2, 19, 33×3, 48, 67×7 |
| Data & Setup | Uploads | `UploadPage.jsx` | 41 | 10a×3, 19, 30a×16, 33×11, 67×10 |
| Data & Setup | Rate Cards | `RateCardConfigPage.jsx` | 52 | 10a, 19, 30a×3, 33×36, 48×2, 63, 67×8 |
| SOP | Data Upload SOP | `SopDataUploadPage.jsx` | 2 | 19, 63 |
| SOR Level Payment Reco | all 4 portal tabs | `Sor/SorPageShell.jsx` | 7 | 19, 67×6 |
| Administration | Users & System | `AdminCenterPage.jsx` | 15 | 67×15 |
| Administration | Charges | `ChargesConfigPage.jsx` | 3 | 33×3 |
| Administration | Amazon FCs | `AmazonFcSettings.jsx` | 0 | — |
| Administration | Audit History | `AuditLogPage.jsx` | 4 | 48×2, 67×2 |

Shared components add 17 FAILs (`OrderDetailDrawer` 7, `AmazonRateCardEditor`
3, `StatementPdfUpload` 3 before fix, `TopProductsChart` 2, `Modal` 1,
`MarketplaceLogo` 1), so a component fix clears several tabs at once.

Gate legend: 10a animated `width`; 19 em/en dash in copy; 20 missing Hallmark
stamp; 30a emoji used as an icon; 33 `svg` without `aria-hidden`/label;
48 colour literal outside the token block; 54 eyebrow label; 63 arrow glued
to a link or middle-dot meta string; 67 uppercase tracked label.

## 2. Decisions where Hallmark and this repo disagree

Project invariants win (AGENTS.md §0.3). Hallmark Floor gates cannot be
waived in the stamp; sloplint rejects those waivers, so they are recorded
here instead of in CSS.

- **10a (12×)** — `transition-[width]` is used only on progress bars, which
  AGENTS.md UI Gates §5 explicitly allows. Keep. Not a code defect.
- **67 (90×)** — uppercase `finance-table` heads and small caps labels are
  the locked table system in `index.css`. Keep until an approved
  sentence-case restyle batch. Resolved 2026-12-16: the taste-skill pass made
  `finance-table` heads sentence case in `text-secondary`. This is the largest count and mostly one
  system, not 90 separate designs.
- **19 (16×)** — `—`/`–` are empty-value placeholders in tables and drawers,
  not prose dashes. Keep.
- **48 in charts/logos** — `#902A4A` and friends inside Recharts fills and
  brand-logo SVG data are canvas/SVG values, not CSS surfaces. Tokenising
  them means a shared colour module; batch with P3 below, not per file.

## 3. Fixes applied in this audit

1. Hallmark stamp + pre-emit critique added as the first lines of
   `frontend/src/index.css` (closes gate 20).
2. `StatementPdfUpload.jsx`: two `bg-[#902A4A]` → `bg-primary`
   (`primary` is `#902A4A` in `tailwind.config.js`). Closes its two gate-48
   FAILs. `text-white` kept: white on brand burgundy passes contrast.
3. **P1 done — gate 33: 80 → 0.** `aria-hidden="true"` added to all 80
   decorative inline SVGs the lint flagged (all verified plain-decorative:
   no `role`, `<title>` or existing aria nearby).
4. **P4 done — gates 63/54: 18 → 0.** Glued `→` removed from 11 link/button
   labels, `»` last-page buttons now read "Last", middle-dot meta strings
   rewritten with commas (4 sites), "SKU Detail" eyebrow cut.
5. **P2 (text part) done — gate 30a: 81 → 64.** Emoji stripped from button,
   heading and label text where the words stand alone (24 findings, 17
   lines: Meesho/Myntra panels, RateAudit, UploadPage, ProfitAnalysis).
   Emoji used as standalone icon spans or icon props remain (64) for the
   Lucide replacement batch below.
6. SOP page: `motion-reduce:animate-none` added to the step-enter animation
   (gate 27, single-file run). The remaining SOP FAIL is the kept `—` in
   the "step n / total — title" heading (gate 19, see §2).
7. **DOCX §8 content done** in `flipkartUploadSop.js` (existing steps, no
   renumbering): Order Date step now specifies `YYYY-MM-DD` plus filtering
   to the upload period; quote-removal step now scopes Find & Replace to
   the selected SKU/FSN cells and keeps identifiers as text with leading
   zeros; first step now flags the notebook's "Before Discount Price
   (column Q)" wording and asks for a live-header check on a quantity > 1
   row. EN + HI both updated.

8. **P2 (icons) done — gate 30a: 64 → 0.** All remaining emoji-as-icon
   spans/props replaced with Lucide icons across CashFlow, Insights,
   Profit & Loss, OrderDetailDrawer, PaymentReconciliation, UploadPage,
   RateAudit, ReturnTracking, StatementPage and RateCardConfig (KpiCard
   `icon` props now take components; UploadPage's never-rendered dataset
   `icon` fields and RateAudit's never-assigned `row.icon` renders were
   dead config and were removed). One test selector updated from
   `span.text-lg` to `svg[aria-hidden="true"]` (same SR-hiding intent).
9. **P3 done — gate 48: 29 → 0.** Colours lifted into `:root` tokens in
   `index.css` (`--brand`, `--chart-muted`, risk/positive/negative vars,
   scrollbar/glass/backdrop vars) referenced from CSS and inline styles;
   arbitrary-value classes (`text-[#902A4A]`, `accent-[#902A4A]`,
   `focus:border-[#902A4A]`, the one-off shadow) replaced with theme
   tokens (`primary`, `accent-primary`, new `shadow-card`).

Re-sweep after all fixes: **117 FAIL** (was 329), 20 REFLEX, 85 WARN. The
remaining 117 are exactly the §2 kept decisions: 67×89 (uppercase
finance-table heads), 10a×12 (progress-bar width), 19×16 (dash
placeholders in tables/headings). All 230 frontend tests pass; lint-gated
build green.

## 4. Remaining fix batches

None outstanding in code. Open decisions, not defects: a sentence-case
restyle of table heads (gate 67) and dash-free placeholder copy (gate 19)
would each be their own approved design/copy batch

## 5. DOCX coverage against `feat/sop-guided`

Branch state: commits `4b23a87` + three CodeAnt fixes on top of #156. No PR
is open for this branch (`gh pr list --head feat/sop-guided` is empty), and
the branch also carries unrelated Rate Card changes (37 files vs master) —
split or call that out when opening the PR.
Update 2026-12-13: the chain landed on master via #157; PR #158 now
carries only `9c48fed` (these Hallmark fixes) on merged master.

| DOCX § | Area | State |
|---|---|---|
| §1 | Start from merged SOP, branch, graph-first discovery | Done (`feat/sop-guided` from `4545153`) |
| §2 | Orders: Seller Hub path, template prep, field map, synthetic rows | Done in `flipkartUploadSop.js` (field map, fixtures, lookups, Shopsy tagging); live re-verification blocked, see §7 below |
| §3 | Returns + Payments: native file checks, sheet mapping, repeat-upload rules | Done as guidance + fixtures; direct-vs-template Returns test still open (§6) |
| §4 | Remarks examples, coverage bases (`order_date` / `return_requested_date` / `payment_date`), downstream links | Done (`remarksExample`, `coverageNote`, `downstream` per flow) |
| §5 | Step-by-step page: sticky step list, mobile picker + enlarge viewer, `%` highlights, URL sync, EN/HI search, print, role-gated Uploads link | Done in `SopDataUploadPage.jsx`; 14/14 SOP tests pass |
| §6 | Real annotated screenshots beside each action | Done with checked-in captures (3 ReconCentral + 10 Seller Hub portal frames, `HL` boxes from real screens); refresh needs a live session |
| §7 | Isolated import proof, failure cases, PR → CodeAnt → deploy | Not done: no PR yet, no isolated-DB run in this audit |
| §8 | Handwritten addendum | Done in SOP copy (§3 item 7); live header check still needs a Seller Hub session |
| §9 | Post-merge acceptance on production + live Seller Hub | Blocked until §7 ships; checklist is the DOCX §9 itself |

### §8 gaps found (content, not code structure)

Checked against `frontend/src/data/flipkartUploadSop.js`:

- No `YYYY-MM-DD` date-format instruction and no scoped Find & Replace
  guidance (DOCX §8: restrict replacement to FSN/SKU cells, keep quotes and
  `Sku :` wrappers visible in a before/after example).
- "Before Discount Amount" is used (7×); the notebook's "Before Discount
  Price, column Q" still needs the live-header check the DOCX asks for
  (row with quantity > 1) before the wording is settled.
- Present and correct: My Listing download + master lookup, Warehouse
  ID→city lookup, Shopsy filter → `shopsy`/`Flipkart` tagging.

### §3/§9 test still open

Returns: run the native export and the Download-template-populated file
through isolated imports and compare saved rows, linkage and statuses
before publishing one operator route. The SOP currently documents the
template route; the DOCX wants both paths proven.

## 6. Blocked items (need access this audit did not have)

- Live Seller Hub session: re-verify report paths, date basis, filenames and
  refresh §6 frames (DOCX agents 1–2). No authorized browser session here.
- Isolated/test database import proof per flow (DOCX §7).
- PR, CodeAnt review, Hostinger deploy, then §9 production acceptance.

## 7. Skipped / risks (ponytail)

Skipped: render-tier screenshots (sloplint ran static-only; the app was not
served), TaskFlow sync (no such MCP tool in this session), and committing
or opening the PR. Risk: icon/token replacements were verified by tests,
build and re-lint, but not by eye in a browser; a quick visual pass on
Uploads, RateAudit and the three KpiCard pages is still worthwhile.
