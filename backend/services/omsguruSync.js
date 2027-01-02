// OMSGuru → SKU master, gap fill only (docs/OMSGURU_SYNC.md). An existing mapping is never changed.
import { forEachDbBatch } from '../utils/dbBatch.js';
import { invalidateReportCache } from './reportCache.js';
import { featureUnavailable } from './featureReadiness.js';

const BASE_URL = 'https://client.omsguru.com/order_api/';
const CHECK_MS = 30 * 60_000;

export const omsguruConfigured = (env = process.env) =>
  ['OMSGURU_API_KEY', 'OMSGURU_CLIENT_ID'].every(name => String(env[name] || '').trim());
export const omsguruEnabled = (env = process.env) => /^(1|true|yes)$/i.test(String(env.OMSGURU_SYNC_ENABLED || ''));

const wait = ms => new Promise(resolve => setTimeout(resolve, ms).unref?.());

/** Read-only client. Limit: 60 credits, one refilled every 5 s. */
export function omsguruClient({ env = process.env, fetchImpl = fetch, sleep = wait } = {}) {
  const headers = {
    Authorization: `Bearer ${String(env.OMSGURU_API_KEY || '').trim()}`,
    'Oms-Cid': String(env.OMSGURU_CLIENT_ID || '').trim(),
    Accept: 'application/json',
  };
  return async function call(path, body) {
    for (let attempt = 1; ; attempt++) {
      let res;
      try {
        res = await fetchImpl(BASE_URL + path, {
          method: body ? 'POST' : 'GET', headers, body: body && new URLSearchParams(body), signal: AbortSignal.timeout(60_000),
        });
      } catch (error) {
        if (attempt >= 5) throw new Error(`OMSGuru ${path.split('?')[0]}: ${error.cause?.code || error.name}`);
        await sleep(5000 * attempt);
        continue;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 5) {
        await sleep((Number(res.headers.get('retry-after')) || 5 * attempt) * 1000);
        continue;
      }
      if (!res.ok) throw new Error(`OMSGuru ${path.split('?')[0]}: HTTP ${res.status}`);
      const json = await res.json();
      if (Number(res.headers.get('x-oms-remaining') ?? 60) < 3) await sleep(10_000);
      return json;
    }
  };
}

/** Every row of a cursor-paged list. Anything but a list is a failure, never "end of data". */
async function eachPage(request, label, onRows) {
  let lastId = 0;
  for (;;) {
    const json = await request(lastId);
    const rows = Array.isArray(json) ? json : json?.data;
    if (!Array.isArray(rows) || json?.success === false) throw new Error(`OMSGuru ${label}: unexpected response`);
    if (!rows.length) return;
    const next = Math.max(...rows.map(row => Number(row.id)));
    if (!(next > lastId)) throw new Error(`OMSGuru ${label}: the page cursor did not advance`);
    lastId = next;
    await onRows(rows);
  }
}

const text = value => String(value ?? '').trim();

/**
 * Master SKU codes plus every channel listing's seller SKU → master code. A seller SKU that points at two
 * masters is a conflict and is not mapped. A master code always maps to itself.
 */
export async function collectMappings(call, onProgress = async () => {}) {
  const channels = (await call('list_channels'))?.data;
  if (!Array.isArray(channels) || !channels.length) throw new Error('OMSGuru list_channels: no channels returned');

  const masters = new Map(); // OMS sku id → master code
  await eachPage(id => call(`skus?last_id=${id}`), 'skus', async rows => {
    for (const row of rows) if (text(row.sku_code)) masters.set(String(row.id), text(row.sku_code));
    await onProgress();
  });
  if (!masters.size) throw new Error('OMSGuru skus: no master SKUs returned');

  const codes = new Map([...masters.values()].map(code => [code.toLowerCase(), code]));
  const targets = new Map([...masters.values()].map(code => [code, new Set([code.toLowerCase()])]));
  const conflicts = new Map();
  let listings = 0;
  let unlinked = 0;
  for (const channel of channels) {
    await eachPage(id => call('list_channel_listings', { last_id: id, channel_company_id: channel.id }), `listings of channel ${channel.id}`, async rows => {
      for (const row of rows) {
        listings++;
        const listing = text(row.sku_name);
        const master = masters.get(String(row.oms_sku_id))?.toLowerCase();
        if (!listing || !master) { unlinked++; continue; }
        if (codes.has(listing.toLowerCase()) && listing.toLowerCase() !== master) {
          conflicts.set(listing, new Set([...(conflicts.get(listing) || []), listing.toLowerCase(), master]));
          continue;
        }
        if (!targets.has(listing)) targets.set(listing, new Set());
        targets.get(listing).add(master);
      }
      await onProgress();
    });
  }

  const mappings = [];
  for (const [listing, found] of targets) {
    if (found.size === 1) mappings.push([listing, codes.get([...found][0])]);
    else conflicts.set(listing, new Set([...(conflicts.get(listing) || []), ...found]));
  }
  return {
    channels: channels.length,
    masterSkus: [...codes.values()],
    listings,
    unlinked,
    mappings,
    conflicts: [...conflicts].map(([listing, found]) => ({ listing, masters: [...found].map(code => codes.get(code) || code) })),
  };
}

// Masters that carry a category; matched without case, stored with our spelling.
const CATEGORISED_MASTERS = `SELECT DISTINCT ON (lower(vb_export_sku)) vb_export_sku, category, cogs, weight_slab, product_name
  FROM vb_sku_master WHERE NULLIF(category, '') IS NOT NULL ORDER BY lower(vb_export_sku), vb_export_sku`;

/** Insert missing listing mappings and, in the same statement, link the orders of those new mappings that had none. */
export async function applyMappings(pool, mappings) {
  let added = 0;
  let ordersLinked = 0;
  await forEachDbBatch(mappings, 2, async batch => {
    const { rows } = await pool.query(`
      WITH added AS (
        INSERT INTO sku_master (master_sku, marketplace, listing_sku, category, cogs, weight_slab, product_name)
        SELECT v.vb_export_sku, 'all', x.listing, v.category, v.cogs, v.weight_slab, v.product_name
          FROM unnest($1::text[], $2::text[]) AS x(listing, master)
          JOIN (${CATEGORISED_MASTERS}) v ON lower(v.vb_export_sku) = lower(x.master)
         WHERE NOT EXISTS (SELECT 1 FROM sku_master s WHERE s.listing_sku = x.listing)
        ON CONFLICT (marketplace, listing_sku) DO NOTHING
        RETURNING master_sku, listing_sku, category
      ), linked AS (
        UPDATE orders o
           SET vb_export_sku = a.master_sku,
               vb_export_category = COALESCE(NULLIF(o.vb_export_category, ''), a.category)
          FROM added a
         WHERE o.sku = a.listing_sku AND COALESCE(o.vb_export_sku, '') = ''
        RETURNING 1
      )
      SELECT (SELECT count(*) FROM added)::int AS added, (SELECT count(*) FROM linked)::int AS linked
    `, [batch.map(([listing]) => listing), batch.map(([, master]) => master)]);
    added += rows[0].added;
    ordersLinked += rows[0].linked;
  });
  return { added, ordersLinked };
}

export async function mastersNeedingCategory(pool, codes) {
  const { rows } = await pool.query(`
    SELECT x.sku FROM unnest($1::text[]) AS x(sku)
     WHERE NOT EXISTS (SELECT 1 FROM vb_sku_master v
                        WHERE lower(v.vb_export_sku) = lower(x.sku) AND NULLIF(v.category, '') IS NOT NULL)
     ORDER BY 1
  `, [codes]);
  return rows.map(row => row.sku);
}

/** Claim the single running slot. A run whose process died stops its heartbeat and is closed here. */
export async function startRun(pool, trigger) {
  await pool.query(`UPDATE omsguru_sync_runs SET status = 'error', error_msg = 'Interrupted before it finished.', finished_at = NOW()
                     WHERE status = 'running' AND heartbeat_at < NOW() - interval '15 minutes'`);
  const { rows } = await pool.query(
    `INSERT INTO omsguru_sync_runs (trigger, status) VALUES ($1, 'running') ON CONFLICT DO NOTHING RETURNING id`, [trigger]);
  return rows[0]?.id ?? null;
}

/** Fetch, map and record one run. Nothing is written to the SKU master unless the whole fetch succeeded. */
export async function finishRun(pool, id, { call = omsguruClient(), log = console } = {}) {
  const beat = () => pool.query('UPDATE omsguru_sync_runs SET heartbeat_at = NOW() WHERE id = $1', [id]);
  try {
    const found = await collectMappings(call, beat);
    await beat();
    const needsCategory = await mastersNeedingCategory(pool, found.masterSkus);
    const { added, ordersLinked } = await applyMappings(pool, found.mappings);
    const summary = {
      channels: found.channels, masterSkus: found.masterSkus.length, listings: found.listings, unlinked: found.unlinked,
      added, ordersLinked, needsCategory: needsCategory.length, conflicts: found.conflicts.length,
    };
    await pool.query(
      `UPDATE omsguru_sync_runs SET status = 'ok', finished_at = NOW(), summary = $2, needs_category = $3, conflicts = $4 WHERE id = $1`,
      [id, JSON.stringify(summary), JSON.stringify(needsCategory), JSON.stringify(found.conflicts)]);
    if (added || ordersLinked) invalidateReportCache();
    log.log?.(`[omsguru] run ${id}: ${added} mappings added, ${ordersLinked} orders linked, ${needsCategory.length} SKUs need a category.`);
    return summary;
  } catch (error) {
    await pool.query(`UPDATE omsguru_sync_runs SET status = 'error', finished_at = NOW(), error_msg = $2 WHERE id = $1`,
      [id, String(error.message).slice(0, 500)]);
    throw error;
  }
}

/** Due weekly; a failed or interrupted run is retried after six hours. */
export async function syncIsDue(pool) {
  const { rowCount } = await pool.query(`SELECT 1 FROM omsguru_sync_runs
     WHERE (status = 'ok' AND started_at > NOW() - interval '7 days') OR started_at > NOW() - interval '6 hours' LIMIT 1`);
  return !rowCount;
}

export function startOmsguruScheduler({ pool, runInBackground, env = process.env, log = console }) {
  // Off unless switched on: a developer machine with the keys in .env must not write to the shared database by itself.
  if (!omsguruEnabled(env) || !omsguruConfigured(env)) return null;
  const tick = async () => {
    if (featureUnavailable('omsguru-sync')) return;
    try {
      if (!(await syncIsDue(pool))) return;
      const id = await startRun(pool, 'schedule');
      if (id) runInBackground('omsguru-sync', () => finishRun(pool, id, { call: omsguruClient({ env }), log }));
    } catch (error) {
      log.warn?.('[omsguru] schedule check failed:', error.message);
    }
  };
  const timer = setInterval(tick, CHECK_MS);
  timer.unref?.();
  setTimeout(tick, 2 * 60_000).unref?.();
  return timer;
}
