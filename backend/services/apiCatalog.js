import { RESPONSE_FIELDS } from './apiResponses.js';

/**
 * Every public API endpoint: what it does, the least role it needs and what it takes. One list drives everything, so nothing
 * can drift apart: which endpoints an API key may call (anything not listed is refused), the OpenAPI document, the /docs page
 * and its text for AI agents (services/apiMarkdown.js).
 * backend/tests/apiCatalog.test.js compares it with the routes that are really mounted and the role each really enforces.
 *
 * Entry: [method, path, least role, summary, { query, body, file, params, returns, deprecated, signInOnly }].
 * In query and body, a trailing * marks a required value; a string names a PARAMS entry, { name: text } describes it here.
 */
export const API_KEY_REQUESTS_PER_MINUTE = 60; // Unless the administrator chooses another number for the key.
export const API_KEY_MAX_REQUESTS_PER_MINUTE = 600;
// At most this many API key requests run at once, all keys together; the others wait in line. The pool has 20 connections and
// the server 2 CPUs: without this, one key at full speed held every connection and people in the app waited 12 seconds.
export const API_KEY_REQUESTS_AT_ONCE = 4;

const PARAMS = {
  startDate: { description: 'First day to include, YYYY-MM-DD.', example: '2026-04-01' },
  endDate: { description: 'Last day to include, YYYY-MM-DD.', example: '2026-04-30' },
  marketplace: { description: 'Marketplace key, for example flipkart, shopsy, amazon, meesho, myntra_vb or myntra_ej. Leave it out, or send all, for every marketplace.', example: 'flipkart' },
  sellerAccount: { description: 'Seller account id. Leave it out for every account.' },
  seller_account: { description: 'Seller account id. Leave it out for every account, or for the default account on rate cards.' },
  category: { description: 'Product category. GET /api/filters lists the values in use.' },
  region: { description: 'Customer state or region, as listed by GET /api/filters.' },
  status: { description: 'Order status, as listed by GET /api/filters.' },
  brand: { description: 'Brand name. Spelling variants of one brand count as the same brand.' },
  groupBy: { description: 'Size of each point in the trend.', enum: ['day', 'week', 'month'] },
  month: { description: 'Month, YYYY-MM.', example: '2026-04' },
  page: { type: 'integer', description: 'Page number, starting at 1.' },
  pageSize: { type: 'integer', description: 'Rows on each page. Larger values are cut to the endpoint\'s maximum.' },
  search: { description: 'Text to search for.' },
  settlement_id: { description: 'Amazon settlement id.' },
  basis: { description: 'Which date the from and to range applies to.', enum: ['order', 'return', 'payment'] },
  from: { description: 'First day to include, YYYY-MM-DD.' },
  to: { description: 'Last day to include, YYYY-MM-DD.' },
  portal_account: { description: 'Portal account. Leave it out for every account.' },
  invoice_no: { description: 'Invoice number, or part of one.' },
  limit: { type: 'integer', description: 'The most rows to return.' },
};

const PATH_PARAMS = {
  id: 'Row id, a positive whole number.',
  jobId: 'Job id returned when the upload was accepted.',
  portal: 'One of myntra-jabong, zepto, reliance-ajio, cocoblu.',
  stream: 'One of invoice, payment, payment_advice, return, deduction.',
  type: 'Fee type: commission, fixed_fee, collection_fee, pick_pack, reverse_shipping or franchise_fee.',
  marketplace: 'Marketplace key.',
};

const FILTERS = ['startDate', 'endDate', 'marketplace', 'sellerAccount', 'category', 'region', 'status', 'brand'];
const PAGING = ['page', 'pageSize'];
const ACCOUNT = ['marketplace', 'seller_account'];
const MEESHO_SCOPE = ['basis', 'from', 'to', 'seller_account'];
const SOR_FILTERS = ['portal_account', 'from', 'to', 'invoice_no', { status: 'open, settled or overpaid.' }];
const SKU_BODY = {
  master_sku: 'VB EXPORT SKU. The listing SKU is used when it is blank.', cogs: 'Cost of goods in rupees.', category: 'Product category.',
  product_name: 'Product name.', brand_name: 'Brand name.', weight_slab: 'Weight in kg, a number or a range.', launch_date: 'Launch date, YYYY-MM-DD.',
};
const IMPORT_RESULT = 'Counts of rows inserted, updated and skipped, and the upload history id (`logId`).';
const XLSX = 'An Excel file.';

const GROUPS = [
  ['Service', 'Open to everyone: no key and no sign-in.', [
    ['GET', '/api/health', null, 'Whether the service and its database are up.', { returns: '`status` is `ok`, or `degraded` with HTTP 503 while the database is unavailable.' }],
    ['GET', '/api/openapi.json', null, 'This documentation as an OpenAPI 3.1 document.'],
  ]],
  ['Orders and sales', 'Orders, sales totals and the lists behind the Sales pages.', [
    ['GET', '/api/summary', 'viewer', 'Headline totals: orders, revenue, bank received, refunds, returns and fees.', { query: FILTERS }],
    ['GET', '/api/sales-trend', 'viewer', 'Orders and revenue over time.', { query: ['groupBy', ...FILTERS], returns: 'One point for each period, oldest first. Only the newest has `comparison`.' }],
    ['GET', '/api/top-products', 'viewer', 'Best-selling products by revenue.', { query: [{ limit: 'How many products, up to 100. Default 10.' }, ...FILTERS] }],
    ['GET', '/api/brand-sales', 'viewer', 'Sales, fees and return rate by brand, in total and by marketplace.', { query: FILTERS }],
    ['GET', '/api/brand-top-skus', 'viewer', 'The 25 best-selling SKUs of each brand.', { query: FILTERS }],
    ['GET', '/api/filters', 'viewer', 'Every value the report filters accept: categories, regions, statuses, brands and marketplaces.'],
    ['GET', '/api/orders', 'viewer', 'Order lines, newest first.', { query: [...FILTERS, { includeRc: 'false leaves out the expected fees, which is faster.' }, ...PAGING], returns: '`total` and `data`. Up to 10,000 rows on a page.' }],
    ['GET', '/api/order/:orderItemId', 'viewer', 'One order line in full: its return, every settlement row, and fees charged against the rate card.', { query: ['seller_account'], params: { orderItemId: 'Order item id.' } }],
    ['GET', '/api/search-order', 'viewer', 'Find an order, return or settlement by any of its ids.', { query: [{ 'q*': 'Order id, order item id, tracking id or similar. At least 3 characters.' }] }],
    ['GET', '/api/sku-orders', 'viewer', 'Order lines of one SKU, with its totals. 50 rows on a page.', { query: [{ 'sku*': 'SKU to look up.' }, { skuView: 'listing for a marketplace SKU, master for a VB EXPORT SKU.' }, ...FILTERS, 'page'] }],
    ['GET', '/api/order-items-summary', 'viewer', 'One row for each order line with its return, settlement and cost.', { query: ['startDate', 'endDate', 'marketplace', 'sellerAccount', 'category', { orderId: 'Marketplace order id.' }, ...PAGING], returns: '`rows`, `total`, `page`, `pageSize` and `pages`. Up to 200 rows on a page.' }],
    ['POST', '/api/fetch', 'viewer', 'How many orders, returns and settlement rows are stored.'],
  ]],
  ['Returns', 'Return reports, and the record of what physically came back.', [
    ['GET', '/api/returns', 'viewer', 'Returned order lines.', { query: [...FILTERS, ...PAGING], returns: '`total`, `orders`, `unmatched` and `data`. Up to 10,000 rows on a page.' }],
    ['GET', '/api/return-trend', 'viewer', 'Returns over time.', { query: ['groupBy', ...FILTERS] }],
    ['GET', '/api/return-reasons', 'viewer', 'Returns by reason.', { query: FILTERS }],
    ['GET', '/api/return-types', 'viewer', 'Returns by type: customer return, courier return or cancelled before dispatch.', { query: FILTERS }],
    ['GET', '/api/sku-return-summary', 'viewer', 'Return rate by SKU and month.', { query: [{ skuView: 'listing (default), master or both.' }, ...FILTERS] }],
    ['GET', '/api/returns/tracking', 'viewer', 'Returns with the condition and claim status recorded by hand.', { query: ['marketplace', 'page', 'limit'] }],
    ['POST', '/api/returns/tracking', 'operator', 'Record the condition or claim status of one return.', { body: { 'order_item_id*': 'Order item id of a stored return.', marketplace: 'Marketplace key. Default flipkart.', physical_condition: 'Good, Bad, Damaged, Not Received or Unknown.', spf_status: 'Not Applicable, Applicable, Claimed, Approved, Rejected or Pending.', remarks: 'Up to 4,000 characters.' } }],
    ['GET', '/api/returns/tracking/download', 'viewer', 'Return tracking as an Excel file.', { query: ['marketplace'], returns: XLSX }],
    ['POST', '/api/returns/tracking/upload', 'operator', 'Import return tracking from a file.', { query: ['marketplace'], file: 'file', returns: IMPORT_RESULT }],
    ['POST', '/api/upload/returns-received', 'operator', 'Import the list of returns received at the warehouse.', { file: 'file', returns: IMPORT_RESULT }],
    ['GET', '/api/upload/returns-received/summary', 'viewer', 'Returns received, still missing, good and bad.'],
    ['GET', '/api/upload/returns-received/mismatches', 'viewer', 'Received rows that match no stored return.', { query: PAGING }],
    ['GET', '/api/upload/returns/template', 'viewer', 'Excel sheet for marking returns received, filled in with all returns.', { returns: XLSX }],
    ['GET', '/api/upload/returns/tracker', 'viewer', 'Each return with its receipt, condition and claim status.', { query: ['marketplace', { filter: 'all, not-received, bad or spf-pending.' }, ...PAGING] }],
    ['GET', '/api/upload/spf-summary', 'viewer', 'Seller Protection Fund claims in total.'],
    ['GET', '/api/upload/spf-tracking', 'viewer', 'Seller Protection Fund status of each bad return.', { query: PAGING }],
    ['POST', '/api/upload/spf-mark-received', 'operator', 'Mark Seller Protection Fund claims as paid.', { body: { 'orderItemIds*': 'List of 1 to 1,000 order item ids.', receivedDate: 'Date received, YYYY-MM-DD.', receivedAmount: 'Amount in rupees.', neftId: 'Bank transfer reference.', claimId: 'Claim id.' } }],
  ]],
  ['Profit and loss', 'Profit after marketplace fees and cost of goods.', [
    ['GET', '/api/profit-analysis', 'viewer', 'The profit and loss report: summary, trend, and results by category, SKU, account and zone.', { query: ['groupBy', ...FILTERS] }],
    ['GET', '/api/profit-analysis/unmerged-skus', 'viewer', 'Listing SKUs not yet linked to a VB EXPORT SKU.', { query: FILTERS }],
    ['GET', '/api/fee-breakdown', 'viewer', 'Marketplace fees by type.', { query: FILTERS }],
  ]],
  ['Settlements and statements', 'What each marketplace paid, and when.', [
    ['GET', '/api/settlement/summary', 'viewer', 'Settled sales, fees, refunds and bank received.', { query: FILTERS }],
    ['GET', '/api/settlement/trend', 'viewer', 'Bank received over time.', { query: ['groupBy', 'startDate', 'endDate'] }],
    ['GET', '/api/settlement/unsettled-summary', 'viewer', 'Orders not settled yet, with their amount by category.', { query: FILTERS }],
    ['GET', '/api/settlement/monthly-statement', 'viewer', 'Settlement by payment month.', { query: ['marketplace'] }],
    ['GET', '/api/settlement/sale-statement', 'viewer', 'Settlement by order month: sales, returns, fees, bank received and carried forward.', { query: ['marketplace'] }],
    ['GET', '/api/settlement/non-order-detail', 'viewer', 'Charges and credits of one month that belong to no order.', { query: [{ 'source*': 'storage, ads, google_ads, spf, meesho_ads, meesho_referral or meesho_platform.' }, 'month*', 'marketplace'] }],
    ['POST', '/api/settlement/push-report', 'operator', 'Rebuild the stored reconciliation report from current data.'],
    ['GET', '/api/statement/data', 'viewer', 'Saved Flipkart statement lines by month.'],
    ['POST', '/api/statement/upload', 'operator', 'Step 1 of 2: read a Flipkart statement PDF. Nothing is saved.', { file: 'pdf', returns: '`previewId`, the lines found, and which of them could not be matched to the PDF.' }],
    ['POST', '/api/statement/commit', 'operator', 'Step 2 of 2: save a reviewed statement.', { body: { 'previewId*': 'From step 1.', replace: 'true replaces a month that is already saved.', acceptUnverified: 'true saves lines that could not be matched to the PDF.' } }],
  ]],
  ['Reconciliation', 'Orders matched to the money received for them.', [
    ['GET', '/api/reconcile/summary', 'viewer', 'Settled and unsettled totals.', { query: [...ACCOUNT, 'startDate', 'endDate', 'category', { neftId: 'Bank transfer reference.' }] }],
    ['GET', '/api/reconcile/items', 'viewer', 'Settled order lines with every fee.', { query: [...ACCOUNT, 'startDate', 'endDate', 'category', { neftId: 'Bank transfer reference.' }, { orderId: 'Order id.' }, { suspiciousOnly: '1 returns only lines that need checking.' }, ...PAGING] }],
    ['GET', '/api/reconcile/unsettled', 'viewer', 'Order lines without a payment.', { query: [...ACCOUNT, ...PAGING] }],
    ['GET', '/api/reconcile/by-order', 'viewer', 'Every line of one order, settled or not.', { query: [{ 'orderId*': 'Order id.' }, 'seller_account'] }],
    ['GET', '/api/reconcile/unified-linkup', 'viewer', 'Order, return and settlement side by side for each line.', { query: [...ACCOUNT, 'startDate', 'endDate', 'category', { orderId: 'Order id.' }, ...PAGING] }],
    ['GET', '/api/reconcile/non-order', 'viewer', 'Charges and credits that belong to no order: claims, storage and advertising.', { query: ['marketplace'] }],
    ['GET', '/api/upload/unsettled-orders', 'viewer', 'Orders with no positive settlement, including unpaid returns.', { query: ['marketplace'] }],
  ]],
  ['Outstanding payments', 'What marketplaces still owe.', [
    ['GET', '/api/reconcile/outstanding/summary', 'viewer', 'Outstanding amount and age by marketplace.', { query: ['startDate', 'endDate', ...ACCOUNT] }],
    ['GET', '/api/reconcile/outstanding/orders', 'viewer', 'Orders awaiting payment.', { query: ['startDate', 'endDate', ...ACCOUNT, { aging_bucket: 'Days waiting: 0-15, 16-30, 31-60 or 60+.' }, 'status', 'search', { type: 'unsettled (default) or returns.' }, ...PAGING], returns: '`data`, `total` and `total_amount`. Up to 200 rows on a page.' }],
    ['GET', '/api/reconcile/outstanding/invoices', 'viewer', 'Invoices awaiting payment.', { query: ['startDate', 'endDate', ...ACCOUNT, 'search', ...PAGING] }],
    ['GET', '/api/reconcile/outstanding/config', 'viewer', 'Payment cycle of each marketplace.'],
    ['PUT', '/api/reconcile/outstanding/config/:channelKey', 'operator', 'Change the payment cycle of one marketplace.', { params: { channelKey: 'channel_key from the list.' }, body: { grace_period_days: 'Days before a payment counts as late.', payment_cycle_days: 'Usual days from order to payment.', is_active: 'true or false.' } }],
  ]],
  ['Fee audit and rate cards', 'Fees charged compared with the rate card.', [
    ['GET', '/api/rate-card/reconcile', 'viewer', 'Fees charged against fees expected, by fee, month and order.', { query: [...ACCOUNT, 'startDate', 'endDate', 'category', { status: 'issues (default), overcharged, undercharged or no_rule.' }, { issuesPage: 'Page of the order list.' }, { issuesPageSize: 'Orders on each page, up to 200.' }, { orderId: 'Order id.' }, { view: 'reconciliation compares settlement with expectation (Flipkart).' }, { recoStatus: 'With view=reconciliation: settled (default) or one result status.' }, { export: '1 returns the full order list. Needs analyst or above.' }] }],
    ['POST', '/api/rate-card/calculate', 'viewer', 'Expected fees for one sale.', { body: { 'category*': 'Product category.', 'price*': 'Selling price in rupees.', marketplace: 'Default flipkart.', seller_account: 'Default account when left out.', quantity: 'Units. Default 1.', fulfilmentType: 'FBF or NON_FBF (default).', zone: 'local, zonal or national (default).', paymentType: 'prepaid (default) or postpaid.', weight: 'Weight in kg. Default 0.5.', brandName: 'Brand name.', orderDate: 'YYYY-MM-DD. Default today.', isReturn: 'true adds the reverse shipping fee.' } }],
    ['POST', '/api/rate-card/compare', 'viewer', 'Expected fees for one sale on Flipkart and on Shopsy.', { body: { 'category*': 'Product category.', 'price*': 'Selling price in rupees.', quantity: 'Units. Default 1.', fulfilmentType: 'FBF or NON_FBF (default).', zone: 'local, zonal or national (default).', paymentType: 'prepaid (default) or postpaid.', weight: 'Weight in kg. Default 0.5.' } }],
    ['GET', '/api/rate-card/config/:type', 'viewer', 'Stored rates of one fee type.', { query: [...ACCOUNT, { active_only: 'true leaves out ended rates.' }, { active_date: 'Rates in force on this day, YYYY-MM-DD.' }, { include_defaults: 'true adds the default account\'s rates.' }] }],
    ['GET', '/api/rate-card/config-status', 'viewer', 'How many rates of each fee type are stored.', { query: ACCOUNT }],
    ['GET', '/api/rate-card/config/categories', 'viewer', 'Categories that have rates or orders.', { query: [...ACCOUNT, { includeBrands: 'true adds brands and gaps in brand rates.' }] }],
    ['GET', '/api/rate-card/config/template', 'viewer', 'Excel template for one fee type.', { query: [{ 'type*': PATH_PARAMS.type }, ...ACCOUNT], returns: XLSX }],
    ['GET', '/api/rate-card/versions', 'viewer', 'The last 50 rate card versions.', { query: ACCOUNT }],
    ['GET', '/api/rate-card/accounts', 'viewer', 'Seller accounts that can hold a rate card.', { query: ['marketplace'] }],
    ['GET', '/api/rate-card/categories', 'viewer', 'Categories known to the rate card.'],
    ['GET', '/api/rate-card/verticals', 'viewer', 'Flipkart product verticals found in orders, with sample listings.'],
    ['GET', '/api/rate-card/unconfigured-categories', 'viewer', 'Flipkart categories with orders but no rates.'],
    ['GET', '/api/rate-card/brand-fsn-catalog', 'viewer', 'Sample listings for each marketplace, category and brand.', { query: ACCOUNT }],
    ['GET', '/api/rate-card/export-brandwise-excel', 'viewer', 'Flipkart and Shopsy rates by brand.', { returns: XLSX }],
    ['GET', '/api/rate-card/sync-status', 'viewer', 'The latest published rate card version.'],
    ['GET', '/api/rate-card/daily-validation/last', 'viewer', 'The last validated rate card check.', { query: [...ACCOUNT, { before_date: 'Only checks before this day, YYYY-MM-DD.' }] }],
    ['GET', '/api/rate-card/daily-validation/runs', 'viewer', 'Recent rate card checks and what was decided.', { query: [{ status: 'Only checks with this status.' }, 'limit'] }],
    ['GET', '/api/rate-card/fee-signals', 'viewer', 'Fees seen on a marketplace that the rate card does not cover.', { query: [{ status: 'open or acknowledged.' }, 'limit'] }],
    ['GET', '/api/rate-card/commissions', 'viewer', 'Commission rates.', { query: ACCOUNT, deprecated: 'Use /api/rate-card/config/commission.' }],
    ['GET', '/api/rate-card/fixed', 'viewer', 'Fixed fee rates.', { query: ACCOUNT, deprecated: 'Use /api/rate-card/config/fixed_fee.' }],
    ['GET', '/api/rate-card/collection', 'viewer', 'Collection fee rates.', { query: ACCOUNT, deprecated: 'Use /api/rate-card/config/collection_fee.' }],
    ['GET', '/api/rate-card/shipping', 'viewer', 'Reverse shipping rates.', { query: ACCOUNT, deprecated: 'Use /api/rate-card/config/reverse_shipping.' }],
  ]],
  ['Uploads', 'Import marketplace report files. Send multipart/form-data with the file in the named field. Importing the same file twice does not duplicate rows.', [
    ['GET', '/api/upload/status', 'viewer', 'Rows stored, dates covered and last upload of each data set.', { query: ['seller_account'] }],
    ['GET', '/api/upload/history', 'viewer', 'Past uploads.', { query: ['marketplace', { dataType: 'Data set.' }, { status: 'ok, error or cleared.' }, 'search', ...PAGING] }],
    ['GET', '/api/upload/log/:id/skipped', 'viewer', 'Rows an upload skipped, each with the reason.', { params: { id: 'Upload history id (logId).' }, query: PAGING }],
    ['POST', '/api/upload/log/:id/remark', 'operator', 'Add a remark to a past upload.', { params: { id: 'Upload history id (logId).' }, body: { remark: 'Up to 500 characters.' } }],
    ['GET', '/api/upload/fields/:type', 'viewer', 'Columns a file must have.', { params: { type: 'orders, returns, settlements, amazon-sale-orders, amazon-fba-returns, amazon-flex-returns, amazon-settlement, sku-master or vb-export-catalog.' } }],
    ['GET', '/api/upload/template/:type', 'viewer', 'Excel template with the right columns.', { params: { type: 'The same names as /api/upload/fields/{type}.' }, returns: XLSX }],
    ['POST', '/api/upload/orders', 'operator', 'Import Flipkart orders.', { file: 'file', body: { marketplace: 'Default flipkart.', columnMap: 'JSON object that maps our column names to yours, when they differ.' }, returns: IMPORT_RESULT }],
    ['POST', '/api/upload/returns', 'operator', 'Import Flipkart returns.', { file: 'file', body: { marketplace: 'Default flipkart.', columnMap: 'JSON object that maps our column names to yours, when they differ.' }, returns: IMPORT_RESULT }],
    ['POST', '/api/upload/flipkart-settlement', 'operator', 'Import a Flipkart settlement workbook in the background.', { file: 'file', body: { sheetKey: 'orders, spf, storage, ads, google_ads or all.', marketplace: 'Default flipkart.' }, returns: '`jobId`. Poll the progress endpoint until it finishes.' }],
    ['GET', '/api/upload/flipkart-settlement/progress/:jobId', 'viewer', 'Progress of a Flipkart settlement import.'],
    ['POST', '/api/upload/myntra/:type', 'operator', 'Import Myntra orders or returns.', { params: { type: 'orders or returns.' }, file: 'file', body: { 'seller_account*': 'myntra_vb or myntra_ej. A file from the other account is refused.' }, returns: IMPORT_RESULT }],
    ['GET', '/api/upload/myntra/template/:type', 'viewer', 'Excel template for Myntra orders or returns.', { params: { type: 'orders or returns.' }, returns: XLSX }],
    ['GET', '/api/upload/linkage-health', 'viewer', 'How well orders, returns and settlements link to each other.', { query: ACCOUNT }],
    ['GET', '/api/upload/data-health', 'viewer', 'Stored rows that look wrong, and how to repair them. Slow: it reads large tables.'],
    ['POST', '/api/upload/data-health/repair/myntra-payment-columns', 'operator', 'Clear payment figures on Myntra orders that have no payment row.'],
    ['DELETE', '/api/upload/clear/:type', 'admin', 'Delete one imported data set. Its upload history is kept.', { params: { type: 'orders, returns, settlements, fk_settlement, amazon_settlement, ajio_invoices, all, or an account data set such as myntra_vb_orders or meesho_orders.' }, query: ['marketplace'], body: { 'reason*': 'Why the data is being removed. Up to 500 characters.' } }],
    ['POST', '/api/upload/settlements', 'operator', 'Old settlement import.', { file: 'file', deprecated: 'Refused. Use /api/upload/flipkart-settlement.' }],
  ]],
  ['Products and costs', 'Product master, cost of goods and weight slabs.', [
    ['GET', '/api/upload/sku-master', 'viewer', 'Listing SKUs with their VB EXPORT SKU and cost.', { query: ['marketplace', 'search', ...PAGING] }],
    ['GET', '/api/upload/sku-master/unmapped', 'viewer', 'Listing SKUs with orders but no mapping.'],
    ['POST', '/api/upload/sku-master', 'operator', 'Import SKU mappings, costs and weight slabs.', { file: 'file', returns: IMPORT_RESULT }],
    ['POST', '/api/upload/sku-master/row', 'operator', 'Add or update one listing SKU.', { body: { 'listing_sku*': 'Marketplace SKU.', marketplace: 'Marketplace key, or all.', ...SKU_BODY } }],
    ['PUT', '/api/upload/sku-master/:id', 'operator', 'Change one listing SKU.', { body: SKU_BODY }],
    ['POST', '/api/upload/sku-master/merge-single', 'operator', 'Link a listing SKU to a VB EXPORT SKU, and update its orders.', { body: { 'listing_sku*': 'Marketplace SKU.', 'master_sku*': 'VB EXPORT SKU.', marketplace: 'Marketplace key.', category: 'Product category.', cogs: 'Cost of goods in rupees.', weight_slab: 'Weight in kg.', product_name: 'Product name.' } }],
    ['DELETE', '/api/upload/sku-master/:id', 'admin', 'Delete one listing SKU mapping.'],
    ['DELETE', '/api/upload/sku-master', 'admin', 'Delete every SKU mapping of a marketplace.', { query: [{ 'marketplace*': 'Marketplace key, or all.' }] }],
    ['GET', '/api/upload/vb-export-skus', 'viewer', 'VB EXPORT SKUs with cost, weight slab and number of listings.', { query: ['search', 'category', ...PAGING] }],
    ['PUT', '/api/upload/vb-export-sku/:sku', 'operator', 'Change the cost, weight slab or category of a VB EXPORT SKU and its listings.', { params: { sku: 'VB EXPORT SKU.' }, body: { cogs: 'Cost of goods in rupees.', weight_slab: 'Weight in kg.', category: 'Product category.', product_name: 'Product name.' } }],
    ['GET', '/api/upload/template/vb-export-prefilled', 'viewer', 'Catalogue template filled in with the current VB EXPORT SKUs.', { returns: XLSX }],
    ['POST', '/api/upload/backfill-brands', 'operator', 'Copy brand names from the product master to orders.', { body: { force: 'true overwrites brands already on orders.' } }],
    ['GET', '/api/upload/catalog-cogs', 'viewer', 'Costs stored by catalogue id (FSN or ASIN).', { query: ['marketplace', 'search', ...PAGING] }],
    ['GET', '/api/upload/catalog-cogs/unmapped', 'viewer', 'Catalogue ids with orders but no cost.', { query: ['marketplace'] }],
    ['POST', '/api/upload/catalog-cogs', 'operator', 'Import costs by catalogue id.', { file: 'file', returns: IMPORT_RESULT }],
    ['POST', '/api/upload/catalog-cogs/row', 'operator', 'Add or update one catalogue id.', { body: { 'catalog_id*': 'FSN, ASIN or catalogue id.', marketplace: 'Marketplace key, or all.', cogs: 'Cost of goods in rupees.', category: 'Product category.', product_name: 'Product name.', brand_name: 'Brand name.' } }],
    ['PUT', '/api/upload/catalog-cogs/:id', 'operator', 'Change one catalogue id.', { body: { cogs: 'Cost of goods in rupees.', category: 'Product category.', product_name: 'Product name.', brand_name: 'Brand name.' } }],
    ['DELETE', '/api/upload/catalog-cogs/:id', 'admin', 'Delete one catalogue cost.'],
    ['DELETE', '/api/upload/catalog-cogs', 'admin', 'Delete every catalogue cost of a marketplace.', { query: [{ 'marketplace*': 'Marketplace key, or all.' }] }],
  ]],
  ['OMSGuru', 'Channel listings and SKU mappings fetched from OMSGuru.', [
    ['GET', '/api/omsguru-sync/status', 'viewer', 'State of the OMSGuru SKU mapping sync and its last runs.'],
    ['GET', '/api/omsguru-sync/listings', 'viewer', 'Channel listings with listing id, seller SKU and VB EXPORT SKU, 50 per page.', { query: ['marketplace', 'search', 'page'] }],
    ['GET', '/api/omsguru-sync/needs-category.xlsx', 'viewer', 'Master SKUs with no category, as the SKU master upload file.', { returns: 'An .xlsx file.' }],
    ['POST', '/api/omsguru-sync/run', 'operator', 'Fetch OMSGuru listings now and add the missing SKU mappings.', { body: { mode: 'new (default) reads only added listings; full re-reads everything.' }, returns: 'HTTP 202. Poll the status endpoint.' }],
  ]],
  ['Amazon', 'Amazon imports, settlements and the automatic sync.', [
    ['GET', '/api/amazon-sync/status', 'viewer', 'State of the automatic Amazon sync.'],
    ['POST', '/api/amazon-sync/run', 'operator', 'Start an Amazon sync now.', { body: { streams: 'List from orders, shipments, returns_fba, reimbursements, settlements, payments, settlements_history. Default: the weekly set.', mode: 'first-fetch fetches the full history.' }, returns: 'HTTP 202. Poll the status endpoint.' }],
    ['GET', '/api/amazon-sync/order/:orderId', 'viewer', 'Everything stored for one Amazon order: lines, returns, reimbursements and settlement money.', { params: { orderId: 'Amazon order id, like 123-1234567-1234567.' } }],
    ['POST', '/api/upload/amazon-order-reports', 'operator', 'Import an Amazon order report.', { file: 'file', returns: IMPORT_RESULT }],
    ['POST', '/api/upload/amazon-sale-orders', 'operator', 'Import an Amazon sales (fulfilled shipments) report.', { file: 'file', returns: IMPORT_RESULT }],
    ['POST', '/api/upload/amazon-fba-returns', 'operator', 'Import an FBA customer returns report.', { file: 'file', returns: IMPORT_RESULT }],
    ['POST', '/api/upload/amazon-flex-returns', 'operator', 'Import a Seller Flex returns report.', { file: 'file', returns: IMPORT_RESULT }],
    ['POST', '/api/upload/amazon-settlement', 'operator', 'Import an Amazon settlement V2 report in the background.', { file: 'file', query: [{ sync: 'true waits for the import to finish.' }], returns: '`jobId`. Poll the progress endpoint until it finishes.' }],
    ['GET', '/api/upload/amazon-settlement/progress/:jobId', 'viewer', 'Progress of an Amazon settlement import.'],
    ['GET', '/api/upload/amazon-settlement/summary', 'viewer', 'Headline totals over every settlement.'],
    ['GET', '/api/upload/amazon-settlement/pivot', 'viewer', 'Settlement money for each order and SKU, one column for each charge.', { query: ['month', 'settlement_id', { order_id: 'Amazon order id.' }, { sku: 'Merchant SKU.' }, { fulfilment: 'FBA or Flex.' }, { only_with_refund: 'true returns only refunded orders.' }, { only_multi_settlement: 'true returns only orders paid in several settlements.' }, ...PAGING] }],
    ['GET', '/api/upload/amazon-settlement/non-order', 'viewer', 'Charges and credits that belong to no order.', { query: ['month', 'settlement_id'] }],
    ['GET', '/api/upload/amazon-settlement/reconciliation', 'viewer', 'Amazon fees charged against the rules stored here.', { query: ['month', 'settlement_id', 'seller_account', { disputes: 'weight returns only orders to dispute for weight.' }, ...PAGING], returns: '`summary`, `feeBreakdown`, `rows` and `pagination`. Up to 500 rows on a page.' }],
    ['POST', '/api/upload/amazon-settlement/backfill-orders', 'operator', 'Add orders that appear in settlements but were never imported.'],
    ['POST', '/api/upload/amazon-settlement/resolve-skus', 'operator', 'Fill in missing SKUs on settlement lines.', { body: { settlement_id: 'Only this settlement.' } }],
    ['GET', '/api/upload/amazon-settlement/rate-rules', 'viewer', 'Amazon fee rules.', { query: ['seller_account'] }],
    ['POST', '/api/upload/amazon-settlement/rate-rules', 'admin', 'Add an Amazon fee rule.', { body: { 'fee_code*': 'Fee type from the list endpoint\'s feeCatalog.', 'rate*': 'Rupees, or a fraction for percent_of_sale.', calculation_basis: 'per_order_line, per_unit (default) or percent_of_sale.', program: 'ALL (default), FBA or FLEX.', category: 'Default ALL.', price_min: 'Default 0.', price_max: 'Default no limit.', start_date: 'YYYY-MM-DD.', end_date: 'YYYY-MM-DD.' } }],
    ['PUT', '/api/upload/amazon-settlement/rate-rules/:id', 'admin', 'Change an Amazon fee rule. Send the whole rule.'],
    ['DELETE', '/api/upload/amazon-settlement/rate-rules/:id', 'admin', 'Delete an Amazon fee rule.'],
    ['GET', '/api/upload/amazon-settlement/published-rate-card', 'viewer', 'Which published Amazon rate card is loaded.', { query: ['seller_account'] }],
    ['POST', '/api/upload/amazon-settlement/published-rate-card', 'admin', 'Load the published Amazon rate card.', { body: { seller_account: 'Default account when left out.', 'step_level*': 'basic, standard or premium.', 'category_map*': 'Object that maps product categories to Amazon fee categories.', fba_network: 'ixd or fc.' } }],
    ['GET', '/api/upload/amazon-settlement/fee-waivers', 'viewer', 'Amazon fee waivers.', { query: ['seller_account'] }],
    ['POST', '/api/upload/amazon-settlement/fee-waivers', 'admin', 'Add fee waivers from pasted waiver e-mails.', { body: { 'text*': 'E-mail text, up to 500,000 characters.', seller_account: 'Default account when left out.' } }],
    ['DELETE', '/api/upload/amazon-settlement/fee-waivers/:id', 'admin', 'Delete a fee waiver.'],
    ['GET', '/api/amazon-fc', 'viewer', 'Amazon fulfilment centres.'],
    ['POST', '/api/amazon-fc', 'admin', 'Add or update a fulfilment centre.', { body: { 'fc_code*': 'Centre code.', city: 'City.', state: 'State.', fc_type: 'FBA (default) or Flex.' } }],
    ['DELETE', '/api/amazon-fc/:code', 'admin', 'Delete a fulfilment centre.', { params: { code: 'Centre code.' } }],
    ['POST', '/api/upload/amazon-order-summary', 'operator', 'Old Amazon order summary import.', { file: 'file', deprecated: 'Use /api/upload/amazon-order-reports.' }],
  ]],
  ['Meesho', 'Meesho imports run as background jobs. Reports are by suborder.', [
    ['GET', '/api/meesho/summary', 'viewer', 'Meesho totals: suborders, sales, returns and settlement.', { query: MEESHO_SCOPE }],
    ['GET', '/api/meesho/suborders', 'viewer', 'Suborders with status, return and payment.', { query: [...MEESHO_SCOPE, { lifecycle: 'Delivered, Cancelled, RTO, Exchange, Lost, Disposed, CONFLICT, Unknown or none.' }, { settlementClass: 'none, positive, negative or zero.' }, { linkage: 'complete, order_only, return_only, payment_only, order_return, order_payment or return_payment.' }, { returnType: 'customer_return, courier_return, both or none.' }, { q: 'Text to search for.' }, { sku: 'SKU.' }, { transactionId: 'Payment transaction id.' }, ...PAGING], returns: 'Up to 200 rows on a page.' }],
    ['GET', '/api/meesho/suborders/:suborderNo', 'viewer', 'One suborder with every order, return and payment event.', { params: { suborderNo: 'Suborder number, as text.' }, query: ['seller_account'] }],
    ['GET', '/api/meesho/transactions', 'viewer', 'Payments received from Meesho.', { query: [...MEESHO_SCOPE, ...PAGING] }],
    ['GET', '/api/meesho/transactions/:transactionId', 'viewer', 'The suborders inside one payment.', { params: { transactionId: 'Payment transaction id.' }, query: ['seller_account', ...PAGING] }],
    ['GET', '/api/meesho/non-order', 'viewer', 'Advertising, referral and platform charges.', { query: MEESHO_SCOPE }],
    ['GET', '/api/meesho/linkage', 'viewer', 'How well Meesho orders, returns and payments link to each other.', { query: MEESHO_SCOPE }],
    ['GET', '/api/meesho/export', 'analyst', 'One Meesho table as a file.', { query: [{ 'sheet*': 'suborders, order_events, returns, postings, ads, referral or platform.' }, ...MEESHO_SCOPE], returns: 'A file.' }],
    ['POST', '/api/upload/meesho/orders', 'operator', 'Import Meesho orders.', { file: 'file', body: { account: 'Meesho seller account.', accept_partial: 'true saves the good rows of a file that also has bad ones.' }, returns: 'HTTP 202 and `jobId`.' }],
    ['POST', '/api/upload/meesho/returns', 'operator', 'Import Meesho returns.', { file: 'file', body: { account: 'Meesho seller account.', accept_partial: 'true saves the good rows of a file that also has bad ones.' }, returns: 'HTTP 202 and `jobId`.' }],
    ['POST', '/api/upload/meesho/payment', 'operator', 'Import a Meesho payment workbook.', { file: 'file', body: { account: 'Meesho seller account.', accept_partial: 'true saves the good rows of a file that also has bad ones.' }, returns: 'HTTP 202 and `jobId`.' }],
    ['GET', '/api/upload/meesho/jobs', 'analyst', 'Recent Meesho imports.', { query: [{ dataset: 'orders, returns or payment.' }, { account: 'Meesho seller account.' }, { active: '1 returns only unfinished jobs.' }, 'limit'] }],
    ['GET', '/api/upload/meesho/jobs/:jobId', 'analyst', 'Progress of a Meesho import.', { query: [{ account: 'Meesho seller account.' }] }],
    ['GET', '/api/upload/meesho/jobs/:jobId/rejects', 'analyst', 'Rows a Meesho import refused, as a file.', { query: [{ account: 'Meesho seller account.' }], returns: 'A file.' }],
    ['POST', '/api/upload/meesho/jobs/:jobId/retry', 'operator', 'Run a failed Meesho import again.', { query: [{ account: 'Meesho seller account.' }], body: { accept_partial: 'true saves the good rows of a file that also has bad ones.' } }],
    ['POST', '/api/upload/meesho-settlement', 'operator', 'Old Meesho payment import.', { file: 'file', deprecated: 'Use /api/upload/meesho/payment.' }],
  ]],
  ['Invoices and ledgers', 'Marketplaces that pay by invoice or by ledger.', [
    ['GET', '/api/mp-settlement/config', 'viewer', 'Marketplaces and how each one is reconciled.'],
    ['POST', '/api/mp-settlement/config', 'operator', 'Add a marketplace.', { body: { 'marketplace*': 'Marketplace key.', 'display_name*': 'Name to show.', reco_type: 'order (default), invoice, ledger or setup.', notes: 'Up to 1,000 characters.' } }],
    ['PATCH', '/api/mp-settlement/config/:marketplace', 'operator', 'Change a marketplace.', { body: { is_active: 'true or false.', display_name: 'Name to show.', reco_type: 'order, invoice, ledger or setup.', notes: 'Up to 1,000 characters.' } }],
    ['GET', '/api/mp-settlement/invoices', 'viewer', 'Invoices with commission charged against expected.', { query: [...ACCOUNT, { status: 'Payment status. Separate several with commas.' }, { rate_status: 'Commission result, for example overcharged.' }, { includeRateAudit: '1 adds commission totals over every matching invoice.' }, ...PAGING] }],
    ['GET', '/api/mp-settlement/invoices/summary', 'viewer', 'Invoice totals by marketplace.', { query: ACCOUNT }],
    ['GET', '/api/mp-settlement/invoices/monthly-summary', 'viewer', 'Invoice totals by month.', { query: ACCOUNT }],
    ['GET', '/api/mp-settlement/monthly-summary', 'viewer', 'The same report as /api/mp-settlement/invoices/monthly-summary.', { query: ACCOUNT }],
    ['POST', '/api/mp-settlement/invoices', 'operator', 'Add one invoice, or update it when it is already stored.', { body: { 'marketplace*': 'Marketplace key.', seller_account: 'Seller account id.', 'invoice_number*': 'Invoice number.', invoice_date: 'YYYY-MM-DD.', sku: 'SKU.', quantity: 'Units.', invoice_amount: 'Rupees.', commission_amount: 'Rupees.', tds_amount: 'Rupees.', other_deductions: 'Rupees.', net_payable: 'Rupees.', amount_received: 'Rupees.', payment_date: 'YYYY-MM-DD.', payment_reference: 'Bank reference.', notes: 'Notes.' } }],
    ['PUT', '/api/mp-settlement/invoices/:id', 'operator', 'Change an invoice, for example to mark it paid. Send only the fields to change.', { body: { amount_received: 'Rupees.', payment_date: 'YYYY-MM-DD.', payment_reference: 'Bank reference.', status: 'Payment status.', notes: 'Notes.' } }],
    ['DELETE', '/api/mp-settlement/invoices/:id', 'admin', 'Delete one invoice.'],
    ['DELETE', '/api/mp-settlement/invoices', 'admin', 'Delete every invoice of one marketplace account.', { query: [{ 'marketplace*': 'Marketplace key.' }, 'seller_account'] }],
    ['POST', '/api/mp-settlement/invoices/upload', 'operator', 'Import invoices from a file.', { query: [{ 'marketplace*': 'Marketplace key.' }, 'seller_account'], file: 'file', returns: IMPORT_RESULT }],
    ['GET', '/api/mp-settlement/invoices/template', 'viewer', 'Excel template for invoices.', { query: ['marketplace'], returns: XLSX }],
    ['POST', '/api/mp-settlement/invoices/backfill-myntra', 'operator', 'Copy Myntra payment totals to their orders.', { body: { seller_account: 'myntra_vb or myntra_ej.' } }],
    ['GET', '/api/mp-settlement/ledger', 'viewer', 'Ledger entries.', { query: ['marketplace', { entry_type: 'Sale, Return, Commission, Payment or Penalty.' }, ...PAGING] }],
    ['GET', '/api/mp-settlement/ledger/summary', 'viewer', 'Ledger totals.', { query: ['marketplace'] }],
    ['POST', '/api/mp-settlement/ledger/upload', 'operator', 'Import a ledger from a file.', { query: [{ 'marketplace*': 'Marketplace key.' }], file: 'file', returns: IMPORT_RESULT }],
    ['GET', '/api/mp-settlement/ledger/template', 'viewer', 'Excel template for a ledger.', { query: ['marketplace'], returns: XLSX }],
    ['PATCH', '/api/mp-settlement/ledger/:id', 'operator', 'Mark a ledger entry reconciled, or change its notes.', { body: { is_reconciled: 'true or false.', notes: 'Notes.', entry_type: 'Entry type.' } }],
    ['DELETE', '/api/mp-settlement/ledger', 'admin', 'Delete every ledger entry of one marketplace.', { query: [{ 'marketplace*': 'Marketplace key.' }] }],
  ]],
  ['SOR invoices', 'Sale-or-return invoices for Myntra Jabong, Zepto, AJIO and Cocoblu.', [
    ['GET', '/api/sor/:portal/outstanding', 'analyst', 'Outstanding amount, age and variance of each invoice.', { query: [...SOR_FILTERS, { sort: 'invoice_date, invoice_no, outstanding, age_days, variance or sale_total.' }, { dir: 'asc or desc.' }, ...PAGING], returns: '`rows`, `total` and `kpis`. Up to 500 rows on a page.' }],
    ['GET', '/api/sor/:portal/invoices', 'analyst', 'Invoice headers.', { query: [...SOR_FILTERS, ...PAGING] }],
    ['GET', '/api/sor/:portal/invoice/:id', 'analyst', 'One invoice with its sale, payment, return and deduction lines.'],
    ['GET', '/api/sor/:portal/statement', 'analyst', 'Dated ledger with opening, running and closing balance.', { query: ['portal_account', 'from', 'to', ...PAGING] }],
    ['GET', '/api/sor/:portal/ledger-report', 'analyst', 'The ledger and outstanding invoices as an Excel file.', { query: ['portal_account', 'from', 'to'], returns: XLSX }],
    ['GET', '/api/sor/:portal/template/:stream', 'analyst', 'Excel template for one kind of upload.', { returns: XLSX }],
    ['POST', '/api/sor/:portal/upload/:stream', 'operator', 'Import invoices, payments, returns or deductions.', { file: 'file', body: { account: 'Portal account.' }, returns: 'Counts of rows inserted, updated and skipped, with the reason for each skipped row.' }],
  ]],
  ['Exceptions and disputes', 'What needs attention.', [
    ['GET', '/api/exceptions', 'viewer', 'Open problems: failed uploads, unmapped SKUs, unpaid orders, returns and missing rates.', { query: ['marketplace', { includeResolved: 'true adds resolved ones.' }] }],
    ['POST', '/api/exceptions/:key/status', 'operator', 'Resolve or reopen one exception.', { params: { key: 'Exception key from the list.' }, body: { 'status*': 'open or resolved.', note: 'Up to 1,000 characters.' } }],
    ['GET', '/api/disputes', 'viewer', 'Fee disputes.'],
    ['POST', '/api/disputes', 'operator', 'Raise or update a fee dispute.', { body: { 'order_item_id*': 'Order item id.', 'fee_type*': 'Fee in dispute.', 'dispute_status*': 'open, raised, submitted, in_review, accepted, rejected, resolved or closed.', expected_amount: 'Rupees.', actual_amount: 'Rupees.' } }],
  ]],
  ['Insights and exports', 'Analysis reports and bulk downloads.', [
    ['GET', '/api/insights/marketplace-summary', 'viewer', 'Marketplaces side by side.', { query: ['startDate', 'endDate'] }],
    ['GET', '/api/insights/return-heatmap', 'viewer', 'Returns by category, state and reason.', { query: FILTERS }],
    ['GET', '/api/insights/rto-risk', 'viewer', 'SKUs and states where deliveries most often fail.', { query: FILTERS }],
    ['GET', '/api/insights/fulfilment-pl', 'viewer', 'Profit by fulfilment type.', { query: FILTERS }],
    ['GET', '/api/insights/cash-flow', 'viewer', 'Past payments, unsettled amounts and claims.', { query: ACCOUNT }],
    ['GET', '/api/export/monthly-detailed', 'analyst', 'Every order line of one month, with fees and settlement.', { query: ['month*', ...ACCOUNT, 'startDate', 'endDate'] }],
    ['GET', '/api/export/sku-settlement/months', 'analyst', 'Months that have a SKU settlement comparison.', { query: ['marketplace'] }],
    ['GET', '/api/export/sku-settlement/benchmark', 'analyst', 'Settlement for each unit of a SKU, compared with the month before.', { query: ['marketplace', 'month'] }],
    ['POST', '/api/export/sku-settlement/notify', 'operator', 'E-mail the SKU settlement changes to the finance team.', { body: { marketplace: 'Default flipkart.', month: 'YYYY-MM. Default: the latest month.' } }],
  ]],
  ['Marketplace analysis', 'A library of imported marketplace reports with findings and an action plan.', [
    ['GET', '/api/mp-analysis/meta', 'viewer', 'Report types, known columns and limits.'],
    ['GET', '/api/mp-analysis/overview', 'viewer', 'Findings over every stored report.', { query: ['marketplace'] }],
    ['GET', '/api/mp-analysis/reports', 'viewer', 'Stored reports.', { query: ['marketplace', { type: 'sales, returns, settlement, ads, inventory, traffic or other.' }, { q: 'Text to search for.' }, 'from', 'to', ...PAGING] }],
    ['GET', '/api/mp-analysis/reports/:id', 'viewer', 'One report with its findings.'],
    ['GET', '/api/mp-analysis/reports/:id/rows', 'viewer', 'Rows of one report.', { query: [{ q: 'Text to search for.' }, ...PAGING] }],
    ['POST', '/api/mp-analysis/reports', 'operator', 'Import a report. A file already stored answers 409 with its id.', { file: 'file', body: { 'marketplace*': 'Marketplace key.', 'reportType*': 'sales, returns, settlement, ads, inventory, traffic or other.', sellerAccount: 'Seller account id.', title: 'Title.', notes: 'Notes.' } }],
    ['DELETE', '/api/mp-analysis/reports/:id', 'admin', 'Delete a report.'],
  ]],
  ['Rate card administration', 'Change rates. Signed-in administrators only.', [
    ['POST', '/api/rate-card/config/:type', 'admin', 'Add one rate.'],
    ['PUT', '/api/rate-card/config/:type/:id', 'admin', 'Change one rate.'],
    ['DELETE', '/api/rate-card/config/:type/:id', 'admin', 'Delete one rate.'],
    ['POST', '/api/rate-card/config/:type/save-period', 'admin', 'Save every rate of a category for one period.'],
    ['POST', '/api/rate-card/config/:type/close-period', 'admin', 'End one period.'],
    ['POST', '/api/rate-card/config/:type/auto-close-superseded', 'admin', 'End periods that a later one replaced.'],
    ['POST', '/api/rate-card/config/seed', 'admin', 'Load rates from the workbook on the server.'],
    ['POST', '/api/rate-card/myntra-logistics/seed', 'admin', 'Load a Myntra logistics card.'],
    ['POST', '/api/rate-card/myntra-logistics/seed-text', 'admin', 'Load a Myntra logistics card from pasted text, or preview it.'],
    ['POST', '/api/rate-card/parse-image', 'admin', 'Read rates from a screenshot. Nothing is saved.'],
    ['POST', '/api/rate-card/versions', 'admin', 'Save the current rates as a draft version.'],
    ['POST', '/api/rate-card/versions/:id/publish', 'admin', 'Publish a version.'],
    ['POST', '/api/rate-card/versions/:id/rollback', 'admin', 'Undo a published version.'],
    ['POST', '/api/rate-card/detect-changes', 'admin', 'Compare extracted rates with the stored ones. Nothing is saved.'],
    ['POST', '/api/rate-card/sync-flipkart', 'admin', 'Ask the desktop app to read the Flipkart rate card.'],
    ['POST', '/api/rate-card/check-category', 'admin', 'Ask the desktop app to read one category.'],
    ['POST', '/api/rate-card/daily-validation/evaluate', 'admin', 'Compare an extraction with the last one and the active rates.'],
    ['POST', '/api/rate-card/daily-validation/save', 'admin', 'Store an extraction.'],
    ['POST', '/api/rate-card/daily-validation/process', 'admin', 'Check an extraction and apply or queue its changes.'],
    ['POST', '/api/rate-card/daily-validation/:id/approve', 'admin', 'Apply changes that are waiting for approval.'],
    ['POST', '/api/rate-card/daily-validation/:id/reject', 'admin', 'Refuse changes that are waiting for approval.'],
    ['POST', '/api/rate-card/fee-signals/:id/acknowledge', 'admin', 'Mark an unknown fee as seen.'],
    ['GET', '/api/rate-card/notifications', 'admin', 'Rate card alerts and who receives them.'],
    ['POST', '/api/rate-card/notifications/test', 'admin', 'Send a test alert.'],
    ['POST', '/api/rate-card/notifications/retry', 'admin', 'Send alerts that failed.'],
    ['POST', '/api/rate-card/sync', 'admin', 'Old rate card sync.', { deprecated: 'Use /api/rate-card/sync-flipkart.' }],
    ['POST', '/api/rate-card/refresh', 'admin', 'Does nothing.', { deprecated: 'Rates are always read live.' }],
    ['POST', '/api/rate-card/sync-brand-rates', 'admin', 'Old brand rate sync.', { deprecated: 'Refused. Rates are published through review.' }],
  ]],
  ['Administration', 'Accounts, charges and the audit log. Signed-in users only.', [
    ['GET', '/api/marketplace-accounts', 'analyst', 'Seller accounts. Passwords are masked.', { query: [{ include_inactive: '1 adds deactivated accounts.' }], signInOnly: true }],
    ['POST', '/api/marketplace-accounts', 'operator', 'Add or restore a seller account.', { signInOnly: true }],
    ['PUT', '/api/marketplace-accounts/:id', 'operator', 'Change a seller account.', { signInOnly: true }],
    ['DELETE', '/api/marketplace-accounts/:id', 'admin', 'Deactivate a seller account. Its data is kept.'],
    ['GET', '/api/charges', 'admin', 'Charges used in the adjusted profit figures.'],
    ['POST', '/api/charges', 'admin', 'Add a charge.', { body: { 'key*': 'Short key.', 'label*': 'Name to show.', customType: 'pct_revenue for a percentage; see the list for the others.', customValue: 'Percentage or rupees.' } }],
    ['PUT', '/api/charges/:key', 'admin', 'Change a charge or turn it off.', { params: { key: 'Charge key.' } }],
    ['DELETE', '/api/charges/:key', 'admin', 'Delete a custom charge.', { params: { key: 'Charge key.' } }],
    ['GET', '/api/audit', 'admin', 'Who changed what, and when.', { query: [{ action: 'Part of an action name.' }, { actor: 'Part of an e-mail address or API key name.' }, ...PAGING] }],
  ]],
];

/** "I want to …" and the endpoint that does it. */
const TASKS = [
  ['See sales, returns, fees and money received for a period', 'GET /api/summary'],
  ['Follow sales by day, week or month', 'GET /api/sales-trend'],
  ['Find an order, return or payment by its number', 'GET /api/search-order'],
  ['Read everything about one order', 'GET /api/order/:orderItemId'],
  ['List orders', 'GET /api/orders'],
  ['List returns', 'GET /api/returns'],
  ['Read profit and loss', 'GET /api/profit-analysis'],
  ['See what each marketplace still owes', 'GET /api/reconcile/outstanding/summary'],
  ['List the orders that are not paid yet', 'GET /api/reconcile/outstanding/orders'],
  ['Compare fees charged with the rate card', 'GET /api/rate-card/reconcile'],
  ['Work out the expected fees of one sale', 'POST /api/rate-card/calculate'],
  ['See what needs attention', 'GET /api/exceptions'],
  ['Get a month of orders with their fees', 'GET /api/export/monthly-detailed'],
  ['Check how recent the data is', 'GET /api/upload/status'],
  ['Get the values the filters accept', 'GET /api/filters'],
  ['Import a Flipkart order report', 'POST /api/upload/orders'],
];

const ERRORS = {
  400: 'A value is missing or not valid.',
  401: 'The key is missing, wrong, expired or revoked.',
  403: 'The key\'s role is too low, or the endpoint does not accept API keys.',
  429: 'Too many requests this minute. Wait for the seconds in the `Retry-After` header.',
  503: 'The database is starting or unavailable. Try again shortly.',
};

/** The written part of the documentation. Each entry: a title, an optional text, and points of [term, text]. */
const guide = roles => [
  {
    title: 'What a key can do',
    text: 'Each key has one role, chosen when it is created. No key can delete records, change a rate card or manage accounts: that takes an administrator who is signed in.',
    points: [
      ['Viewer', `Reads every report: ${roles.viewer} endpoints.`],
      ['Analyst', `Also reads exports, SOR invoices and Meesho imports: ${roles.analyst} endpoints.`],
      ['Operator', `Also uploads files and changes data: ${roles.operator} endpoints.`],
    ],
  },
  {
    title: 'Limits',
    points: [
      ['Requests a minute', `${API_KEY_REQUESTS_PER_MINUTE}, unless the administrator gave the key another limit (1 to ${API_KEY_MAX_REQUESTS_PER_MINUTE}).`],
      ['Where you stand', 'Once a key is accepted, its answers have the headers `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset` (seconds until the count starts again).'],
      ['Over the limit', 'Status 429. Wait for the seconds in the `Retry-After` header, then send the request again.'],
      ['At the same time', `Up to ${API_KEY_REQUESTS_AT_ONCE} requests run at once, counted over all keys. The others wait in line.`],
      ['Size', 'A JSON body can be up to 50 MB.'],
    ],
  },
  {
    title: 'Reading an answer',
    points: [
      ['Pages', 'Lists take `page` and `pageSize`. Ask for the next page until you have as many rows as `total`.'],
      ['Dates', '`YYYY-MM-DD`, in Indian Standard Time.'],
      ['Money', 'Rupees. Many totals arrive as text, such as `"1234.50"`, so that no paise are lost.'],
      ['Field lists', 'A field without a type is text, and any field can be null or left out. `<name>` stands for a key that is itself data, such as a brand. `…` means contents that are not listed.'],
    ],
  },
  {
    title: 'Errors',
    text: 'A failed request answers with JSON: `error` says what went wrong in words, and `code` is there when a program needs to tell errors apart.',
    points: Object.entries(ERRORS),
  },
  {
    title: 'Keep the key secret',
    text: 'Call the API from a server or a script. Never put a key in a web page, a mobile app, a web address or a shared file: anyone who has it can read your reports. If a key leaks, revoke it in Admin Center and create a new one.',
  },
];

/** Endpoints left out of the public documentation, and so refused to API keys. */
export const INTERNAL_ENDPOINTS = [
  /^\/api\/auth(\/|$)/, /^\/api\/api-keys(\/|$)/, /^\/api\/workers(\/|$)/, /^\/api\/worker-jobs(\/|$)/, /^\/api\/agent(\/|$)/,
  /^\/api\/marketplace-accounts\/:id\/reveal$/,
];

const KEY_ROLES = ['viewer', 'analyst', 'operator'];

export const ENDPOINTS = GROUPS.flatMap(([group, , rows]) => rows.map(([method, path, role, summary, options = {}]) => ({
  group, method, path, role, summary, ...options, apiKey: role !== null && KEY_ROLES.includes(role) && !options.signInOnly,
})));

const keyRoutes = ENDPOINTS.filter(endpoint => endpoint.apiKey).map(({ method, path }) => ({
  method, pattern: new RegExp(`^${path.replace(/[.]/g, '\\.').replace(/:\w+/g, '[^/]+')}/?$`, 'i'),
}));

/** Whether an API key may call this endpoint at all; the route's own role check still applies. Unknown paths are refused. */
export function apiKeyCanCall(method, path) {
  const verb = method === 'HEAD' ? 'GET' : method;
  return keyRoutes.some(route => route.method === verb && route.pattern.test(path));
}

const operationId = (method, path) => `${method.toLowerCase()}${path.replace(/[^A-Za-z0-9]+(\w)/g, (_m, letter) => letter.toUpperCase())}`;

const field = entry => {
  const [raw, text] = typeof entry === 'string' ? [entry, null] : Object.entries(entry)[0];
  const name = raw.replace(/\*$/, '');
  const { description, type = 'string', example, ...schema } = text ? { type: PARAMS[name]?.type, description: text } : PARAMS[name];
  return { name, required: raw.endsWith('*'), description, schema: { type, ...schema }, ...(example ? { example } : {}) };
};

function operation(endpoint) {
  const { method, path, role, summary, query = [], body, file, params = {}, returns, deprecated } = endpoint;
  const fields = RESPONSE_FIELDS[`${method} ${path}`];
  const pathParameters = [...path.matchAll(/:(\w+)/g)].map(([, name]) => ({
    name, in: 'path', required: true, description: params[name] || PATH_PARAMS[name], schema: { type: 'string' },
  }));
  const values = Object.entries(body || {}).map(entry => field(Object.fromEntries([entry])));
  const properties = Object.fromEntries(values.map(item => [item.name, { description: item.description }]));
  const required = values.filter(item => item.required).map(item => item.name);
  if (file) {
    properties[file] = { type: 'string', format: 'binary', description: file === 'pdf' ? 'The statement PDF.' : 'The report file, as downloaded from the marketplace (.xlsx, .xls or .csv).' };
    required.unshift(file);
  }
  return {
    operationId: operationId(method, path),
    tags: [endpoint.group],
    summary,
    ...(deprecated ? { deprecated: true, description: deprecated } : {}),
    'x-role': role,
    'x-api-key': endpoint.apiKey,
    security: role === null ? [] : endpoint.apiKey ? [{ apiKey: [] }, { signIn: [] }] : [{ signIn: [] }],
    parameters: [...pathParameters, ...query.map(entry => ({ ...field(entry), in: 'query' }))],
    ...(body || file ? {
      requestBody: {
        required: required.length > 0,
        content: { [file ? 'multipart/form-data' : 'application/json']: { schema: { type: 'object', properties, ...(required.length ? { required } : {}) } } },
      },
    } : {}),
    responses: {
      200: { description: returns || (fields ? 'JSON with these fields.' : method === 'GET' ? 'JSON.' : 'JSON that confirms the change.'), ...(fields ? { 'x-fields': fields } : {}) },
      ...(role === null ? {} : Object.fromEntries(Object.keys(ERRORS).map(status => [status, { $ref: `#/components/responses/${status}` }]))),
    },
  };
}

const errorResponse = description => ({ description, content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } });

function buildOpenApi() {
  const paths = {};
  for (const endpoint of ENDPOINTS) {
    const path = endpoint.path.replace(/:(\w+)/g, '{$1}');
    (paths[path] ||= {})[endpoint.method.toLowerCase()] = operation(endpoint);
  }
  const callable = role => ENDPOINTS.filter(endpoint => endpoint.apiKey && KEY_ROLES.indexOf(endpoint.role) <= KEY_ROLES.indexOf(role)).length;
  return {
    openapi: '3.1.0',
    info: {
      title: 'ReconCentral API',
      version: '1.1.0',
      summary: 'Orders, returns, settlements, fees and reconciliation of every marketplace, for your own programs and AI agents.',
      description: 'An administrator creates your key in Admin Center, under API keys. Send it with every request in the header `Authorization: Bearer rck_…`. Answers are JSON.',
      'x-guide': guide(Object.fromEntries(KEY_ROLES.map(role => [role, callable(role)]))),
      'x-tasks': TASKS.map(([goal, key]) => {
        const [method, path] = key.split(' ');
        return { goal, method, path: path.replace(/:(\w+)/g, '{$1}'), operationId: operationId(method, path) };
      }),
    },
    externalDocs: { description: 'The same documentation as Markdown, for AI agents.', url: '/llms.txt' },
    servers: [{ url: '/' }],
    tags: GROUPS.map(([name, description]) => ({ name, description })),
    paths,
    components: {
      securitySchemes: {
        apiKey: { type: 'http', scheme: 'bearer', description: 'An API key that starts with rck_.' },
        signIn: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'The session of someone signed in to ReconCentral. API keys are refused.' },
      },
      schemas: {
        Error: { type: 'object', required: ['error'], properties: { error: { type: 'string', description: 'What went wrong, in words.' }, code: { type: 'string', description: 'A fixed code for programs, when there is one.' } } },
      },
      responses: Object.fromEntries(Object.entries(ERRORS).map(([status, description]) => [status, errorResponse(description)])),
    },
  };
}

export const openApiDocument = buildOpenApi();
