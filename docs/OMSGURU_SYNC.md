# OMSGuru SKU mapping sync

Fills the gaps in the SKU master from [OMSGuru](https://app.swaggerhub.com/apis/ketan9/OMSGuruAPI/1.0.1): which
marketplace seller SKU belongs to which VB EXPORT SKU. Read-only on the OMSGuru side.

## What one run does

1. `GET list_channels`, `GET skus`, then `POST list_channel_listings` for every channel company.
2. Maps each listing's seller SKU (`sku_name`, the value on the order) to the code of its OMSGuru master SKU, which is
   our `vb_export_sku`. Every master code also maps to itself.
3. Inserts the mappings that are **missing** into `sku_master` (marketplace `all`), copying category, COGS and weight
   slab from `vb_sku_master`, and links the orders of those new mappings that had no VB EXPORT SKU.

It never changes or deletes an existing mapping. It never guesses:

| Case | Result |
|---|---|
| The master SKU has no category in `vb_sku_master` (or is not there) | Not mapped; listed under "needs category" |
| One seller SKU points at two master SKUs | Not mapped; listed under "conflicting listings" |
| A seller SKU equals a master code but points at another master | Not mapped; listed as a conflict |
| A listing has no seller SKU or no master | Counted as `unlinked` |

OMSGuru returns **no category** on any read endpoint, so categories always come from our SKU master. To categorise new
SKUs, use Profit & Loss → COGS & weight slabs → **Download SKUs to fix**, fill `VB Export Product Category` on the first
sheet and upload the file on the same tab; the next run maps their listings.

If any request fails, the run is marked `error` and the SKU master is not touched.

## Running it

| | |
|---|---|
| Weekly | `OMSGURU_SYNC_ENABLED=true` with both credentials. A failed or interrupted run is retried after 6 hours |
| By hand | **Sync now** on the COGS & weight slabs tab, or `POST /api/omsguru-sync/run` (operator, admin) |
| State | `GET /api/omsguru-sync/status`, table `omsguru_sync_runs` (migration `2027.01.omsguru-sync-1`) |
| File | `GET /api/omsguru-sync/needs-category.xlsx` |

OMSGuru allows 60 requests per 5 minutes at 100 rows each, about 1,200 rows a minute, so a full run takes a few hours.
A deploy or restart interrupts it; it starts again from the beginning.

## Credentials

`OMSGURU_API_KEY` and `OMSGURU_CLIENT_ID` (OMSGuru profile page). Production: add both as GitHub Secrets and set the
repository variable `OMSGURU_SYNC_ENABLED=true`; the deploy writes them into the VPS `.env`. Without them the sync stays
off and the deploy is unaffected. Do not enable it on a developer machine that reaches the production database.
