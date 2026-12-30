# Desktop agent

The Electron app in `desktop/` runs unattended on an operator PC. It reads rate cards from the
signed-in marketplace portals and delivers them to ReconCentral. This page covers how it survives
outages, expired sign-ins and restarts, and how to watch it. Rate-card rules themselves are in
[`RATE_CARD_FEE_MONITORING.md`](RATE_CARD_FEE_MONITORING.md).

## What it syncs

| Target | Source | When | Server result |
|---|---|---|---|
| Flipkart, Shopsy rate cards | Seller Hub | daily at the configured time (12:00 default) | extraction pipeline, versions, alerts |
| Myntra VB, Myntra EJ logistics rate cards (PDF) | Partner portal | daily, each account on its own attempts | stored document and run record; a person reviews and seeds the rates |

It does **not** download order, return, payment or settlement reports. Those are still uploaded on
Data & Setup → Uploads (Amazon is fetched by the server's SP-API sync).

## Delivery queue

Every result is written to `outbox/` in the app's data folder before it is sent
(`desktop/outbox.js`: one file per delivery, written atomically). A delivery is removed only after
the server accepts it. A failed one is retried after 1 minute, doubling to 30 minutes, with no
limit, across app and Windows restarts. A queued file that cannot be read is never sent or deleted:
it counts as waiting and is reported as the last delivery error on the desktop and the web.
When the server answers results with a 500, the error carries the server's reason (first 180
characters), not only "Failed to process job results".

Sending twice is safe:

- `POST /api/worker-jobs` returns the existing job for a repeated idempotency key.
- `POST /api/agent/runs` ignores a repeated `run_key`.
- `POST /api/agent/documents` stores each account's content checksum once. Documents are sent before
  their run record, so a successful run means the files are stored.

## Missed dates

The checkpoint is what PostgreSQL has committed, not what the PC remembers. Every six hours, and
right after a sign-in, the agent asks `GET /api/agent/gaps`: days between the first stored run and
yesterday with no committed Flipkart or Shopsy extraction (at most 62 days, never before
2026-10-27). Those dates go to the existing historical backfill, which reads Seller Hub's rate card
for the date, oldest first. A date is retried at most three times by recovery, then stays listed on
the dashboard. Days with a result still in the queue are not asked for again.

Myntra logistics documents have no date history to backfill: each capture reads the portal's two
latest documents.

## Sign-in

An operator signs in inside the app. When a portal answers that the session is over:

- only that account pauses (`flipkart_shopsy`, `myntra_vb`, `myntra_ej`), and no retry is used up;
- the app shows a banner and a system notification, and the web app shows a banner to analyst,
  operator and admin;
- signing in again resumes its schedule at once and checks for missed dates.

Saved portal cookies stay encrypted on the PC. Signing out of ReconCentral keeps them.

## Web: Data & Setup → Desktop Agent (`/desktop-agent`)

Operators and admins see agents online or offline, account sign-ins, queued results, backfill
progress, last successful sync and missing dates per marketplace, pending and failed jobs, the error
log, rate card versions and captured documents. A failed job or error older than the last successful
sync of its marketplace is folded behind "Show N earlier failures already recovered". **Sync now** / **Retry** create a
`RATE_CARD_SCRAPE` job that a signed-in desktop claims; **Cancel** withdraws one. Admins can
download documents and see the Seller Hub session panel.

## Server

| Route | Role | Purpose |
|---|---|---|
| `GET /api/agent/status` | analyst+ | the dashboard |
| `GET /api/agent/alerts` | analyst+ | sign-ins needed, agent offline |
| `GET /api/agent/gaps` | analyst+ | missed dates |
| `POST /api/agent/runs` | operator, admin | one run's outcome |
| `POST /api/agent/documents` | operator, admin | one captured PDF (10 MB at most; account and seller id must match) |
| `GET /api/agent/documents/:id/download` | admin | the stored file |

Tables `agent_runs` and `agent_documents` (migration `2026.12.desktop-agent-1`, its own feature
readiness); files live in the Firebase Storage bucket. The heartbeat keeps only an allow-list of
agent fields: never cookies, tokens or payloads.

## Tests

- `desktop/tests/desktopAgent.test.js`: outage, restart, deploy 404, sign-in pause, recovery.
- `backend/tests/desktopAgentContract.test.js`: the desktop's real client against the real routes.
- `backend/tests/desktopAgentRoute.test.js` and `desktopAgentPostgres.test.js` (CI PostgreSQL).
- `ratecard-desktop-release.yml` builds, installs and launches the Windows and Linux packages on
  every pull request. The packaged check also loads the browser driver from inside the package.

## Engine and packages

Electron 45 (Chrome 156, Node 24) runs the app; puppeteer-core 25 drives the Chrome installed on the PC.
Run `npm audit` in `desktop/` before a release; it reported 0 issues on 2026-12-30.

- **Is the browser still there?** Ask `browserIsConnected()` (`desktop/browserProcessLifecycle.js`).
  Puppeteer 25 has no `browser.isConnected()`; it has the `browser.connected` getter.
- **Clipboard calls are asynchronous** since Electron 44. Quitting waits for the clear of a copied
  password (`loginHelper.dispose()` returns the promise to wait for).
- **Node 22.12 or newer** is needed to run the app outside Electron (`desktopServer.mjs`, `worker.js`):
  puppeteer-core 25 is an ES module. `released/linux/install-linux.sh` installs Node 22.
- **`overrides` in `desktop/package.json`** lift packages that electron-builder and electron-updater
  still pin to versions with known holes. Remove an override once its parent asks for the fixed version.
- **Not taken yet:** Electron 46 removes the synchronous `safeStorage` calls that keep the sign-in
  (`loadAuthSession`, `saveAuthSession`); puppeteer-core 26 changes clicks and which tabs it reports, so
  it needs a full Seller Hub run first.

## Getting a new version onto the PC

The installed app only changes when a release is published (tag `v<desktop/package.json version>`,
or the workflow's `publish_release` input) or a locally built AppImage is installed
(`cd desktop && npm run build:linux`, output in `released/build/`). Merging to `master` deploys the
server and web app only.

A release is picked up by the Windows app and by the Linux AppImage: each checks GitHub Releases
3 seconds after start and every 30 minutes, shows a notification once per version, downloads only on
**Update Now** and installs only on **Restart to Update**. The release must carry `latest.yml`
(Windows) and `latest-linux.yml` (Linux), and asset names must have no spaces (GitHub renames them,
and the feed then points at a missing file). The AppImage replaces itself only when it runs as an
AppImage (`APPIMAGE` set). A Linux app older than 1.8.32 cannot update itself: swap the file once.
