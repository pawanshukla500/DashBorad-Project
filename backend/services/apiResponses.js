/**
 * The fields each endpoint answers with, printed in the API documentation. Recorded from the running API: names and types only,
 * never a value. A field without a type is text; any field can be null or left out. <name> stands for a key that is itself data, such as a
 * brand; … means contents that are not listed. When an endpoint's answer changes, change its entry here;
 * backend/tests/apiCatalog.test.js fails when a field named here is no longer anywhere in the backend.
 */
export const RESPONSE_FIELDS = {
  'GET /api/health': `{
  status, dataSource, dbConnected: boolean,
  database: { configured: boolean, connected: boolean, lastSuccessAt, schemaReady: boolean, engine },
  redis: {…},
  message
}`,
  'GET /api/summary': `{
  totalOrders, totalRevenue, totalSaleAmount, bankReceived: number, totalRefunds: number, totalCommission, totalFees, unsettledCount: number, unsettledAmount: number, returnCount, customerReturns, courierReturns, preDispatchCancellations: number, cancelledReturnRequests: number, otherReturns: number, goodReturns: number, badReturns: number, pendingCondition: number, unclassifiedCondition: number, notApplicableCondition: number,
  outcomes: { <name>: { amount: number, orders: number } },
  myShare: number, totalSettlement: number, returnRate: number, avgOrderValue: number
}`,
  'GET /api/sales-trend': `[{
  period, revenue, myShare, orders, returns, lastDay,
  comparison: { from, to, previousFrom, previousTo, previousRevenue }
}]`,
  'GET /api/top-products': `[{ sku, fsn, category, revenue, myShare, units, returns, returnRate: number }]`,
  'GET /api/brand-sales': `{
  combined: [{ brand, orders, revenue, myShare, fees, returns, returnRate: number }],
  byMarketplace: [{ brand, marketplace, orders, revenue, myShare, returns, returnRate: number }]
}`,
  'GET /api/brand-top-skus': `{
  <name>: [{ brand, sku, title, orders, revenue, myShare, returnCount, returnRate: number }]
}`,
  'GET /api/filters': `{
  categories: [text],
  regions: [text],
  statuses: [text],
  sellingChannels: [text],
  fulfilmentTypes: [text],
  brands: [text],
  marketplaces: [text]
}`,
  'GET /api/orders': `{
  total: number,
  data: [{ orderItemId, orderId, orderDate, sku, fsn, category, brandName, weightSlab, marketplace, sellerAccount, fulfilmentType, shippingZone, orderType, deliveryState, ordersStatus, qty: number, finalInvoiceAmount, totalShareAmount, settledSaleAmount, settledQuantity: number, myShare, commission, fixedFee, collectionFee, pickPackFee, shippingFee, reverseShipping, franchise, settlementAmount, returnStatus, returnType, returnReason, returnSubReason, returnRequestedDate, returnApprovalDate, returnResult, returnExpectation, reverseLogisticsTrackingId, returnCompletionType, finalCondition, cogs, masterSku, rcFees: {…} }]
}`,
  'GET /api/order/:orderItemId': `{
  order: { orderItemId, orderId, orderDate, category, sku, marketplace, masterCategory, masterSku, productName, fulfilmentType, sellingChannel, deliveryState, deliveryCity, deliveryPincode, ordersStatus, qty: number, weightSlab, shippingZone, finalInvoiceAmount, totalShareAmount, myShare, commission, fixedFee, collectionFee, pickPackFee, shippingFee, reverseShipping, franchise, tcs, tds, gstOnMp, settlementAmount, sellerAccount, orderType, rawDate, brandName },
  returnInfo: { returnId, orderItemId, returnType, returnStatus, returnResult, returnReason, returnSubReason, returnRequestedDate, returnApprovalDate, returnExpectation, returnCompletionType, quantity: number, finalCondition, primaryPvOutput, detailedPvOutput, fulfilmentType },
  settlementRows: [{ neftId, neftType, paymentDate, bankSettlement, inputGstTcs, incomeTaxCredits, saleAmount, totalOfferAmount, myShare, customerAddons, marketplaceFee, taxes, refund, commissionRate, commission, fixedFee, collectionFee, pickPackFee, shippingFee, reverseShipping, noCostEmiFee, customerAddonRecovery, franchiseFee, shopsyMarketingFee, cancellationFee, installationFee, techVisitFee, uninstallationFee, protectionFund, offerAdjustments, tcs, tds, gstOnMpFees, offerAmountDiscountMp, returnType, itemReturnStatus, fulfilmentType, tier, quantity: number, mpOtherFee, spfReceivedAmount, orderId, marketplace, sellerAccount }],
  bankReceived: number, refundAmount: number, settlementStatus,
  rcAudit: { status, configured: boolean, feeBase: number, quantity: number, invoiceAmount: number, rateCategory, rateCategoryKey, effectiveFrom, effectiveTo, tolerance: number, lines: [{ key, fee, expected: number, actual: number, diff: number }], issues: [{ key, fee, expected: number, actual: number, diff: number, overcharged: boolean, disputeStatus }], totalOvercharge: number, totalUndercharge: number, expected: { commissionRate, gstOnFees: number, totalFees: number } },
  statement: { status, statusLabel, orderStatus, reason, unverified: [text], lines: [{ key, label, expected: number, actual: number, difference: number, unverified: boolean }], summary: { grossSales: { expected: number, actual: number }, salesReturns: { expected: number, actual: number }, netSales: { expected: number, actual: number }, adjustments: number, deductions: { expected: number, actual: number }, credits: { expected: number, actual: number }, net: { expected: number, actual: number }, variance: number, outstanding: number, excess: number } },
  meesho: boolean
}`,
  'GET /api/search-order': `{
  orders: [{ order_item_id, order_id, sku, category, marketplace, orders_status, order_date, final_invoice_amount, settlement_amount, delivery_state, fulfilment_type, commission, fixed_fee, shipping_fee }],
  settlements: [{ order_item_id, order_id, marketplace, payment_date, bank_settlement, protection_fund, neft_id, refund, commission, fixed_fee, collection_fee, pick_pack_fee, shipping_fee }],
  returns: [{ order_item_id, order_id, return_type, return_reason, return_date, quantity: number }]
}`,
  'GET /api/sku-orders': `{
  sku, total: number, totalOrders: number, totalInvoice: number, totalMyShare: number, returnCount: number, customerReturns: number, courierReturns: number, returnRate: number,
  data: [{ orderItemId, orderDate, category, deliveryState, orderStatus, invoiceAmount, myShare, returnType, returnReason, returnStatus, returnCompletionType, returnDate }]
}`,
  'GET /api/order-items-summary': `{
  rows: [{ order_id, order_item_id, marketplace, seller_account, order_date, orders_status, return_type, fulfilment_type, selling_channel, sku, fsn, qty: number, final_invoice_amount, delivery_state, shipping_zone, vb_export_sku, vb_export_category, canonical_category, cogs_per_unit, cogs_total, weight_slab, return_id, return_status, return_reason, return_sub_reason, return_type_detail, return_date, return_quantity: number, return_received: boolean, return_received_date, net_bank, refund_amount, settlement_date, commission, fixed_fee, collection_fee, pick_pack_fee, shipping_fee, reverse_shipping, franchise_fee, tcs, tds, gst_on_mp_fees, net_profit, uploaded_at }],
  total: number, page: number, pageSize: number, pages: number
}`,
  'POST /api/fetch': `{ ordersCount, returnsCount, settlementsCount, ok: boolean }`,
  'GET /api/returns': `{
  total: number, orders: number, unmatched: number,
  data: [{ orderItemId, orderId, orderDate, sku, category, deliveryState, finalInvoiceAmount, myShare, returnId, returnType, returnReason, returnSubReason, returnStatus, returnCompletionType, finalCondition, returnDate }]
}`,
  'GET /api/return-trend': `[{ period, orders, returns, customerReturns, courierReturns, otherReturns, returnRate }]`,
  'GET /api/return-reasons': `[{ reason, count, amount }]`,
  'GET /api/return-types': `[{ type, count, label }]`,
  'GET /api/sku-return-summary': `{
  months: [text],
  data: [{ sku, masterSku, month, gross: number, returns: number, rto: number, net: number, returnPct: number }],
  skuView
}`,
  'GET /api/returns/tracking': `{
  success: boolean,
  data: [{ order_id, order_item_id, order_date, sku, return_id, marketplace_return_status, primary_pv_output, physical_condition, manual_spf_status, claim_id, spf_claim_status, spf_amount }],
  total: number, page: number, limit: number
}`,
  'GET /api/upload/returns-received/summary': `{ total: number, received: number, notReceived: number, good: number, bad: number, spfPending: number }`,
  'GET /api/upload/returns-received/mismatches': `{
  data: [{ order_item_id, return_date, return_reason, return_type, return_status, final_condition }],
  total: number, page: number, pageSize: number
}`,
  'GET /api/upload/returns/tracker': `{
  data: [{ order_item_id, order_id, fsn, sku, category, marketplace, return_type, return_reason, return_status, system_condition, return_date, order_date, quantity: number, invoice_amount, is_received: boolean, is_bad_return: boolean, received_date, notes, spf_deducted, spf_received: boolean, spf_received_date, spf_received_amount, net_bank }],
  total: number, page: number, pageSize: number
}`,
  'GET /api/upload/spf-summary': `{ ordersWithSpf: number, spfDeducted: number, ordersReceived: number, spfReceived: number, spfPending: number }`,
  'GET /api/upload/spf-tracking': `{
  data: [{ order_item_id, order_date, payment_date, spf_deducted, spf_received: boolean, spf_received_date, spf_received_amount, spf_status, has_return: boolean, return_reason, final_condition, return_type }],
  total: number, page: number, pageSize: number
}`,
  'GET /api/profit-analysis': `{
  summary: { totalOrders: number, grossRevenue: number, bankReceived: number, totalRefunds: number, netBank: number, netMarginPct: number, totalCogs: number, fkTotalFees: number, grossProfit: number, profitMarginPct: number, returnCount: number, returnRate: number, cogsConfigured: boolean, fees: { commission: number, fixedFee: number, collectionFee: number, pickPack: number, shipping: number, reverseShipping: number, franchiseFee: number, tcs: number, tds: number, gstOnFees: number, otherFee: number }, chargesAdjustment: { applied: boolean, available: boolean, hiddenFees: […], hiddenAmount: number, customByType: […], customCount: number, customAmount: number, feeTotal: number, netBank: number, netMarginPct: number, grossProfit: number, profitMarginPct: number } },
  trend: [{ period, orders, revenue, bankReceived: number, refunds: number, netBank: number, cogs, fkTotalFees, grossProfit: number, profitMarginPct: number, returnRate: number }],
  byCategory: [{ category, orders, revenue, bankReceived: number, refunds: number, netBank: number, cogs, fkTotalFees, commission, fixedFee, collectionFee, returns, grossProfit: number, profitMarginPct: number, returnRate: number }],
  bySkuTop: [{ sku, masterSku, category, orders, revenue, bankReceived: number, refunds: number, netBank: number, cogs, fkTotalFees, units, returns, grossProfit: number, profitMarginPct: number, returnRate: number, gpPerUnit: number, cogsPerUnit: number, hasCogs: boolean }],
  byVbSku: [{ vbExportSku, category, weightSlab, orders: number, revenue: number, bankReceived: number, refunds: number, netBank: number, cogs: number, fkTotalFees: number, units: number, returns: number, listingCount: number, listingSkus: [text], grossProfit: number, profitMarginPct: number, returnRate: number, gpPerUnit: number, cogsPerUnit: number, marginPct: number, hasCogs: boolean }],
  byAccount: [{ sellerAccount, orders, revenue, bankReceived: number, refunds: number, netBank: number, cogs, fkTotalFees, returns, grossProfit: number, profitMarginPct: number, returnRate: number }],
  byZone: [{ shippingZone, orders, revenue, bankReceived: number, refunds: number, netBank: number, cogs, fkTotalFees, returns, grossProfit: number, profitMarginPct: number, returnRate: number }],
  unmergedSummary: { unmergedSkuCount: number, unmergedOrderCount: number, unmergedRevenue: number }
}`,
  'GET /api/profit-analysis/unmerged-skus': `{
  unmerged: [{ sku, marketplace, category, order_count, units, total_revenue, first_seen, last_seen }],
  total: number
}`,
  'GET /api/fee-breakdown': `{ commission, fixedFee, collectionFee, pickPackFee, shippingFee, reverseShipping, franchiseFee, tcs, tds, gstOnMp, otherFee }`,
  'GET /api/settlement/summary': `{ totalOrders, settledCount, partialReturnCount, fullyReturnedCount, clawbackCount, unsettledCount, totalBankReceived, totalDeducted, netBank, totalRefundAmount, settlementRate: number }`,
  'GET /api/settlement/trend': `[{ period, received, deducted, net, count }]`,
  'GET /api/settlement/unsettled-summary': `{
  total: number, totalAmount: number,
  byCategory: [{ category, count, orderAmount }]
}`,
  'GET /api/settlement/monthly-statement': `{
  months: [text],
  data: [{ month, period, description, category, credits: number, debits: number, net: number, pct: number }]
}`,
  'GET /api/settlement/sale-statement': `{
  saleData: [{ saleMonth, monthKey, monthSort, orderCount: number, grossSale: number, returnAmount: number, netSale: number, totalMpFees: number, bankReceived: number, settledCount: number, pendingCount: number, returnCount: number, pendingInvoice: number, pendingVbFees: number, pendingExpectedNet: number, settlementPct: number }],
  cashFlow: [{ paymentMonth, monthSort, settledCount: number, cashIn: number, cashOut: number, spf: number, storage: number, ads: number, referral: number, platform: number, other: number, totalReceived: number }]
}`,
  'GET /api/settlement/non-order-detail': `{
  source, month, total: number,
  rows: [{ date, neft_id, service_name, fsn, listing_id, warehouse_state, product_sub_category, chargeable_weight_slab, storage_fee, removal_fee, marketplace_fees, amount }]
}`,
  'GET /api/statement/data': `{
  months: [text],
  data: [{ month, period, description, credits: number, debits: number, net: number, pct: number, category }]
}`,
  'GET /api/reconcile/summary': `{
  total_rows, settled_items, total_sale, total_offer, total_deductions, bank_received, returned_items, multi_settled_rows, suspicious_negative, period_start, period_end, neft_count, unsettled_items, unsettled_amount,
  nonOrder: { spf_total, storage_total, ads_total, google_ads_total, myntra_nod_total, meesho_claims_total, meesho_referral_total, meesho_platform_total }
}`,
  'GET /api/reconcile/items': `{
  data: [{ order_item_id, order_id, order_date, payment_date, neft_id, seller_sku, category, fulfilment_type, shipping_zone, quantity, return_type, item_return_status, commission_rate, sale_amount, total_offer_amount, my_share, bank_settlement, commission, fixed_fee, collection_fee, pick_pack_fee, shipping_fee, reverse_shipping, no_cost_emi_fee, installation_fee, tech_visit_fee, uninstallation_fee, customer_addon_recovery, franchise_fee, shopsy_marketing_fee, cancellation_fee, tcs, tds, gst_on_mp_fees, offer_amount_discount_mp, total_discount_mp_fee, total_deductions, settlement_count, suspicious_negative: number, return_status, return_reason, ret_type, order_category, orders_status }],
  total: number, page: number, pageSize: number
}`,
  'GET /api/reconcile/unsettled': `{
  data: [{ order_item_id, order_id, order_date, sku, category, fulfilment_type, orders_status, final_invoice_amount, weight_slab, shipping_zone, marketplace, seller_account, return_status, ret_type, return_reason }],
  total: number, page: number, pageSize: number
}`,
  'GET /api/reconcile/by-order': `{
  orderId, totalItems: number, settledCount: number, unsettledCount: number, totalInvoice: number, totalSettled: number,
  items: [{ order_id, marketplace, seller_account, order_item_id, order_date, sku, category, fulfilment_type, orders_status, final_invoice_amount, qty: number, neft_id, payment_date, sale_amount, bank_settlement, commission, fixed_fee, collection_fee, pick_pack_fee, shipping_fee, reverse_shipping, tcs, tds, gst_on_mp_fees, settlement_return_type, item_return_status, return_status, return_reason, is_settled: boolean }]
}`,
  'GET /api/reconcile/unified-linkup': `{
  data: [{ id: number, order_id, order_item_id, order_date, marketplace, seller_account, sku, category, fulfilment_type, orders_status, final_invoice_amount, return_status, return_type, return_reason, total_sale_amount: number, total_bank_settlement: number, total_refund: number, settlement_count: number }],
  total: number, page: number, pageSize: number
}`,
  'GET /api/reconcile/non-order': `{
  spf: [{ neft_id, payment_date, claim_id, settlement_value, protection_reason, seller_sku, fsn }],
  storage: [{ neft_id, payment_date, service_name, settlement_value, fsn, storage_fee, removal_fee, warehouse_state }],
  ads: [{ neft_id, payment_date, transaction_type, settlement_value, campaign_id, gst_on_ads }],
  googleAds: [{ neft_id, payment_date, service_name, settlement_value, total_amount, gst_on_service }],
  amazonNonOrder: [{ neft_id, payment_date, transaction_type, amount_type, service_name, settlement_value, reference_id }],
  myntraNod: […],
  myntraNodSummary: { totalRows: number, netTotal: number, totalCredits: number, totalDebits: number, marketingTotal: number, marketingCount: number, mfbTotal: number, mfbCount: number, serviceInvoicesTotal: number, serviceInvoicesCount: number, splitNodTotal: number, splitNodCount: number, spfTotal: number, spfCount: number, creditNotesTotal: number, creditNotesCount: number, logisticsReimbTotal: number, logisticsReimbCount: number, otherTotal: number, otherCount: number },
  meeshoClaims: [{ neft_id, payment_date, order_item_id, sku, settlement_value, description, transaction_id, type, account }]
}`,
  'GET /api/upload/unsettled-orders': `{
  data: [{ order_item_id, order_id, fsn, sku, category, marketplace, order_date, invoice_amount, orders_status, fulfilment_type, days_pending: number, has_return: boolean, return_type, return_status, settlement_status, net_bank, refund_debited, first_payment_date }],
  total: number, totalValue: number
}`,
  'GET /api/reconcile/outstanding/summary': `{
  configured: boolean,
  kpis: { total_orders: number, returns: number, marketplace_fees: number, payment_received: number, not_payable: number, settlement_difference: number, unsettled: number, settled_not_paid: number, settled_adjusted: number, total_outstanding: number },
  b2c: { channels: [{ channel_key, channel_name, icon, total_orders_count: number, total_orders_amount: number, returns_orders_count: number, returns_amount: number, marketplace_fees: number, payment_received: number, orders_count: number, unsettled: number, not_payable_count: number, not_payable_amount: number, no_payment_count: number, no_payment_amount: number, settled_not_paid: number, settled_adjusted: number, aging_0_15: number, aging_16_30: number, aging_31_60: number, aging_60_plus: number, settlement_difference: number, total: number, has_accounts: boolean, accounts: [{ account_key, account_name, seller_id, total_orders_count: number, total_orders_amount: number, returns_orders_count: number, returns_amount: number, marketplace_fees: number, payment_received: number, orders_count: number, unsettled: number, not_payable_count: number, not_payable_amount: number, no_payment_count: number, no_payment_amount: number, settled_not_paid: number, settled_adjusted: number, aging_0_15: number, aging_16_30: number, aging_31_60: number, aging_60_plus: number, settlement_difference: number, total: number }] }], total: { total_orders_count: number, total_orders_amount: number, returns_orders_count: number, returns_amount: number, marketplace_fees: number, payment_received: number, orders_count: number, unsettled: number, not_payable_count: number, not_payable_amount: number, no_payment_count: number, no_payment_amount: number, settled_not_paid: number, settled_adjusted: number, aging_0_15: number, aging_16_30: number, aging_31_60: number, aging_60_plus: number, settlement_difference: number, total: number } },
  d2c: { last_payment_date, vendors: [{ vendor_key, vendor_name, settled_not_paid: number, settled_adjusted: number, total: number, overdue: number, due_in_grace: number, upcoming: number, due_total: number }], total: { settled_not_paid: number, settled_adjusted: number, total: number, overdue: number, due_in_grace: number, upcoming: number } }
}`,
  'GET /api/reconcile/outstanding/orders': `{
  data: [{ order_item_id, order_id, order_date, days_outstanding: number, aging_bucket, sku, category, fulfilment_type, orders_status, final_invoice_amount, qty: number, weight_slab, shipping_zone, marketplace, seller_account, return_status, ret_type, return_reason }],
  total: number, total_amount: number, page: number, pageSize: number, type
}`,
  'GET /api/reconcile/outstanding/invoices': `{
  data: [{ id: number, marketplace, seller_account, invoice_number, invoice_date, dispatch_date, sku, product_title, quantity: number, invoice_amount, net_payable, amount_received, pending_balance, payment_date, payment_reference, status, notes, days_outstanding: number }],
  total: number, total_pending: number, total_net_payable: number, total_received: number, page: number, pageSize: number
}`,
  'GET /api/reconcile/outstanding/config': `{
  success: boolean,
  data: [{ id: number, channel_type, channel_key, channel_name, grace_period_days: number, payment_cycle_days: number, cashback_rate, is_active: boolean, updated_at }]
}`,
  'GET /api/rate-card/reconcile': `{
  marketplace, sellerAccount, rulesConfigured: boolean,
  summary: { totalOrders: number, ordersWithSettlement: number, settledOrders: number, checkedOrders: number, noRuleOrders: number, overchargedCount: number, underchargedCount: number, returnOrders: number, issueCount: number, issuePct: number, totalOvercharged: number, totalUndercharged: number, saleValue: number, invoiceValue: number, netSettlement: number, refunds: number, totalDeducted: number, deductionPct: number, feeVariance: number, expectedNet: number },
  byFee: [{ key, label, group, compared: boolean, charged: number, expected: number, chargedCompared: number, variance: number, comparedOrders: number, coveragePct: number, pctOfSales: number, pctOfTotal: number }],
  statutoryGst: { label, expected: number, charged: number, variance: number },
  byMonth: [{ month, orders: number, ordersWithSettlement: number, settledOrders: number, checkedOrders: number, issueCount: number, returnOrders: number, returnAmount: number, saleValue: number, invoiceValue: number, netSettled: number, totalDeducted: number, feeVariance: number, expectedNet: number, effectiveRatePct: number }],
  issues: { rows: [{ orderItemId, orderDate, month, sellerAccount, masterCategory, rateCategory, rateCategoryKey, brand, invoiceAmount: number, feeBase: number, quantity: number, status, issues: [{ key, fee, expected: number, actual: number, diff: number, overcharged: boolean, disputeStatus }], totalOvercharge: number, totalUndercharge: number }], total: number, page: number, pageSize: number, status }
}`,
  'POST /api/rate-card/calculate': `{ category, price: number, quantity: number, unitPrice: number, commissionRate: number, commission: number, fixedFee: number, collectionFeeRate: number, collectionFee: number, pickPack: number, franchiseFee: number, reverseShipping: number, gstOnFees: number, tcs: number, totalFees: number, netToSeller: number, marginPct: number, commissionMeta: {…}, fixedFeeMeta: {…}, collectionFeeMeta: {…}, pickPackMeta: {…}, reverseShippingMeta: {…}, franchiseFeeMeta: {…} }`,
  'GET /api/rate-card/config/:type': `{
  rows: [{ id: number, category, start_date, end_date, marketplace, seller_account, brand_name, price_min, price_max, rate, fulfilment_type, prepaid, postpaid, prepaid_type, postpaid_type, price_scope, local_fee, zonal_fee, national_fee, weight_min, weight_max, base_weight, increment_weight, local_additional_fee, zonal_additional_fee, national_additional_fee, weight_slab }]
}`,
  'GET /api/rate-card/config-status': `{
  configured: boolean, marketplace, seller_account,
  types: { commission: number, fixed_fee: number, collection_fee: number, pick_pack: number, reverse_shipping: number, franchise_fee: number },
  totalRows: number
}`,
  'GET /api/rate-card/config/categories': `{
  categories: [text]
}`,
  'GET /api/rate-card/versions': `{
  versions: [{ id, version_name, status, effective_from, effective_to, created_at, published_at, created_by: number, published_by: number }]
}`,
  'GET /api/rate-card/accounts': `{
  accounts: [{ account_id, display_name }]
}`,
  'GET /api/rate-card/categories': `{
  categories: [text]
}`,
  'GET /api/rate-card/verticals': `{
  verticals: [text],
  samples: [{ category, fsn, sku }]
}`,
  'GET /api/rate-card/unconfigured-categories': `{
  marketplace, unconfiguredCount: number,
  categories: [{ category, order_count }]
}`,
  'GET /api/rate-card/brand-fsn-catalog': `{
  success: boolean, count: number,
  catalog: […]
}`,
  'GET /api/rate-card/sync-status': `{
  marketplace, hasCookies: boolean, sessionManagedBy, sessionStatusMessage,
  latestVersion: { id, version_name, status, effective_from, created_at, published_at },
  sellerAccount
}`,
  'GET /api/rate-card/daily-validation/last': `{ success: boolean, extraction: {…} }`,
  'GET /api/rate-card/daily-validation/runs': `{
  success: boolean,
  runs: [{ id, marketplace, seller_account, extraction_date, status, source, effective_date, effective_date_source, approval_status, approved_by, approved_at, version_id, error_message, parameters_summary: {…}, anomalies: […], decision_log: […], alerted_at, created_at, changes: {…}, analysis: {…}, approvable: boolean }]
}`,
  'GET /api/rate-card/fee-signals': `{
  success: boolean,
  signals: [{ id, marketplace, seller_account, source, location, label, sample: {…}, occurrences: number, status, worker_job_id, alerted_at, acknowledged_by, acknowledged_at, first_seen_at, last_seen_at }]
}`,
  'GET /api/upload/status': `{
  configured: boolean,
  counts: { settlements, fk_spf_claims, fk_storage_recall, fk_ads, fk_google_ads, orders: number, returns: number, fk_settlement_orders: number, amazon_orders: number, amazon_fba_returns: number, amazon_flex_returns: number, amazon_settlement_lines: number, myntra_ej_orders: number, myntra_ej_returns: number, myntra_ej_invoices: number, myntra_vb_orders: number, myntra_vb_returns: number, myntra_vb_invoices: number },
  logs: [{ id, data_type, filename, marketplace, rows_inserted: number, rows_updated: number, rows_skipped: number, status, error_msg, remark, data_cleared_at, cleared_by, cleared_by_email, clear_reason, cleared_row_counts: {…}, uploaded_at }],
  dataCoverage: { <name>: { marketplace, logTypes: [text], rows: number, periodStart, periodEnd, lastUploadedAt } }
}`,
  'GET /api/upload/history': `{
  configured: boolean,
  rows: [{ id, data_type, filename, marketplace, rows_inserted: number, rows_updated: number, rows_skipped: number, status, error_msg, remark, uploaded_at, data_cleared_at, cleared_by, cleared_by_email, clear_reason, cleared_row_counts: {…} }],
  pagination: { page: number, pageSize: number, total: number }
}`,
  'GET /api/upload/log/:id/skipped': `{
  total: number, page: number, pageSize: number,
  rows: [{ rowNum: number, reason, data: {…} }]
}`,
  'GET /api/upload/fields/:type': `{
  fields: [text]
}`,
  'GET /api/upload/flipkart-settlement/progress/:jobId': `{ status, sheet, sheetDone: number, sheetTotal: number }`,
  'GET /api/upload/linkage-health': `{
  configured: boolean, marketplace, orders: number, withItemId: number, missingItemId: number, itemIdPct: number, returns: number, settled: number, unsettled: number, settledPct: number, returnsMatched: number, returnsMatchedPct: number,
  checklist: [{ key, label, required: boolean }]
}`,
  'GET /api/upload/data-health': `{
  configured: boolean, checkedAt, issues: number,
  checks: [{ key, title, detail, action, count: number, items: [{ scope, count: number, firstDate, lastDate }], repair }]
}`,
  'GET /api/upload/sku-master': `{
  total: number, page: number, pageSize: number,
  data: [{ id: number, master_sku, marketplace, listing_sku, category, cogs, launch_date, product_name, weight_slab, created_at }]
}`,
  'GET /api/upload/sku-master/unmapped': `{
  unmapped: [{ sku, marketplace, category, order_count, total_revenue, last_order_date, first_order_date }],
  total: number
}`,
  'GET /api/upload/vb-export-skus': `{
  total: number, page: number, pageSize: number,
  data: [{ vb_export_sku, category, cogs, weight_slab, product_name, created_at, updated_at, listings_count }]
}`,
  'GET /api/upload/catalog-cogs': `{
  total: number, page: number, pageSize: number,
  data: [{ id: number, marketplace, catalog_id, category, cogs, product_name, brand_name, updated_at, created_at }]
}`,
  'GET /api/upload/catalog-cogs/unmapped': `{
  unmapped: [{ catalog_id, marketplace, category, order_count, profit_gap_orders, total_revenue, first_order_date, last_order_date }],
  total: number
}`,
  'GET /api/omsguru-sync/status': `{
  enabled: boolean, credentialsConfigured: boolean,
  runs: [{ id, trigger, mode, status, started_at, finished_at, summary: { channels, masterSkus, fetchedSkus, fetchedListings, added, ordersLinked, sizedOrdersLinked, needsCategory, conflicts, marketplaces: [{ marketplace, listings, linked }] }, error_msg }]
}`,
  'GET /api/omsguru-sync/listings': `{
  data: [{ row_id, marketplace, account_name, listing_id, seller_sku, vb_export_sku, omsguru_sku, category, title, retail_price: number, image_url, last_seen_at }],
  total: number, page: number, pageSize: number
}`,
  'GET /api/amazon-sync/status': `{
  enabled: boolean, credentialsConfigured: boolean,
  runs: [{ id, trigger, status, started_at, finished_at, summary: {…}, error_msg }],
  cursors: [{ stream, synced_through, last_success_at }],
  failingChunks: […],
  firstFetch: { floor, state, percent: number, running: boolean, streams: [{ stream, label, syncedThrough, lastSuccessAt, percent: number, state, chunksDone: number, chunksFailing: number, lastError }] },
  notes: […]
}`,
  'GET /api/amazon-sync/order/:orderId': `{
  found: boolean, orderId,
  lines: [{ order_item_id, sku, fnsku, product_name, qty: number, order_date, purchase_date_time, last_updated_date, order_status, item_status, orders_status, return_type, fulfilment_type, warehouse_id, shipping_zone, payment_method, final_invoice_amount: number, shipping_fee, delivery_city, delivery_state, delivery_pincode, selling_channel, ship_service_level, is_replacement_order: boolean, original_order_id, vb_export_sku, uploaded_at }],
  returns: […],
  reimbursements: […],
  settlements: […],
  settlementTotals: { sale: number, refunds: number, fees: number, other: number, net: number },
  reimbursementTotal: number,
  timeline: [{ at, type, label }],
  flags: [{ code, message }],
  syncedThrough: { orders }
}`,
  'GET /api/upload/amazon-settlement/progress/:jobId': `{ status, msg, percent: number, totalRows: number, linesInserted: number }`,
  'GET /api/upload/amazon-settlement/summary': `{
  period: { start, end, settlement_count, total_deposit, gross_sales, total_fba_fee, closing_fee, total_refunds, total_commission, non_order_net, non_order_credits, non_order_debits, inventory_reimbursement_total },
  byFeeType: [{ fee_type, count, total }],
  deposits: [{ settlement_id, deposit_date, total_amount }],
  nonOrderByCategory: […]
}`,
  'GET /api/upload/amazon-settlement/pivot': `{
  filters: {…},
  grand: { line_count, order_count, multi_settlement_order_count, settlement_count, gross_principal, refund_principal, sale_amount, taxes_total, shipping_total, gift_wrap_total, commission_total, fba_fee_total, closing_fee_total, tech_fee_total, tcs_total, tds_total, promotion_total, inventory_reimbursement, fee_refunds, net_settled },
  rows: [{ order_id, sku, order_item_code, last_settlement_id, settlement_count, settlement_ids: [text], first_posted, last_posted, line_count, lines_order, lines_refund, lines_fee_refund, has_refund: boolean, has_fee_refund: boolean, gross_principal, refund_principal, sale_amount, taxes_total, shipping_total, gift_wrap_total, commission_total, fba_fee_total, closing_fee_total, tech_fee_total, tcs_total, tds_total, promotion_total, inventory_reimbursement, fee_refunds, net_settled, real_order_item_id, order_date, qty: number, fulfilment_type, brand_name, product_category, warehouse_id, shipping_zone, expected_revenue, master_sku, cogs }],
  pagination: { page: number, pageSize: number, total: number }
}`,
  'GET /api/upload/amazon-settlement/non-order': `{
  filters: { settlement_id, month },
  grand: { credit_total: number, debit_total: number, net_amount: number, count: number },
  totals: [{ category, count, net_amount, credit_total, debit_total, first_posted, last_posted }],
  lines: [{ id, settlement_id, posted_date, posted_at, transaction_type, amount_type, amount_description, amount, order_id, sku, adjustment_id, category }],
  pagination: { page: number, pageSize: number, total: number }
}`,
  'GET /api/upload/amazon-settlement/reconciliation': `{
  filters: { month, settlement_id, seller_account },
  feeCatalog: [{ code, label, programs: [text], defaultBasis, reconcilable: boolean, description }],
  rules: [{ id, seller_account, fee_code, program, category, brand_name, weight_slab, start_date, end_date, price_min, price_max, calculation_basis, rate, tax_rate, priority: number, is_active: boolean, notes, shipping_zone, source, created_at, updated_at }],
  summary: { orderLines: number, saleLines: number, refundLines: number, grossSales: number, refundValue: number, netSettlement: number, actualFees: number, comparedFees: number, expectedFees: number, potentialOvercharge: number, configuredComparisons: number, returnReviewCharges: number, sharedShipmentCharges: number, unconfiguredCharges: number, fbaLines: number, flexLines: number, mixedLines: number, unknownProgramLines: number },
  feeBreakdown: [{ code, label, actualBase: number, actualTax: number, credits: number, actualTotal: number, comparedTotal: number, expectedTotal: number, variance: number, eligibleLines: number, configuredLines: number, returnReviewLines: number, sharedShipmentLines: number, unconfiguredLines: number }],
  rows: [{ order_id, sku, first_posted, last_posted, line_count, order_line_count, refund_line_count, has_refund: boolean, has_fee_refund: boolean, settlement_quantity: number, sale_amount, refund_amount, principal_amount, product_tax_amount, shipping_amount, shipping_tax_amount, shipping_discount_amount, shipping_tax_discount_amount, tcs_amount, tds_amount, net_settlement, has_fba_pick_pack: boolean, has_technology_fee: boolean, has_weight_handling: boolean, commission_base, commission_tax, commission_credit, fixed_closing_fee_base, fixed_closing_fee_tax, fixed_closing_fee_credit, fba_pick_pack_base, fba_pick_pack_tax, fba_pick_pack_credit, fba_weight_handling_base, fba_weight_handling_tax, fba_weight_handling_credit, technology_fee_base, technology_fee_tax, technology_fee_credit, refund_fee_base, refund_fee_tax, refund_fee_credit, return_processing_fee_base, return_processing_fee_tax, return_processing_fee_credit, shipping_chargeback_base, shipping_chargeback_tax, shipping_chargeback_credit, order_date, order_quantity: number, shipping_zone, order_item_id, is_exchange: boolean, order_unit_price: number, category, brand_name, seller_account, weight_slab, program, quantity: number, fee_category, order_lines: number, fees: { <name>: { code, label, actualBase: number, actualTax: number, credits: number, actualTotal: number, ruleId, waiver: {…}, expectedBase: number, expectedTax: number, expectedTotal: number, variance: number, status } } }],
  pagination: { page: number, pageSize: number, total: number }
}`,
  'GET /api/upload/amazon-settlement/rate-rules': `{
  feeCatalog: [{ code, label, programs: [text], defaultBasis, reconcilable: boolean, description }],
  rules: [{ id, seller_account, fee_code, program, category, brand_name, weight_slab, start_date, end_date, price_min, price_max, calculation_basis, rate, tax_rate, priority: number, is_active: boolean, notes, shipping_zone, source, created_at, updated_at }]
}`,
  'GET /api/upload/amazon-settlement/published-rate-card': `{
  source: { url, refundFeeUrl, capturedOn, effectiveFrom, closingRevisedOn },
  feeCategories: [text],
  stepLevels: [text],
  stepLevel,
  fbaNetworks: [text],
  fbaNetwork, loadedRules: number,
  categories: [{ category, orders: number, loaded, suggested }],
  unlinked: { skus: number, orders: number }
}`,
  'GET /api/upload/amazon-settlement/fee-waivers': `{ waivers: [{ id, seller_account, fee_code, fee_category, brand_name, price_min, price_max, rate, start_date, end_date, created_at }] }`,
  'GET /api/amazon-fc': `[{ fc_code, city, state, fc_type }]`,
  'GET /api/meesho/summary': `{
  account, basis, from, to,
  cohort: { suborders: number, definition },
  orders: { rawOrderRows: number, orderEvents: number, suborders: number, parentOrders: number, orderedUnits: number, lifecycle: { Delivered: number, Cancelled: number, RTO: number, Exchange: number, Lost: number, Disposed: number, CONFLICT: number, Unknown: number }, ambiguousQuantitySuborders: number, priceFallbackSuborders: number, supplierOrderValue },
  returns: { events: number, customerReturnEvents: number, courierReturnEvents: number, returnedSuborders: number, customerReturnSuborders: number, courierReturnSuborders: number, bothTypesSuborders: number, returnEventQty: number, returnedUnits: number, returnedWithoutOrder: number, eligibleSaleSuborders: number, returnedEligibleSuborders: number, returnRatePct: number, eligibleDefinition },
  payments: { postingCount: number, transactionCount: number, suborders: number, paidPositive: number, paidNegative: number, paidZero: number, grossSale, refundSigned, refundMagnitude, netCredited, reportedSettlement, calculatedSettlement, settlementResidual, residualPostings: number, components: { revenue_fixed_fee, revenue_warehousing_fee, return_premium, return_premium_reversal, commission_fee, gold_platform_fee, mall_platform_fee, deduction_fixed_fee, deduction_warehousing_fee, return_shipping_charge, gst_compensation_prp_shipping, shipping_charge, other_support_service_charge, waiver, net_other_support_service_charge, gst_on_net_support_service_charge, tcs, tds, compensation, claims, recovery }, charges: { commission, fixedFee, warehousing, shipping, reverseShipping, tcs, tds, gstOnSupportService, other }, adjustments: { claims, compensation, recovery }, signConvention },
  nonOrder: { ads: { rows: number, adCost, creditsWaiversDiscounts, netAdCost, gst, totalAdsCost }, referral: { rows: number, netReferralAmount, taxes }, platform: { rows: number, net, compensation, recovery } },
  bridge: { provisional: boolean, orderSettlement, ads, referralNet, platformNet, total, bankConfirmation, note },
  bankConfirmation
}`,
  'GET /api/meesho/suborders': `{
  account, basis, from, to, page: number, pageSize: number, total: number, sort,
  data: [{ seller_account, suborder_no, parent_order_id, has_order: boolean, has_return: boolean, has_payment: boolean, order_event_count: number, first_order_date, latest_event_date, latest_status, status_conflict: boolean, lifecycle_status, original_qty: number, original_size, latest_size, sku, product_name, catalog_id, state, is_ad_order: boolean, original_packet_id, latest_packet_id, original_listed_price, original_discounted_price, supplier_order_value, price_fallback: boolean, order_ambiguous: boolean, return_event_count: number, customer_return_events: number, rto_events: number, first_return_date, latest_return_date, return_event_qty: number, returned_units: number, return_types, return_subtypes, latest_return_status, posting_count: number, transaction_count: number, first_payment_date, last_payment_date, latest_live_status, gross_credited_sale, signed_return_sale, net_credited_sale, final_settlement, calculated_settlement, settlement_residual, residual_postings: number, revenue_fixed_fee, revenue_warehousing_fee, return_premium, return_premium_reversal, commission_fee, gold_platform_fee, mall_platform_fee, deduction_fixed_fee, deduction_warehousing_fee, return_shipping_charge, gst_compensation_prp_shipping, shipping_charge, other_support_service_charge, waiver, net_other_support_service_charge, gst_on_net_support_service_charge, tcs, tds, compensation, claims, recovery, settlement_class, linkage_status, updated_at }],
  totals: { suborders: number, ordered_units: number, returned_units: number, postings: number, supplier_order_value, gross_credited_sale, signed_return_sale, net_credited_sale, final_settlement }
}`,
  'GET /api/meesho/suborders/:suborderNo': `{
  account, suborderNo,
  rollup: { seller_account, suborder_no, parent_order_id, has_order: boolean, has_return: boolean, has_payment: boolean, order_event_count: number, first_order_date, latest_event_date, latest_status, status_conflict: boolean, lifecycle_status, original_qty: number, original_size, latest_size, sku, product_name, catalog_id, state, is_ad_order: boolean, original_packet_id, latest_packet_id, original_listed_price, original_discounted_price, supplier_order_value, price_fallback: boolean, order_ambiguous: boolean, return_event_count: number, customer_return_events: number, rto_events: number, first_return_date, latest_return_date, return_event_qty: number, returned_units: number, return_types, return_subtypes, latest_return_status, posting_count: number, transaction_count: number, first_payment_date, last_payment_date, latest_live_status, gross_credited_sale, signed_return_sale, net_credited_sale, final_settlement, calculated_settlement, settlement_residual, residual_postings: number, revenue_fixed_fee, revenue_warehousing_fee, return_premium, return_premium_reversal, commission_fee, gold_platform_fee, mall_platform_fee, deduction_fixed_fee, deduction_warehousing_fee, return_shipping_charge, gst_compensation_prp_shipping, shipping_charge, other_support_service_charge, waiver, net_other_support_service_charge, gst_on_net_support_service_charge, tcs, tds, compensation, claims, recovery, settlement_class, linkage_status, updated_at },
  orderEvents: [{ id, seller_account, suborder_no, event_key, credit_status_raw, credit_status, event_date, catalog_id, order_source_raw, is_ad_order: boolean, state_raw, product_name, sku, size, quantity: number, listed_price, discounted_price, packet_id, revision: number }],
  returnEvents: [{ id, seller_account, suborder_no, return_event_id, source_serial: number, product_title, sku, variation, meesho_pid, category_raw, returned_qty: number, order_number_raw, order_number_cell_type, dispatch_date, return_created_date, return_type_raw, return_type, subtype_raw, subtype, expected_delivery_date, courier, awb_raw, awb_cell_type, awb_display, tracking_url, awb_link_candidate, awb_confidence, status_raw, status, attempt_raw, attempt: number, return_price_type, return_reason, return_sub_reason, revision: number }],
  postings: [{ id, seller_account, transaction_id, suborder_no, payment_date, order_datetime, dispatch_date, product_name, supplier_sku, catalog_id, order_source, live_order_status, product_gst_pct, listing_price_incl_tax, quantity: number, final_settlement_amount, price_type, sale_amount, sale_return_amount, commission_pct, tds_rate_pct, revenue_fixed_fee, revenue_warehousing_fee, return_premium, return_premium_reversal, commission_fee, gold_platform_fee, mall_platform_fee, deduction_fixed_fee, deduction_warehousing_fee, return_shipping_charge, gst_compensation_prp_shipping, shipping_charge, other_support_service_charge, waiver, net_other_support_service_charge, gst_on_net_support_service_charge, tcs, tds, compensation, claims, recovery, compensation_reason, claims_reason, recovery_reason, calculated_settlement, settlement_residual, formula_version, revision: number }],
  revisions: { total: number, events: number, postings: number }
}`,
  'GET /api/meesho/transactions': `{
  account, from, to, page: number, pageSize: number, total: number, sort,
  data: [{ transaction_id, payment_date, posting_count: number, suborders: number, settlement, gross_sale, refund, calculated_settlement, settlement_residual, residual_postings: number }],
  totals: { transactions: number, postings: number, settlement, gross_sale, refund }
}`,
  'GET /api/meesho/transactions/:transactionId': `{
  account, transactionId, page: number, pageSize: number, total: number,
  transaction: { transaction_id, payment_date, posting_count: number, suborders: number, settlement, gross_sale, refund, settlement_residual, revenue_fixed_fee, revenue_warehousing_fee, return_premium, return_premium_reversal, commission_fee, gold_platform_fee, mall_platform_fee, deduction_fixed_fee, deduction_warehousing_fee, return_shipping_charge, gst_compensation_prp_shipping, shipping_charge, other_support_service_charge, waiver, net_other_support_service_charge, gst_on_net_support_service_charge, tcs, tds, compensation, claims, recovery },
  postings: [{ id, seller_account, transaction_id, suborder_no, payment_date, order_datetime, dispatch_date, product_name, supplier_sku, catalog_id, order_source, live_order_status, product_gst_pct, listing_price_incl_tax, quantity: number, final_settlement_amount, price_type, sale_amount, sale_return_amount, commission_pct, tds_rate_pct, revenue_fixed_fee, revenue_warehousing_fee, return_premium, return_premium_reversal, commission_fee, gold_platform_fee, mall_platform_fee, deduction_fixed_fee, deduction_warehousing_fee, return_shipping_charge, gst_compensation_prp_shipping, shipping_charge, other_support_service_charge, waiver, net_other_support_service_charge, gst_on_net_support_service_charge, tcs, tds, compensation, claims, recovery, compensation_reason, claims_reason, recovery_reason, calculated_settlement, settlement_residual, formula_version, revision: number }]
}`,
  'GET /api/meesho/non-order': `{
  account, from, to, dateBasis,
  ads: [{ id, seller_account, deduction_duration, deduction_date, campaign_id, duration_start, duration_end, ad_cost, credits_waivers_discounts, net_ad_cost, gst, total_ads_cost }],
  referral: [{ id, seller_account, reward_id, payment_date, store_name, reason, net_referral_amount, taxes_raw, taxes }],
  platform: [{ id, seller_account, entry_date, program_name, reason, amount_incl_gst }],
  totals: { ads: { rows: number, adCost, creditsWaiversDiscounts, netAdCost, gst, totalAdsCost }, referral: { rows: number, netReferralAmount, taxes }, platform: { rows: number, net, compensation, recovery } },
  rowCap: number,
  bridge: { provisional: boolean, orderSettlement, ads, referralNet, platformNet, total, bankConfirmation, note }
}`,
  'GET /api/meesho/linkage': `{
  account,
  sets: { orders: number, returns: number, payment: number, union: number },
  intersections: { orderAndReturn: number, orderAndPayment: number, returnAndPayment: number, allThree: number, orderOnly: number, returnOnly: number, paymentOnly: number, orderReturnOnly: number, orderPaymentOnly: number, returnPaymentOnly: number },
  pending: { ordersAwaitingPayment: number, paymentsAwaitingOrder: number, returnsAwaitingOrder: number, returnsWithoutPayment: number },
  periods: { <name>: { from, to } },
  rejects: { byDataset: {…}, total: { rejected: number, conflict: number, quarantine: number }, note },
  conflicts: { statusConflicts: number, ambiguousQuantity: number, conflictingSourceRows: number },
  legacy: { unsupersededRows: number },
  paymentFormula: { postings: number, residualPostings: number, residualTotal },
  crossAccountSuborders: number
}`,
  'GET /api/upload/meesho/jobs': `{
  jobs: [{ jobId, marketplace, sellerAccount, dataset, status, jobStatus, stage, sheet, percent: number, sheetDone: number, sheetTotal: number, totalDataRows: number, msg, sheets: {…}, result: {…}, fileName, fileSize: number, attempts: number, uploadLogId, periodStart, periodEnd, createdAt, startedAt, finishedAt }]
}`,
  'GET /api/upload/meesho/jobs/:jobId': `{
  jobId, marketplace, sellerAccount, dataset, status, jobStatus, stage, sheet, percent: number, sheetDone: number, sheetTotal: number, totalDataRows: number, msg,
  sheets: {…},
  result: {…},
  fileName, fileSize: number, attempts: number, uploadLogId, periodStart, periodEnd, createdAt, startedAt, finishedAt
}`,
  'GET /api/mp-settlement/config': `[{ marketplace, display_name, reco_type, is_active: boolean, color, notes }]`,
  'GET /api/mp-settlement/invoices': `{
  data: [{ id: number, marketplace, seller_account, invoice_number, invoice_date, dispatch_date, sku, product_title, quantity: number, mrp, selling_price, invoice_amount, commission_pct, commission_amount, tds_pct, tds_amount, other_deductions, net_payable, amount_received, payment_date, payment_reference, order_release_id, order_line_id, return_id, order_type, tcs_amount, fixed_fee_amount, shipping_fee_amount, pick_pack_fee_amount, gateway_fee_amount, gst_on_mp_fees, source_fingerprint, status, notes, upload_batch, created_at, updated_at, expected_commission_pct: number, expected_commission_amount: number, commission_variance: number, rate_card_status, rate_card_notes }],
  total: number,
  summary: [{ marketplace, invoice_count, total_invoiced, total_deductions, total_net_payable, total_received, total_pending, pending_count, partial_count, paid_count, disputed_count }],
  page: number, pageSize: number
}`,
  'GET /api/mp-settlement/invoices/summary': `[{ marketplace, invoice_count, total_invoiced, commission, tds, other_deductions, total_net_payable, total_received, total_pending, pending_count, partial_count, paid_count, disputed_count }]`,
  'GET /api/mp-settlement/invoices/monthly-summary': `{ data: [{ month, seller_account, seller_account_label, order_count: number, forward_count: number, return_count: number, gross_sales: number, returns_amount: number, net_sales: number, commission: number, fixed_fee: number, reverse_shipping: number, pick_pack_fee: number, gateway_fee: number, tcs: number, tds: number, gst_on_mp_fees: number, total_order_fees: number, order_bank_received: number, marketing_mfb_deductions: number, split_nod_deductions: number, spf_reimbursements: number, credit_notes: number, net_nod: number, total_bank_settled: number, unsettled_count: number, unsettled_amount: number }] }`,
  'GET /api/mp-settlement/monthly-summary': `{ data: [{ month, seller_account, seller_account_label, order_count: number, forward_count: number, return_count: number, gross_sales: number, returns_amount: number, net_sales: number, commission: number, fixed_fee: number, reverse_shipping: number, pick_pack_fee: number, gateway_fee: number, tcs: number, tds: number, gst_on_mp_fees: number, total_order_fees: number, order_bank_received: number, marketing_mfb_deductions: number, split_nod_deductions: number, spf_reimbursements: number, credit_notes: number, net_nod: number, total_bank_settled: number, unsettled_count: number, unsettled_amount: number }] }`,
  'GET /api/mp-settlement/ledger': `{
  data: [{ id: number, marketplace, seller_account, entry_date, reference_number, order_id, description, entry_type, debit, credit, running_balance, is_reconciled: boolean, notes, upload_batch, source_fingerprint, created_at, updated_at }],
  total: number, page: number, pageSize: number
}`,
  'GET /api/mp-settlement/ledger/summary': `[{ marketplace, entry_count, total_credits, total_debits, net_balance, from_date, to_date, sale_credits, return_debits, commission_debits, payment_credits, penalty_debits, reconciled_count, unreconciled_count }]`,
  'GET /api/sor/:portal/outstanding': `{
  rows: [{ invoice_id, portal, portal_account, invoice_no, invoice_date, period_from, period_to, invoice_type, sale_total, payment_total, return_total, deduction_total, outstanding, age_days: number, declared_net_payable, expected_net_payable, variance, ledger_status, last_activity_at }],
  page: number, pageSize: number, total: number,
  kpis: { invoiceCount: number, totalOutstanding, invoicesWithOutstanding: number, overpaidInvoices: number, varianceInvoices: number, totalSale, totalPayment, totalReturn, totalDeduction, aging0to30, aging31to60, aging61to90, aging90plus, lastUploadAt }
}`,
  'GET /api/sor/:portal/invoices': `{
  rows: [{ id, portal, portal_account, invoice_no, invoice_date, period_from, period_to, invoice_type, gross_amount, fee_amount, tds_amount, net_payable, uploaded_by, uploaded_at }],
  page: number, pageSize: number, total: number
}`,
  'GET /api/sor/:portal/invoice/:id': `{
  invoice: { invoice_id, portal, portal_account, invoice_no, invoice_date, period_from, period_to, invoice_type, sale_total, payment_total, return_total, deduction_total, outstanding, age_days: number, declared_net_payable, variance, expected_net_payable, ledger_status, last_activity_at },
  lines: { sale: [{ id, line_type, order_id, sku, vb_export_sku, quantity: number, gross_amount, fee_amount, settlement_id, order_row_id, source, raw_payload: {…} }], payment: […], return: […], deduction: […] }
}`,
  'GET /api/sor/:portal/statement': `{
  rows: [{ seq, entry_date, line_type, invoice_no, portal_account, reference_no, description, debit, credit, balance }],
  page: number, pageSize: number, total: number,
  totals: { opening_balance, debits, credits, payments, returns, deductions, entries: number, closing_balance }
}`,
  'GET /api/exceptions': `{
  summary: { total: number, critical: number, unsettled_orders: number, missing_rate_card: number, warning: number, unmapped_sku: number },
  items: [{ key, type, severity, title, detail, count: number, marketplace, sellerAccount, route, createdAt, since, resolution: { status, note, resolved_at } }],
  hidden: { unmapped_sku: number }
}`,
  'GET /api/disputes': `[{ id: number, order_item_id, fee_type, expected_amount, actual_amount, dispute_status, created_at, updated_at }]`,
  'GET /api/insights/marketplace-summary': `{
  marketplaces: [{ marketplace, orders, revenue, settlement, returns, return_rate, commission, fixed_fee, pick_pack_fee, shipping_fee, total_fees }]
}`,
  'GET /api/insights/return-heatmap': `{
  matrix: [{ category, state, marketplace, orders, returns, return_rate, return_value }],
  byCategory: [{ category, marketplace, orders, returns, return_rate, revenue, return_value }],
  byState: [{ state, marketplace, orders, returns, return_rate }],
  byReason: [{ return_reason, category, marketplace, count }]
}`,
  'GET /api/insights/rto-risk': `{
  bySku: [{ sku, category, marketplace, orders, returns, return_rate, revenue, return_value }],
  byStateCategory: [{ state, category, marketplace, orders, returns, return_rate }]
}`,
  'GET /api/insights/fulfilment-pl': `{
  byFulfilment: [{ ft, marketplace, orders, revenue, commission, fixed_fee, collection_fee, pick_pack_fee, shipping_fee, total_fees, settlement, returns, return_rate }],
  byCategoryFt: [{ category, ft, marketplace, orders, revenue, settlement, returns }]
}`,
  'GET /api/insights/cash-flow': `{
  settlementHistory: [{ date, inflow, outflow, net, neft_count, marketplace }],
  unsettled: [{ marketplace, count, value, oldest, newest }],
  spfTotals: [{ marketplace, total_claims, total_recovered, last_claim_date }],
  spfReasons: [{ protection_reason, marketplace, count, value }],
  recentNefts: [{ neft_id, date, inflow, net, items, marketplace }],
  orderSpfSummary: [{ marketplace, total_orders, total_recovered, last_date }],
  orderSpfDetail: [{ order_item_id, order_id, payment_date, spf_amount, marketplace, sku, category, delivery_state, final_invoice_amount, claim_reason }]
}`,
  'GET /api/export/monthly-detailed': `{
  data: [{ order_item_id, order_date, category, brand_name, final_invoice_amount, fulfilment_type, bank_settlement, commission, fixed_fee, collection_fee, pick_pack_fee, shipping_fee, reverse_shipping, comm_dispute, fixed_dispute }]
}`,
  'GET /api/export/sku-settlement/months': `{
  marketplace,
  months: [text]
}`,
  'GET /api/export/sku-settlement/benchmark': `{
  marketplace, month, previousMonth, sourceReady: boolean, sourceMessage,
  availableMonths: [text],
  rows: [{ seller_account, sku, delivered_orders: number, units: number, representative_settlement: number, exact_median: number, min_settlement: number, max_settlement: number, tolerance_orders: number, tolerance_units: number, previous_representative_settlement: number, previous_exact_median: number, change_from_previous: number, has_change_alert: boolean }],
  summary: { skuCount: number, deliveredOrders: number, units: number, alerts: number }
}`,
  'GET /api/mp-analysis/meta': `{
  reportTypes: [{ key, label }],
  fields: [{ key, label, aliases: [text] }],
  thresholds: { returnRateWarning: number, returnRateCritical: number, skuReturnRate: number, skuReturnMinUnits: number, concentrationTopN: number, concentrationShare: number, trendDecline: number, trendGrowth: number, feeRateWarning: number, feeRateCritical: number, realisationWarning: number, acosWarning: number, acosCritical: number, ctrLow: number, deadStockMinUnits: number, stockCoverDays: number, reasonShare: number },
  limits: { maxRows: number, maxColumns: number, maxFileMb: number }
}`,
  'GET /api/mp-analysis/overview': `{
  marketplaces: [{ marketplace, accounts: [text], reports: number, revenue: number, quantity: number, returnsQty: number, returnBase: number, fees: number, adSpend: number, adSales: number, returnRate: number, feeRate: number, acos: number, adsWithoutSales: boolean, criticalInsights: number, latestUpload, sources: { revenue: […], units: […], returns: […], fees: […], ads: […] } }],
  portfolioReturnRate: number,
  insights: […],
  actionPlan: { now: […], week: […], month: […] },
  reportCount: number,
  availableMarketplaces: [{ marketplace, reports: number }]
}`,
  'GET /api/mp-analysis/reports': `{
  reports: [{ id: number, marketplace, seller_account, report_type, title, source_filename, row_count: number, period_start, period_end, uploaded_by, uploaded_at, notes, totals: {…}, ratios: {…}, critical_count: number, warning_count: number }],
  total: number, rowSearch: boolean, page: number, pageSize: number
}`,
  'GET /api/mp-analysis/reports/:id': `{
  id: number, marketplace, seller_account, report_type, title, source_filename, row_count: number, period_start, period_end, uploaded_by, uploaded_at, notes,
  headers: […],
  mapping: {…},
  summary: {…},
  insights: […],
  action_plan: {…}
}`,
  'GET /api/mp-analysis/reports/:id/rows': `{
  rows: […],
  total: number, page: number, pageSize: number
}`,
};
