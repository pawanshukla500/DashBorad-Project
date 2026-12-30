# Marketplace fee monitoring: extraction, anomalies, versioning, alerts

One chain, one set of rules, from a Seller Hub extraction to an audited rate card
version and an admin alert. Code: `backend/services/rateCardExtractionPipeline.js`
(orchestrator), `rateCardDailyValidation.js` (completeness, dual comparison,
anomalies; mirrored for the desktop in `desktop/rateCardDailyValidation.js`),
`rateCardObservationPlan.js` (active-rate diff), `rateCardPublisher.js`
(atomic publish), `rateCardRollback.js`, `rateCardAlerts.js` (outbox).

```
Extraction -> Normalization -> Comparison -> Anomaly -> Verification/Approval -> Rate card update -> Alerts -> Audit
```

## Run outcomes (`processRateCardExtraction`)

| Outcome | Meaning | DB rate card | Version | Alert |
|---|---|---|---|---|
| `failed` | The run produced nothing or the worker job failed. Logged as `failed`; never a fee change, never a baseline. | untouched | none | extraction failed |
| `incomplete` | Completeness / portal-evidence cross-check failed, or >= 30 % of the last validated run's parameters are missing (a mis-parse, not a removal). | untouched | none | extraction failed |
| `duplicate` | Same fees, same account, same day, same decision rule (content hash over the fee values, the scope and the rule version). One row, nothing re-done. A run held under an older rule is decided again, not skipped. | untouched | none | none |
| `unchanged` | Differs from neither the last validated run nor the active card. Row recorded as `validated` (it is the next baseline). | untouched | none | none |
| `pending_approval` | An integrity failure or a future-dated change: missing parameters, a Seller Hub fee the model lacks, a future effective date, or an automatic publish that failed. | untouched | none | anomaly / pending approval |
| `published` | Complete change: a documented effective date, or the observed run date when none is documented. Rate-change anomalies are applied and alerted. | closed + new rows, atomic | one new | rate card updated |

Every run is compared with BOTH the **last validated run** (the newest `validated`
or `published` full run before the run date, so a skipped day is bridged and
reported: 1 Nov and 2 Nov validated, 3 Nov missing, 4 Nov compared with 2 Nov
with `skippedDays: ['2026-11-03']`) and the **active database rate card**.
A run limited to some categories passes `scopedRun: true`: it is compared only on
its own categories and is never used as a baseline.

## Effective date

The effective date of a version is the date the **marketplace documented**.
Seller Hub only reports the rates in force on the day it is queried, so the run
date is not a documented date. A run without `effectiveDate` uses the run date as the
**observed** effective date (`effective_date_source = 'observed'`) and is applied
automatically; an administrator may still supply a verified date on approval
(`effective_date_source = 'admin_verified'`). Only a run with no date at all
(`unknown`) raises `effective_date_unverified` and waits for an administrator. The
desktop CLI worker only treats a date as documented when started with
`--effective-date=YYYY-MM-DD`.

## Versioning, history and rollback

`publishRateCardObservations` (one transaction, advisory lock, review
fingerprint, fail-closed readiness checks) closes the affected rows with
`end_date = effective_date - 1`, inserts the new rows starting on the effective
date, archives the previous published `rate_card_versions` row with `effective_to`
and inserts the new version. Periods never overlap and old orders keep the rates
that were active on their date. The version snapshot carries a `changeLog`
(inserted ids, closed ids with their previous end date, rewritten and removed
same-day rows, archived versions).

`POST /api/rate-card/versions/:id/rollback` on such a version calls
`rollbackPublishedVersion`: it removes exactly the inserted rows, re-opens exactly
the closed rows, restores same-day rewrites and re-publishes the archived
version, in one transaction. If any row changed after publication (`end_date`
no longer matches, row missing) the whole rollback is refused with 409.
Older history is never touched. Versions created before change logging answer
409 `ROLLBACK_UNSUPPORTED`; a legacy full-snapshot version that restores nothing
answers 409 instead of reporting success.

### Which row replaces which (hand-entered periods and the Rate Cards page)

A later period replaces an earlier row only when it prices all the same orders
(`sameScopeSql` / `coversSql` in `backend/routes/rateCard.js`, mirrored by
`frontend/src/utils/rateCardReplaced.js`): same category, marketplace and seller
account, the same scope, and order-value bands that together cover the earlier
row's whole band (999999 and above is no upper limit). A part-covered row stays
open: the matcher takes the latest rate per price, so the other prices keep theirs.

| Fee | Scope |
|---|---|
| Commission, franchise | brand (blank = the generic row) |
| Fixed, collection | fulfilment or seller tier |
| Pick & pack | fulfilment and weight band (a new row with no band replaces every band) |
| Reverse shipping | weight slab, ignoring spaces, "kg" and the dash used |

Saving a period with auto-close, "Close older rows" and `close-period` (with
`ids`) end only replaced rows, on the day before the replacement starts, so other
brands, fulfilments and slabs keep running. The page shows every row that is
running today, whatever date it was saved on. A hand-entered pick & pack fee is
written to the three zone columns too (the matcher reads those first), unless the
row carries its own zone fees. Editing or copying a row keeps those and the
weight-band columns the form has no field for; retyping the fee applies it to
every zone.

## Approval and audit

Admins decide in Rate Cards → "Fee changes awaiting approval" (`frontend/src/components/FeeMonitoringApprovalPanel.jsx`): it lists runs in `anomalies_detected` with the anomaly reasons and each fee's old/new value, requires a verified effective date when the marketplace did not document one, and calls approve / reject.

| Route (admin only) | Purpose |
|---|---|
| `POST /api/rate-card/daily-validation/process` | Run the whole chain for one extraction. |
| `GET /api/rate-card/daily-validation/runs?status=` | Runs with decision trail (any signed-in role). |
| `POST /api/rate-card/daily-validation/:id/approve` | Publish a pending run. `effectiveDate` required when undocumented. 409 `SUPERSEDED` if a newer run exists, 409 `REVIEW_STALE` if the live rates differ from the plan the run was reviewed with (checked even when the admin chooses another date), 409 `NO_REVIEW_FINGERPRINT` for a run recorded without a plan (desktop CLI preview: reject only). |
| `POST /api/rate-card/daily-validation/:id/reject` | Keep the active card; the run leaves the baseline. |
| `POST /api/rate-card/notifications/retry` | Sweep unalerted runs, deliver anything due. |

**Desktop review.** In the Windows/Linux app, Review & DB Sync → "Approve & Publish" needs
the effective date the marketplace documented (`#modal-effective-date`, required and
accessible-labelled; the button stays disabled until it is a real date). The date travels as
`effectiveDate` to `POST /api/worker-jobs/:id/publish`, which refuses a request without one
(400 `EFFECTIVE_DATE_REQUIRED`; apps older than 1.8.23 do not send it and must update). The
reviewer-approved publish records the date on the run as `admin_verified`. The "autonomous rate
check" only compares and flags: it cannot publish unattended because it cannot know the date.

The Windows app's existing job flow is wired in: `POST /api/worker-jobs/:id/results`
hands the extraction to the pipeline (no effective date, so a reviewer confirms it),
`/fail` and coverage rejections record a failed run, and the reviewer's
`/publish` is the approval (linked through `parameters_summary.jobId`).
`rate_card_extractions.decision_log` appends every decision: `compared`,
`approval_required`, `approval_granted`, `published`, `rejected`, `rolled_back`,
`auto_apply_failed`, `incomplete_extraction`, `no_change`, `run_failed`.

## Alerts (Email via Resend, WhatsApp via provider webhook)

Alerts are an outbox in `rate_card_notification_log`: `dedupe_key` (unique),
`attempts`, `next_attempt_at`. The same change set, approval state and
(documented) effective date is alerted once; an undocumented date does not make
the same pending change new every day; a failure is alerted once per day and
error. Failed deliveries retry at 5, 15, 45 and 135 minutes (5 attempts, then
they stay `failed` in the log). A missing provider configuration is a final
`skipped` row. Delivery is at-least-once. Each alert states marketplace, run date,
fee and slab, old and new value, absolute and percentage difference, effective
date (and whether it is documented), previous and proposed version and approval
status. The desktop worker has no provider credentials, so it only writes
`rate_card_extractions`; the server's sweeper (every 5 minutes in production-style
environments, `RATE_CARD_ALERT_SWEEP_MS`, `0` disables) raises the alert via
`alerted_at`.

Configuration: `RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `RATE_CARD_NOTIFICATION_TO`;
`WHATSAPP_API_URL`, `WHATSAPP_AUTH_TOKEN`, `RATE_CARD_WHATSAPP_TO`.

## Daily automation (desktop app)

The Windows/Linux app runs the extraction every day without anyone opening it:

- **Schedule**: Settings → *Run the daily extraction automatically* plus a 24 h time, 12:00 (noon)
  by default (`scheduleEnabled`, `scheduledHour`, `scheduledMinute` in `worker-config.json`). A
  saved 06:00 from before the noon default moves to 12:00 once (`scheduleTimeMigration`,
  `migrateScheduleTime`); any other hour the operator chose is kept. The due
  check (`desktop/scheduleDue.js`) runs once a minute and after the PC wakes or is unlocked
  (`powerMonitor`): a run is due when the local time is at or after the scheduled time and no
  successful run is recorded for today's **local** date. A failed run retries every 30 minutes,
  at most 3 times a day. The state (`scheduleState`, `lastScheduledRunDate`) is saved on disk, so
  a restart neither repeats nor skips the day. Settings shows *Last run* and *Next run*.
- **Always on**: one instance only (a second launch focuses the window); closing the window keeps
  the app in the tray (*Keep running in the background*, Quit from the tray menu); *Start the app
  when I sign in* adds a login item (Windows/macOS) or an autostart entry for the AppImage (Linux)
  that starts hidden in the tray.
- **Reported to the server**: each scheduled run creates its own `RATE_CARD_SYNC` job per
  marketplace (never claimed by another worker) and submits the results, so the monitoring
  pipeline compares, audits and alerts exactly like a remote job. A failed run (including
  *Seller Hub sign-in required*) is reported through `POST /api/worker-jobs/:id/fail`, which
  accepts a queued `RATE_CARD_SYNC` job from its creator or an admin. A day counts as done only
  once the server has the run; results the server rejected (400) are not reported twice, and a job
  that cannot be completed is cancelled. Reporting needs an operator or admin sign-in; an analyst's
  run is staged locally only.
- **Missed day**: the server sweeper alerts once a day for any account that ran in the last 30
  days but not in the last 26 hours (`alertMissedExtractions`). A same-day repeat run keeps the
  run's `extracted_at` current, so it never counts as missed.
- **Browser**: Seller Hub opens in the installed Chrome, Edge, Chromium or Brave
  (`desktop/chromeFinder.js`). A PC without one, such as a Linux worker, uses the newest Chrome for
  Testing in the puppeteer cache (`PUPPETEER_CACHE_DIR`, else `~/.cache/puppeteer/chrome`);
  `PUPPETEER_EXECUTABLE_PATH` / `CHROME_BIN` still override both.
- **One tab, closed afterwards**: a scrape drives one Seller Hub tab, the tab it starts with or the
  verified dashboard tab when a sign-in opened another one. Tabs
  restored from the last session (`--restore-last-session` keeps the Seller Hub login) and popups
  are closed as they appear (`desktop/browserTabGuard.js`). A scrape closes its browser when it
  finishes, visible or not, so no Chrome window is left behind. Popups stay open only while a
  Seller Hub sign-in waits for them; the verified dashboard tab is the one kept. A manual sign-in
  keeps its verified browser open for the worker, and the next run closes it.
- **FSN search**: the scrape types each FSN, checks that the search field still holds it before pressing Enter, and
  waits up to 10 s for Seller Hub's route to name the search (`desktop/fsnSearchWait.js`). A search that is not
  accepted is submitted again, up to three attempts. The FSN catalog also carries up to two alternate FSNs per
  (category, brand) sample (`alternate_fsns` from `getRealTimeBrandFsnSamples`); when Seller Hub rejects the
  sample's search (a dead listing — the 9 Dec 2026 fabric FSN `FABG4NS3EJ4ZMXES` abort), the scraper tries each
  alternate for that target before failing. A search still not accepted for any candidate fails the run with
  nothing staged, and the error names the route Seller Hub showed. The scheduler then retries the run.
- **Leftover browser after a crash**: a run takes the profile lock first. A Chromium left on the profile by a dead
  desktop process is stopped only when its command line proves it runs on this profile and the recorded owner is
  gone (or is this process with no active lease). A live owner, or a process that is not Chromium for this profile,
  still blocks the run with `BROWSER_PROFILE_IN_USE` and is never stopped (`desktop/browserProfileOwnership.js`).
  On Windows, a lock folder that is still being deleted (`EPERM`, `EACCES` or `EBUSY`) is waited for up to 2 s.
  Known limit: the lock itself is freed when its heartbeat goes stale (two minutes), so a run started within two
  minutes of a crash is refused once, and the scheduler's 30-minute retry runs it. Freeing it at once needs an atomic
  takeover, because a live process can take the lock between the owner check and its removal.
- **Publish versioning**: a changed rate closes its previous row the day before the effective date and the
  replacement starts on it; a removed rate closes the same way; the prior published version is archived with
  `effective_to` the day before. The review table highlights each row by change type: green for a new rate,
  blue for a changed rate, red for a removed rate, amber for an anomaly (`desktop/ui/reviewHelpers.js`,
  `rowClass`). The unique indexes match the planner identity (`backend/db/rateCardIdentityKeyMigration.js`).
- **Publishing stays a decision**: the schedule extracts, compares and alerts. Publishing a fee
  change still needs the effective date the marketplace documented (see *Effective date*).

## Seller Hub login helper (desktop)

While a Seller Hub sign-in waits (scheduled, manual or remote run, or *Seller Hub Sign-in*), a
small pop-up at the right edge of the screen shows the Flipkart login saved in Administration →
Marketplace accounts (`desktop/loginHelperWindow.js`, `ui/loginHelper.*`), in the app's saved
light/dark theme (passed as a `?theme=` query). *Show saved login* next
to *Seller Hub Sign-in* opens it on demand. The account is the active Flipkart row matching the
desktop's seller account, else `default` if it has a saved login, else the first row with one
(Shopsy uses the Flipkart login). The login ID comes from `GET /api/marketplace-accounts`; the
password only on *Show* / *Copy*, from `GET /api/marketplace-accounts/:id/reveal` (operator/admin,
audited as `REVEAL_CREDENTIAL`; an analyst sees the login ID only). The password stays in the main
process's memory while the pop-up is open: never written to disk, logged or sent to the main window.
Copy goes through the main-process clipboard and is cleared after 45 s, on close, on quit and before
an update restart, only if the clipboard still holds it; the app quits only after that clear has
finished. The pop-up is sandboxed with a four-call
preload, refuses IPC from any other sender and denies navigation; it never opens in smoke-test mode.

## Automatic validation and analysis

Every run that reaches the server (scheduled, remote job, and since 1.8.25 a full-scope manual run;
a brand- or category-limited manual run stays local; the extraction row's `source` is
`desktop_schedule`, `desktop_manual` or `desktop_worker`) is checked without anyone asking:

- **Table and format checks** (`checkFeeTables` in both copies of `rateCardDailyValidation.js`,
  row ranges from `utils/rateCardRowChecks.js`): errors for a missing fee table on a Seller Hub card
  (commissions, fixed, collection, reverse shipping; pick & pack for FBF), an empty or inverted slab,
  overlapping slabs within a group, exact duplicates, values outside the database column ranges and
  collection fee types other than `pct`/`flat`; a warning for a gap of more than ₹1 between slabs.
  Errors make the run `incomplete` (never a fee change, alerted); errors and warnings are stored in
  `parameters_summary.validation` and shown in alerts and the approval panel.
- **Impact analysis** (`services/rateCardImpact.js`): for a run with changes, the estimated effect of
  each changed row on the last 30 days of that account's orders (same category normalisation, price
  basis, fulfilment type and weight-slab parsing as the fee engine; Shopsy orders stored under
  Flipkart included; one slab per order). Stored in `dual_comparison.analysis`, summarised in the
  alert (total and top 3) and shown per change with a total in the approval panel. It never blocks a
  run (`{ available: false }` on failure); reverse shipping is an estimate from returns.
- **Repeat runs** (`repeatRunOf` in `services/rateCardDailyValidation.js`, rule 3). A run that repeats the same fees on the same day is recorded once, but only while the active card still decides it the same way: the comparison's `plan_fingerprint` is part of the identity. An earlier rule-2 duplicate check skipped a replay after a later publish had changed the same day (the 9 Dec scrape, replayed after the 1 Nov publish, would have been dropped as a duplicate of its own earlier run). Such a replay is now decided and published.
- **Shopsy rate channel** (`services/orderRateChannel.js`, migration `2026.12.shopsy-channel-1`). A Shopsy
  order (marketplace `shopsy`, or a `shopsy_` category under `flipkart`) is priced from the `shopsy` rate rows
  with its `shopsy_` category, in every order-to-rate join (fee compare, reco and monthly statements, fee leaks,
  order fee detail). The Shopsy rows imported under `flipkart` moved to `shopsy` once, keeping ids, dates and
  values, so Apr to Oct history stays priced. The planner then closes any of them that a Shopsy publish does not
  report, effective on that run's date. The seller's applicable fixed fee is the Gold tier (or NON_FBF/FBF, or
  the single All row); the portal's other tiers are stored but not charged. Checked on production data in a
  rolled-back transaction: Flipkart orders from 20 Oct price unchanged (22,226 orders); Shopsy fixed fees per
  month are unchanged; the 9 Dec replay closes exactly the 18 legacy Shopsy rows.

## Effective-rate anomalies, new categories and the Shopsy key (2026-12)

- **Judged on the effective fee, not the row.** Seller Hub can replace one band with several (on 9 Dec
  Sangria's kurta commission went from 0/2/4/10/0 % in five bands to one 0 % band). A per-row check
  misses that: the old bands are REMOVED and the new ones ADDED, so no row is MODIFIED. `services/rateCardEffectiveChanges.js`
  groups the changed rows of one commission brand, one fixed-fee or collection-fee fulfilment, one
  pick & pack fulfilment and weight band, or one reverse-shipping weight slab, evaluates them at every price point where the old and new
  bands both apply, and flags the group when a fee moves past its threshold: commission 5 pp or 50 %,
  fixed ₹20 or 50 %, pick & pack ₹10 or 50 %, reverse shipping ₹25 on any fee, collection 2 pp
  (percent) or ₹15 (flat). The planner (`planRateCardChanges`) and the desktop review
  (`groupedRateReviewChanges`, `rateCardService.js`) use the same rule. A group already reported by
  the per-band checks is not reported twice. The desktop copy must stay byte-identical (drift test
  in `rateCardEffectiveChanges.test.js`).
- **Open-ended ceilings.** Seller Hub writes "no upper bound" as ₹999999 in some rows and ₹10000000 in
  others. `canonicalPriceCeiling()` maps both to ₹10000000 on the incoming and the stored side, so the
  switch does not create a version. Only exactly 999999 and values at or above 10000000 are changed;
  a split at 4999999 stays a real split point.
- **New categories.** A scraped category outside the configured list is accepted when the account
  already sells it with valid FSNs (`fsnCategories` in `rateCardCoverage.js`). It must be complete like
  any other category, and its first publish creates its rows, which the review shows as new (ADDED).
  A category the account does not sell is still rejected (`RATE_CARD_COVERAGE_INCOMPLETE`).
- **Shopsy key.** Shopsy rates are stored under marketplace `shopsy`. Rows written under `flipkart`
  for `shopsy_*` categories before the switch (2026-10-27) were never closed, because each run closes
  only its own marketplace. Migration `2026.12.rc-shopsy-legacy-1` closes each open one the day before its
  category's first `shopsy` row (in production: 12 fixed and 6 reverse rows). It deletes nothing and
  keeps the history. `POST /api/rate-card/compare` prices Shopsy from the `shopsy` rate card.

## New fee signals

A fee the rate card does not model is recorded in `marketplace_fee_signals` (migration
`2026.12.fee-signals-1`, `backend/services/feeSignals.js`), one row per (marketplace, account,
source, location, label):

| Source | Detected when |
|---|---|
| `settlement_upload` | a Flipkart settlement file has an unknown Orders column or an unknown sheet |
| `seller_hub` | Seller Hub's rate-card response carries a fee family other than the five modelled ones (`portalEvidence[].unknownFees`) |

Every open signal is alerted once (`alerted_at` is set only after the alert is queued, so the
sweeper retries a failed alert) and, for Flipkart/Shopsy, queues one `RATE_CARD_SCRAPE` job per
account (`idempotency_key newfee:<marketplace>:<account>:<hash>`). Repeats only bump
`occurrences`. An open `seller_hub` signal adds the `unexpected_fee_family` anomaly, so a run with
fee changes waits for approval; the known fees are still compared. `GET
/api/rate-card/fee-signals?status=` lists them (any signed-in role) and `POST
/api/rate-card/fee-signals/:id/acknowledge` (admin) marks one handled, after which it no longer
gates approval.

## Network resilience, result recovery and historical backfill (2026-12-10)

**Connection drops.** A connection reset while a response body is arriving (`Connection lost while reading the response`, `ECONNRESET`, `socket connection was closed unexpectedly`, `other side closed`) is a transient transport failure. `desktop/workerTransport.js` retries idempotent worker-API calls (GET, heartbeat, progress, fail, discard, detect-changes, evaluate) with backoff on a fresh connection, reads the body inside the retry boundary, and reports every retry to the diagnostics log (`worker.request.retry`) with the attempt, path and elapsed time. Non-idempotent calls (job creation, claim, publish) are attempted once.

**Result submission never resends blindly.** `submitJobResultsTo` (desktop/workerClient.js) checks the job's server status (`GET /api/worker-jobs/:id`) after a lost response, a 5xx or a 409 `JOB_NOT_ACTIVE`. A job the server already completed is a success (`recovered: true`); an open job is submitted again; any other failure (400 rejection, 403, 404, `REVIEW_STALE`) is final and reported once. Failures after retries say how many attempts were made, the HTTP status, the server code and the payload size.

**Server side.** A broken database connection during result processing answers `503 DATABASE_UNAVAILABLE` (`retryable: true`), not a generic 500. Other errors keep `500 RESULTS_PROCESSING_FAILED` and log the error with its stack. The read-only planner comparison (`compareScrapedRatesWithActive`) replays on a new connection after a break, up to twice. Production 500s on the flipkart payloads (4, 5, 7, 8 and 9 Dec) are consistent with breaks on the database connection: the same code processed shopsy payloads and flipkart payloads of the same deployment.

**Saved cookies after a sign-in.** Puppeteer's `page.setCookie` first sends `Network.deleteCookies`, so `desktop/cookieRestore.js` applies cookies only to an open page. After a manual sign-in the sign-in window closes itself as soon as its cookies are saved (`externalSessionExpiry` closes the external session and returns `{ signedIn: true }`). The scrape then reopens the same profile hidden and restores the saved cookie snapshot onto that fresh page before its first navigation, so a closed window no longer ends the run. Before navigation, a closed page is skipped.

**Historical backfill.** `desktop/historicalBackfill.js` reads the Seller Hub rate card for past dates through the portal's date filter. Weekly samples come first; every interval whose two ends differ is bisected until each change is pinned to the first day the portal shows it. The 1 Nov to 9 Dec range needs about nine scrapes instead of thirty-nine daily ones. Each date is reported as a manual full-scope run with its own `localDate`, so the server compares it with the rows active on that date and auto-applies complete changes (`effective_date_source = observed`, the date being the portal's own date filter). The fingerprint ignores the empty `₹0 - ₹0` commission placeholder. The queue is `backfill-request.json` in the worker's data folder; the scheduler takes it, runs one date per tick, and defers to scheduled runs, browser tasks, publications and sign-in. A date that needs a sign-in waits 10 minutes and does not use an attempt; a failed date is retried after 15 minutes and given up after three attempts.

**Limits.** The Seller Hub session expires roughly every three days (4, 7 and 10 Dec). Re-establishing it needs a person: the worker opens the visible sign-in window, and the password and any OTP are entered there. Sign-in is not automated; the window then closes itself once its cookies are saved, so nobody has to close it.

**Retroactive periods never overlap (2026-12-11).** A backfill publish dated in the past caps each inserted row the day before the next later period whose slab overlaps its price range (same scope and non-price keys), even when that later slab is keyed differently — the 1 Nov bands inserted on 10 Dec no longer stay open beside the 9 Dec single slabs (`rateCardObservationPlan.js`, `backend/tests/rateCardRetroOverlap.test.js`). A retroactive `rate_card_versions` row likewise gets `effective_to` the day before the next published version, so published version periods partition instead of overlapping.

**Same value, no rewrite (2026-12-10).** The planner compares each portal row with the active row that has the same identity (category, brand, slab and fulfilment keys) and writes only rows whose values differ. An open-ended ceiling is one band: `keyValue` in `backend/services/rateCardObservationPlan.js` maps `price_max` 999999 to 10000000 for identity, so a band the portal did not change is no longer closed and re-inserted. Regression test: `backend/tests/rateCardCeilingIdentity.test.js`. A read-only replay of the 9 Dec publish (pre-publish state rebuilt from the database and the version's `changeLog`, the 20:23 snapshot as input) gave 655 diffs before this change and 591 after: 22 same-value remove/add pairs disappeared (flipkart commission 17, flipkart collection 1, shopsy commission 4), and 20 reverse-shipping remove/add pairs became one `MODIFIED` change each, with real fee differences. Open decision: the legacy tier-keyed fixed-fee rows (`BRONZE`, `SILVER`, `GOLD`, `DIAMOND`) carry the same rates as the portal's `NON_FBF` and `FBF` rows, but the impact engine (`backend/services/rateCardImpact.js`) matches fixed-fee rows by fulfilment, so the tier rows could not match an order there. They were closed and re-inserted once on 9 Dec; that key change is the only same-value write still made.

**Seller Hub session in the web app (2026-12-10).** Each heartbeat carries `metadata.sellerHub` (`desktop/sellerHubSessionReport.js`, `sellerHubHeartbeatMetadata` in `desktop/main.js`): the session state, the cookie count, each cookie's name, domain and expiry, and the backfill counts. The scraper and the sign-in write the report when they save cookies, so the heartbeat never decrypts the vault. Cookie values never leave the desktop: `sanitizeCookies` drops them, and the server (`sanitizeWorkerMetadata` in `backend/routes/workerJobs.js`) keeps only the allow-listed fields and caps the list at 60 cookies. The web app shows the report in the Seller Hub session panel on Rate Cards (`frontend/src/components/SellerHubSessionPanel.jsx`, admin only). Controls (request sign-in, pause and resume the backfill) are not in this increment.

## Schema

Migration `2026.12.ratecard-monitoring-1` (`backend/db/rateCardMonitoringMigration.js`,
via `runVersionedMigration`, no `CURRENT_SCHEMA_VERSION` bump), additive and idempotent:
`rate_card_extractions` gains `content_hash`, `effective_date`, `effective_date_source`,
`plan_fingerprint`, `approval_status`, `approved_by`, `approved_at`, `alerted_at`,
`decision_log`, status `rejected`, unique `(marketplace, seller_account,
extraction_date, content_hash)`; `rate_card_notification_log` gains `dedupe_key`
(unique), `attempts`, `next_attempt_at`. `saveRateCardExtraction` falls back to the
old columns on a database that has not applied it yet.

## Tests

`backend/tests/rateCardMonitoringPipeline.test.js` runs the chain on an isolated
PostgreSQL schema (`RATECARD_TEST_DATABASE_URL`, the CI service): baseline, 1/2/3/4 Nov
timeline, repeats, failed and partial runs, approval gates, retroactive and future
effective dates, history for old orders, atomic rollback, forced mid-publish failure,
alert dedupe/retry/backoff, sweeper, migration idempotency.
`rateCardMonitoringUnit.test.js` covers the pure rules and the desktop/backend copy
drift guard; `desktop/tests/test_daily_validation.js` covers the desktop copy.

## Known limits

- The desktop CLI worker (`worker.js`) is a preview path that reads the published
  database; the real extraction is the Electron job flow.
- New-fee detection in payment files covers Flipkart only. Myntra, Amazon and Meesho uploads do
  not flag unknown fee columns yet; the Myntra logistics extractor is capture+verify
  only (below) and does not publish.
- Myntra portal recon (2026-12-17, from the portal's public static assets; no login
  attempted): `partnerportal.myntra.com` 301-redirects to `partners.myntrainfo.com`
  (SPA, reCAPTCHA on sign-in, so manual sign-in in the persistent Chrome profile stays
  the only entry). The public webpack bundles contain a `RateCards` module and a
  `TermsAndCommissions` module: data comes from
  `${apiRoot}/api/partners/rate-cards/ratecard/user?<filters>` (requires a store id)
  and `${apiRoot}/ratecard/search?<query>`, card types carry `businessType`
  (B2B: JIT/ORSOR/MFB; B2C: FBM/PPMP/SMART_ASSIST), `partnerType` and `commissionType`,
  and the Excel download (`TermsAndCommissions/utils/rateCardExcel.js`) emits sheets
  `Commission Fee`, `Fixed Fee`, `Seller Marketing Fee` and `Promotion Charges` — no
  collection/reverse-shipping/pick-and-pack sheets. The extractor plan is therefore a
  same-origin `page.evaluate` fetch (or the Excel job) inside the signed-in portal
  page, reusing the Flipkart publish pipeline; the query parameters, response fields
  and per-account values still need one signed-in session (VB 10708 / EJ 45833 kept
  strictly separate) or a sample export before any rates are seeded. The seed writer is built and tested (`seedMyntraLogisticsToDb`, `POST /api/rate-card/myntra-logistics/seed`, plus the `backend/scripts/seed_myntra_logistics.js` capture CLI with `--dry-run` and the admin paste-text panel on Rate Cards → Myntra); VB values were captured 2026-12-18 from a signed-in portal session and dry-verified
(Nov-2026 card 136 rows; Apr–Oct-2026 card 181 rows); EJ values captured the same day
from its own signed-in session (45833) are byte-identical documents (same sha256) and
dry-verify to the same 136/181 rows; both accounts were seeded into production on
2026-12-18 through the admin paste-text panel (136+181 rows each; the direct DB port
is unreachable from the operator machine) after migration
`2026.12.myntra-logistics-zone-1` (#184) widened the zone check for the unzoned
air/recall/IWIT families the first attempt tripped. The daily path is built: `desktop/myntraLogisticsCapture.js`
(`node desktop/worker.js --marketplace=myntra_vb|myntra_ej`) asserts the boot seller/store,
downloads the two enabled Logistics PDFs through `getDownloadUrl`, verifies the `%PDF`
magic and sha256, compares against the last staged report (`new|changed|unchanged`), and
stages PDFs + report only — parsing/seeding still go through the seed CLI or the admin
paste-text panel after review. The keeping
  schema now exists: additive `rc_myntra_logistics_fee` (migration
  `2026.12.myntra-logistics-fees-1`) plus the pure parser/pricing service
  `backend/services/myntraLogisticsRates.js` — level-based fees are never encoded
  as weight slabs, fixed-fee bands reuse `rc_fixed_fee` half-open, and the printed
  collection range stays unpriced until verified (see `docs/MYNTRA_HANDOFF.md`).
- A Linux desktop without a tray (GNOME without AppIndicator) cannot show the tray icon; launching
  the app again brings the window back.
- There is no page for fee signals yet; they arrive as alerts and through the API.
- WhatsApp needs a provider webhook; without one the channel logs `skipped`.
