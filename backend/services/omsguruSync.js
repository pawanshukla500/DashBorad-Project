// OMSGuru → channel listings and SKU master, gap fill only (docs/OMSGURU_SYNC.md). An existing mapping is never changed.
import { forEachDbBatch } from '../utils/dbBatch.js';
import { invalidateReportCache } from './reportCache.js';
import { featureUnavailable } from './featureReadiness.js';

const BASE_URL = 'https://client.omsguru.com/order_api/';
const CHECK_MS = 10 * 60_000;

export const omsguruConfigured = (env = process.env) =>
  ['OMSGURU_API_KEY', 'OMSGURU_CLIENT_ID'].every(name => String(env[name] || '').trim());
export const omsguruEnabled = (env = process.env) => /^(1|true|yes)$/i.test(String(env.OMSGURU_SYNC_ENABLED || ''));

const wait = ms => new Promise(resolve => setTimeout(resolve, ms).unref?.());
const text = value => String(value ?? '').trim();

/** "Amazon FBA" → amazon, "Flipkart Advantage" → flipkart, "Myntra PPMP" → myntra, "Ajio Api" → ajio. */
export const channelMarketplace = name => text(name).split(/\s+/)[0].toLowerCase() || 'other';

/** Read-only client. Limit: 60 credits, one refilled every 5 s. */
export function omsguruClient({ env = process.env, fetchImpl = fetch, sleep = wait } = {}) {
  const headers = {
    Authorization: `Bearer ${text(env.OMSGURU_API_KEY)}`,
    'Oms-Cid': text(env.OMSGURU_CLIENT_ID),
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

/** Every row after `from` of a cursor-paged list. Anything but a list is a failure, never "end of data". */
async function eachPage(request, label, from, onRows) {
  let lastId = from;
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

function storeSkus(pool, rows) {
  return forEachDbBatch(rows.filter(row => text(row.sku_code)), 4, batch => pool.query(`
    INSERT INTO omsguru_skus (oms_sku_id, sku_code, name, size)
    SELECT * FROM unnest($1::bigint[], $2::text[], $3::text[], $4::text[])
    ON CONFLICT (oms_sku_id) DO UPDATE SET sku_code = EXCLUDED.sku_code, name = EXCLUDED.name, size = EXCLUDED.size
  `, [batch.map(r => r.id), batch.map(r => text(r.sku_code)), batch.map(r => text(r.name)), batch.map(r => text(r.sku_size_code))]));
}

function storeListings(pool, channel, rows) {
  const price = value => (text(value) && Number.isFinite(Number(value)) ? Number(value) : null);
  return forEachDbBatch(rows, 11, batch => pool.query(`
    INSERT INTO omsguru_listings (row_id, channel_id, channel_name, account_name, marketplace, listing_id, seller_sku,
                                  oms_sku_id, title, retail_price, image_url)
    SELECT x.row_id, $1, $2, $3, $4, x.listing_id, x.seller_sku, x.oms_sku_id, x.title, x.retail_price, x.image_url
      FROM unnest($5::bigint[], $6::text[], $7::text[], $8::bigint[], $9::text[], $10::numeric[], $11::text[])
           AS x(row_id, listing_id, seller_sku, oms_sku_id, title, retail_price, image_url)
    ON CONFLICT (row_id) DO UPDATE
      SET channel_name = EXCLUDED.channel_name, account_name = EXCLUDED.account_name, marketplace = EXCLUDED.marketplace,
          listing_id = EXCLUDED.listing_id, seller_sku = EXCLUDED.seller_sku, oms_sku_id = EXCLUDED.oms_sku_id,
          title = EXCLUDED.title, retail_price = EXCLUDED.retail_price, image_url = EXCLUDED.image_url, last_seen_at = NOW()
  `, [
    channel.id, text(channel.channel_name), text(channel.name), channelMarketplace(channel.channel_name),
    batch.map(r => r.id), batch.map(r => text(r.listing_id)), batch.map(r => text(r.sku_name)),
    batch.map(r => Number(r.oms_sku_id) || null), batch.map(r => text(r.title)),
    batch.map(r => price(r.retail_price)), batch.map(r => text(r.img_url)),
  ]));
}

/**
 * Fetch into omsguru_skus / omsguru_listings. 'new' reads only what was added after the newest stored row (which also
 * resumes an interrupted run); 'full' re-reads everything to pick up changed listings.
 */
export async function fetchCatalog(pool, call, mode = 'new', onProgress = async () => {}) {
  const channels = (await call('list_channels'))?.data;
  if (!Array.isArray(channels) || !channels.length) throw new Error('OMSGuru list_channels: no channels returned');
  const newest = async (sql, values) => (mode === 'full' ? 0 : Number((await pool.query(sql, values)).rows[0].id));

  let fetchedSkus = 0;
  let fetchedListings = 0;
  await eachPage(id => call(`skus?last_id=${id}`), 'skus',
    await newest('SELECT COALESCE(max(oms_sku_id), 0) AS id FROM omsguru_skus'), async rows => {
      await storeSkus(pool, rows);
      fetchedSkus += rows.length;
      await onProgress();
    });
  for (const channel of channels) {
    const from = await newest('SELECT COALESCE(max(row_id), 0) AS id FROM omsguru_listings WHERE channel_id = $1', [channel.id]);
    await eachPage(id => call('list_channel_listings', { last_id: id, channel_company_id: channel.id }),
      `listings of channel ${channel.id}`, from, async rows => {
        await storeListings(pool, channel, rows);
        fetchedListings += rows.length;
        await onProgress();
      });
  }
  return { channels: channels.length, fetchedSkus, fetchedListings };
}

/**
 * [seller SKU, master code] pairs. A seller SKU that points at two masters, on one marketplace or across them, is a
 * conflict and is not mapped. A master code maps to itself unless a listing under that code points elsewhere.
 */
export function planMappings(masterCodes, rows) {
  const codes = new Map(masterCodes.map(code => [code.toLowerCase(), code]));
  const targets = new Map([...codes.values()].map(code => [code, new Set([code.toLowerCase()])]));
  const conflicts = new Map();
  const marketplaces = new Map(); // seller SKU → marketplaces that list it
  for (const row of rows) {
    const listing = text(row.seller_sku);
    const master = text(row.sku_code).toLowerCase();
    if (!listing || !codes.has(master)) continue;
    marketplaces.set(listing, (marketplaces.get(listing) || new Set()).add(row.marketplace));
    if (codes.has(listing.toLowerCase()) && listing.toLowerCase() !== master) {
      conflicts.set(listing, new Set([...(conflicts.get(listing) || []), listing.toLowerCase(), master]));
      continue;
    }
    if (!targets.has(listing)) targets.set(listing, new Set());
    targets.get(listing).add(master);
  }

  const mappings = [];
  for (const [listing, found] of targets) {
    if (found.size === 1 && !conflicts.has(listing)) mappings.push([listing, codes.get([...found][0])]);
    else conflicts.set(listing, new Set([...(conflicts.get(listing) || []), ...found]));
  }
  return {
    mappings,
    conflicts: [...conflicts].map(([listing, found]) => ({
      listing, marketplaces: [...(marketplaces.get(listing) || [])], masters: [...found].map(code => codes.get(code) || code),
    })),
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

/**
 * Meesho records the SKU and the size separately, while VB EXPORT SKUs are per size: link an unlinked order through the
 * mapping of "<sku>_<size>". An order with no size, or whose size changed, is left alone.
 */
export async function linkSizedOrders(pool) {
  const { rowCount } = await pool.query(`
    UPDATE orders o
       SET vb_export_sku = sm.master_sku,
           vb_export_category = COALESCE(NULLIF(o.vb_export_category, ''), sm.category)
      FROM meesho_suborder_rollup r
     CROSS JOIN LATERAL (
       SELECT s.master_sku, s.category FROM sku_master s
        WHERE s.listing_sku = r.sku || '_' || r.latest_size AND s.marketplace IN ('meesho', 'all')
        ORDER BY (s.marketplace = 'all') LIMIT 1
     ) sm
     WHERE o.marketplace = 'meesho' AND r.suborder_no = o.order_item_id AND r.seller_account = o.seller_account
       AND r.sku = o.sku AND r.original_size IS NOT DISTINCT FROM r.latest_size
       AND COALESCE(o.vb_export_sku, '') = ''
       AND NOT EXISTS (SELECT 1 FROM sku_master own WHERE own.listing_sku = o.sku AND own.marketplace IN ('meesho', 'all'))
  `);
  return rowCount || 0;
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

// The VB EXPORT SKU a listing resolves to in this app: the marketplace's own mapping first, then 'all'.
const LISTING_MASTER = `LEFT JOIN LATERAL (
    SELECT s.master_sku FROM sku_master s WHERE s.listing_sku = l.seller_sku AND s.marketplace IN (l.marketplace, 'all')
     ORDER BY (s.marketplace = 'all') LIMIT 1) m ON true`;

async function marketplaceTotals(pool) {
  const { rows } = await pool.query(`
    SELECT l.marketplace, count(*)::int AS listings, count(m.master_sku)::int AS linked
      FROM omsguru_listings l ${LISTING_MASTER}
     GROUP BY 1 ORDER BY 2 DESC`);
  return rows;
}

export async function listListings(pool, { marketplace = '', search = '', page = 1, pageSize = 50 } = {}) {
  const like = search ? `%${search.replace(/[\\%_]/g, '\\$&')}%` : '';
  const from = `FROM omsguru_listings l
      LEFT JOIN omsguru_skus k ON k.oms_sku_id = l.oms_sku_id
      ${LISTING_MASTER}
      LEFT JOIN vb_sku_master v ON v.vb_export_sku = m.master_sku
     WHERE ($1 = '' OR l.marketplace = $1)
       AND ($2 = '' OR l.seller_sku ILIKE $2 OR l.listing_id ILIKE $2 OR k.sku_code ILIKE $2 OR m.master_sku ILIKE $2)`;
  const [rows, total] = await Promise.all([
    pool.query(`SELECT l.row_id, l.marketplace, l.account_name, l.listing_id, l.seller_sku, m.master_sku AS vb_export_sku,
                       k.sku_code AS omsguru_sku, v.category, l.title, l.retail_price::float AS retail_price, l.image_url, l.last_seen_at
                  ${from} ORDER BY l.marketplace, l.seller_sku, l.row_id LIMIT $3 OFFSET $4`,
    [marketplace, like, pageSize, (page - 1) * pageSize]),
    pool.query(`SELECT count(*)::int AS total ${from}`, [marketplace, like]),
  ]);
  return { data: rows.rows, total: total.rows[0].total, page, pageSize };
}

/** Claim the single running slot. A run whose process died stops its heartbeat and is closed here. */
export async function startRun(pool, trigger, mode = 'new') {
  await pool.query(`UPDATE omsguru_sync_runs SET status = 'error', error_msg = 'Interrupted before it finished.', finished_at = NOW()
                     WHERE status = 'running' AND heartbeat_at < NOW() - interval '15 minutes'`);
  const { rows } = await pool.query(
    `INSERT INTO omsguru_sync_runs (trigger, mode, status) VALUES ($1, $2, 'running') ON CONFLICT DO NOTHING RETURNING id, mode`,
    [trigger, mode]);
  return rows[0] ?? null;
}

/** Fetch, map and record one run. Mappings are added only after the whole fetch succeeded. */
export async function finishRun(pool, { id, mode }, { call = omsguruClient(), log = console } = {}) {
  const beat = () => pool.query('UPDATE omsguru_sync_runs SET heartbeat_at = NOW() WHERE id = $1', [id]);
  try {
    const fetched = await fetchCatalog(pool, call, mode, beat);
    await beat();
    const masters = (await pool.query('SELECT sku_code FROM omsguru_skus')).rows.map(row => row.sku_code);
    if (!masters.length) throw new Error('OMSGuru skus: no master SKUs returned');
    const { rows } = await pool.query(`SELECT l.marketplace, l.seller_sku, k.sku_code
                                         FROM omsguru_listings l JOIN omsguru_skus k ON k.oms_sku_id = l.oms_sku_id`);
    const { mappings, conflicts } = planMappings(masters, rows);
    const needsCategory = await mastersNeedingCategory(pool, masters);
    const { added, ordersLinked } = await applyMappings(pool, mappings);
    const sizedOrdersLinked = await linkSizedOrders(pool);
    const summary = {
      ...fetched, masterSkus: masters.length, added, ordersLinked: ordersLinked + sizedOrdersLinked, sizedOrdersLinked,
      needsCategory: needsCategory.length, conflicts: conflicts.length, marketplaces: await marketplaceTotals(pool),
    };
    await pool.query(
      `UPDATE omsguru_sync_runs SET status = 'ok', finished_at = NOW(), summary = $2, needs_category = $3, conflicts = $4 WHERE id = $1`,
      [id, JSON.stringify(summary), JSON.stringify(needsCategory), JSON.stringify(conflicts)]);
    if (added || summary.ordersLinked) invalidateReportCache();
    log.log?.(`[omsguru] run ${id} (${mode}): ${added} mappings added, ${summary.ordersLinked} orders linked, ${needsCategory.length} SKUs need a category.`);
    return summary;
  } catch (error) {
    await pool.query(`UPDATE omsguru_sync_runs SET status = 'error', finished_at = NOW(), error_msg = $2 WHERE id = $1`,
      [id, String(error.message).slice(0, 500)]);
    throw error;
  }
}

/** The most recent 01:00 IST (19:30 UTC). */
export function lastNightSlot(now = new Date()) {
  const slot = new Date(now);
  slot.setUTCHours(19, 30, 0, 0);
  if (slot > now) slot.setUTCDate(slot.getUTCDate() - 1);
  return slot;
}

/**
 * Nightly: 'new' once after each 01:00 IST, 'full' instead once a week. A failed or interrupted run is retried after
 * three hours. Null when nothing is due.
 */
export async function dueMode(pool, now = new Date()) {
  const { rows } = await pool.query(`
    SELECT EXISTS (SELECT 1 FROM omsguru_sync_runs WHERE (status = 'ok' AND started_at >= $1) OR started_at > $2) AS waiting,
           EXISTS (SELECT 1 FROM omsguru_sync_runs WHERE status = 'ok' AND started_at < $3) AS week_old,
           EXISTS (SELECT 1 FROM omsguru_sync_runs WHERE status = 'ok' AND mode = 'full' AND started_at >= $3) AS recent_full
  `, [lastNightSlot(now), new Date(now - 3 * 3_600_000), new Date(now - 7 * 86_400_000)]);
  const { waiting, week_old: weekOld, recent_full: recentFull } = rows[0];
  if (waiting) return null;
  return weekOld && !recentFull ? 'full' : 'new';
}

export function startOmsguruScheduler({ pool, runInBackground, env = process.env, log = console }) {
  // Off unless switched on: a developer machine with the keys in .env must not write to the shared database by itself.
  if (!omsguruEnabled(env) || !omsguruConfigured(env)) return null;
  const tick = async () => {
    if (featureUnavailable('omsguru-sync')) return;
    try {
      const mode = await dueMode(pool);
      const run = mode && await startRun(pool, 'schedule', mode);
      if (run) runInBackground('omsguru-sync', () => finishRun(pool, run, { call: omsguruClient({ env }), log }));
    } catch (error) {
      log.warn?.('[omsguru] schedule check failed:', error.message);
    }
  };
  const timer = setInterval(tick, CHECK_MS);
  timer.unref?.();
  setTimeout(tick, 2 * 60_000).unref?.();
  return timer;
}
