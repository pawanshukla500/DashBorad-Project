# OMSGuru channel listing and SKU sync

Fetches every channel listing from [OMSGuru](https://app.swaggerhub.com/apis/ketan9/OMSGuruAPI/1.0.1) and fills the
gaps in the SKU master: which marketplace seller SKU belongs to which VB EXPORT SKU. Read-only on the OMSGuru side.

## What one run does

1. **Fetch** `list_channels`, `skus` and `list_channel_listings` for every channel. Stored in `omsguru_skus` and
   `omsguru_listings`: channel, marketplace, seller account, listing ID, seller SKU, master SKU, title, price, image.
2. **Map** each seller SKU (`sku_name`, the value on the order) to the code of its OMSGuru master SKU, which is our
   `vb_export_sku`. A master code also maps to itself, unless a listing under that code points at another master.
3. **Fill** the mappings that are missing from `sku_master` (marketplace `all`), with category, COGS and weight slab from
   `vb_sku_master`, and link the orders of those new mappings that had no VB EXPORT SKU.
4. **Meesho sizes.** Meesho orders keep the SKU and the size apart (`BT218-Cat-Light Blue` + `S`), while VB EXPORT SKUs
   are per size. An unlinked order is linked through the mapping of `<sku>_<size>`.

It never changes or deletes an existing mapping, and it never guesses:

| Case | Result |
|---|---|
| The master SKU has no category in `vb_sku_master` (or is not there) | Not mapped; listed under "needs category" |
| One seller SKU points at two master SKUs, on one marketplace or across them | Not mapped; listed under "conflicting listings" |
| A seller SKU equals a master code but points at another master | Not mapped; listed as a conflict |
| A Meesho order has no size, or its size changed | Left unlinked |
| A listing has no seller SKU or no master | Stored and shown as "Not mapped" |

OMSGuru returns **no category** on any read endpoint, so categories always come from our SKU master. To categorise new
SKUs, use Profit & Loss → COGS & weight slabs → **Download SKUs to fix**, fill `VB Export Product Category` on the first
sheet and upload the file on the same tab; the next run maps their listings.

If any request fails, the run is marked `error` and no mapping is added. Listings already fetched are kept.

## Running it

| | |
|---|---|
| Nightly | After 1 AM IST, reading only listings and SKUs added since the last run. Needs `OMSGURU_SYNC_ENABLED=true` with both credentials. A failed or interrupted run is retried after 3 hours |
| Weekly | One of the nightly runs re-reads everything, to pick up listings that were changed |
| By hand | **Sync now** on the COGS & weight slabs tab, or `POST /api/omsguru-sync/run` (operator, admin; `mode: "full"` re-reads everything) |
| See it | Same tab: counts per marketplace and **Show listings** (`GET /api/omsguru-sync/listings`) |
| State | `GET /api/omsguru-sync/status`, table `omsguru_sync_runs` (migration `2027.01.omsguru-sync-1`) |
| File | `GET /api/omsguru-sync/needs-category.xlsx` |

OMSGuru allows 60 requests per 5 minutes at 100 rows each, about 1,200 rows a minute: the first run and the weekly full
run take one to two hours, a nightly run a few minutes. A deploy or restart interrupts a run; the next one continues
after the last stored listing.

Listings removed in OMSGuru stay in `omsguru_listings`; `last_seen_at` shows when a full run last returned them.

## Credentials

`OMSGURU_API_KEY` and `OMSGURU_CLIENT_ID` (OMSGuru profile page). Production: add both as GitHub Secrets; the deploy
writes them into the VPS `.env` and the nightly sync starts (repository variable `OMSGURU_SYNC_ENABLED=false` turns it
off). Without them the sync stays off and the deploy is unaffected. Do not enable it on a developer machine that reaches
the production database.
