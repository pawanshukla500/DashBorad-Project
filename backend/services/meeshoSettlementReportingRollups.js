// Meesho branch of `unified_settlements` (69 canonical columns, same order and types as the Flipkart, Amazon and Myntra branches).
//
// Two sources, never double counted:
//  (a) native postings, `meesho_payment_postings`: ONE view row per posting (a suborder paid in three transactions is three rows, no
//      GROUP BY, nothing is netted away) for the posting's own seller account;
//  (b) legacy `meesho_settlement_items` rows, hidden once a native posting exists for the same (settlement_id = transaction id,
//      order_item_id) on the default account (the legacy table has no account), otherwise kept with their old mapping (known
//      incomplete fee detail, never read as zero fees).
//
// Native sign convention: `bank_settlement` = N (final settlement, signed as exported), `sale_amount` = P, `refund` = Q (signed,
// negative = refund). Every fee column is a SIGNED NET CHARGE: positive = money Meesho charged, negative = a credit, i.e. minus the
// signed export value. Each non-zero export field lands in exactly one column:
//   commission     = -(W commission_fee + X gold_platform_fee + Y mall_platform_fee)
//   fixed_fee      = -(R revenue_fixed_fee + Z deduction_fixed_fee)
//   pick_pack_fee  = -(S revenue_warehousing_fee + AA deduction_warehousing_fee)          (warehousing)
//   shipping_fee   = -AD shipping_charge            reverse_shipping = -AB return_shipping_charge
//   tcs = -AI tcs      tds = -AK tds                gst_on_mp_fees   = -AH gst_on_net_support_service_charge
//   mp_other_fee   = -(T return_premium + U return_premium_reversal + AC gst_compensation_prp_shipping
//                      + AG net_other_support_service_charge + AE other_support_service_charge + AF waiver)
// Claims (AM) go to spf_received_amount; compensation (AL) and recovery (AN) are inside N and have no column here (the rollup and
// /api/meesho keep them). So N = sale_amount + refund - SUM(fee columns) + claims + compensation + recovery, up to the residual
// that the printed formula leaves (Z, AA, AH, AE, AF are not in it) which meesho_payment_postings.settlement_residual records.
//
// Rows are signed exactly as exported, so ORDER_SETTLEMENT_TOTALS_SELECT sums them without any paid-row filter or ABS.

const fee = (...columns) => `-(${columns.map(column => `COALESCE(p.${column}, 0)`).join(' + ')})`;

export function meeshoSettlementUnifiedSelect() {
  return `
SELECT
    p.transaction_id AS neft_id,
    NULL AS neft_type,
    p.payment_date,
    p.final_settlement_amount::numeric AS bank_settlement,
    0::numeric AS input_gst_tcs,
    0::numeric AS income_tax_credits,
    split_part(p.suborder_no, '_', 1) AS order_id,
    p.suborder_no AS order_item_id,
    COALESCE(p.sale_amount, 0) AS sale_amount,
    0::numeric AS total_offer_amount,
    0::numeric AS my_share,
    0::numeric AS customer_addons,
    0::numeric AS marketplace_fee,
    0::numeric AS taxes,
    0::numeric AS offer_adjustments,
    0::numeric AS protection_fund,
    COALESCE(p.sale_return_amount, 0) AS refund,
    NULL AS tier,
    0::numeric AS commission_rate,
    ${fee('commission_fee', 'gold_platform_fee', 'mall_platform_fee')} AS commission,
    ${fee('revenue_fixed_fee', 'deduction_fixed_fee')} AS fixed_fee,
    0::numeric AS collection_fee,
    ${fee('revenue_warehousing_fee', 'deduction_warehousing_fee')} AS pick_pack_fee,
    ${fee('shipping_charge')} AS shipping_fee,
    ${fee('return_shipping_charge')} AS reverse_shipping,
    0::numeric AS no_cost_emi_fee,
    NULL::numeric AS installation_fee,
    NULL::numeric AS tech_visit_fee,
    NULL::numeric AS uninstallation_fee,
    0::numeric AS customer_addon_recovery,
    0::numeric AS franchise_fee,
    0::numeric AS shopsy_marketing_fee,
    0::numeric AS cancellation_fee,
    ${fee('tcs')} AS tcs,
    ${fee('tds')} AS tds,
    ${fee('gst_on_net_support_service_charge')} AS gst_on_mp_fees,
    ${fee('return_premium', 'return_premium_reversal', 'gst_compensation_prp_shipping', 'net_other_support_service_charge', 'other_support_service_charge', 'waiver')} AS mp_other_fee,
    NULL AS offer_amount_discount_mp,
    0::numeric AS item_gst_rate,
    NULL::numeric AS discount_mp_fees,
    0::numeric AS gst_on_discount,
    NULL::numeric AS total_discount_mp_fee,
    NULL AS offer_adjustment_detail,
    NULL::numeric AS dead_weight,
    NULL AS dimensions,
    NULL::numeric AS volumetric_weight,
    NULL AS chargeable_weight_source,
    NULL AS chargeable_weight_type,
    NULL AS chargeable_weight_slab,
    NULL AS shipping_zone,
    COALESCE(r.first_order_date, p.order_datetime::date) AS order_date,
    p.dispatch_date AS dispatch_date,
    NULL::text AS fulfilment_type,
    p.supplier_sku AS seller_sku,
    p.quantity::bigint AS quantity,
    NULL::text AS product_sub_category,
    NULL AS additional_info,
    CASE
      WHEN p.live_order_status ILIKE '%rto%' THEN 'RTO'
      WHEN p.live_order_status ILIKE '%return%' THEN 'Customer Return'
      ELSE NULL
    END AS return_type,
    NULL AS shopsy_order,
    p.live_order_status AS item_return_status,
    NULL AS invoice_id,
    NULL::date AS invoice_date,
    'meesho'::text AS marketplace,
    p.updated_at AS uploaded_at,
    COALESCE(p.claims, 0) > 0 AS spf_received,
    CASE WHEN COALESCE(p.claims, 0) > 0 THEN p.payment_date ELSE NULL END AS spf_received_date,
    COALESCE(p.claims, 0) AS spf_received_amount,
    CASE WHEN COALESCE(p.claims, 0) > 0 THEN p.transaction_id ELSE NULL END AS spf_received_neft_id,
    p.seller_account AS seller_account
FROM meesho_payment_postings p
LEFT JOIN meesho_suborder_rollup r
  ON r.seller_account = p.seller_account
 AND r.suborder_no = p.suborder_no
UNION ALL
SELECT
    COALESCE(m.settlement_id, '') AS neft_id,
    NULL AS neft_type,
    m.payment_date,
    COALESCE(m.bank_settlement, 0) AS bank_settlement,
    0::numeric AS input_gst_tcs,
    0::numeric AS income_tax_credits,
    COALESCE(MAX(o.order_id), m.order_item_id) AS order_id,
    m.order_item_id,
    COALESCE(m.sale_amount, 0) AS sale_amount,
    0::numeric AS total_offer_amount,
    0::numeric AS my_share,
    0::numeric AS customer_addons,
    0::numeric AS marketplace_fee,
    0::numeric AS taxes,
    0::numeric AS offer_adjustments,
    0::numeric AS protection_fund,
    CASE
      WHEN m.transaction_type ILIKE '%return%' OR m.bank_settlement < 0 THEN -ABS(COALESCE(m.sale_amount, 0))
      ELSE 0::numeric
    END AS refund,
    NULL AS tier,
    0::numeric AS commission_rate,
    ABS(COALESCE(m.commission_fee, 0)) AS commission,
    ABS(COALESCE(m.fixed_fee, 0)) AS fixed_fee,
    0::numeric AS collection_fee,
    0::numeric AS pick_pack_fee,
    ABS(COALESCE(m.shipping_fee, 0)) AS shipping_fee,
    ABS(COALESCE(m.reverse_shipping, 0)) AS reverse_shipping,
    0::numeric AS no_cost_emi_fee,
    NULL::numeric AS installation_fee,
    NULL::numeric AS tech_visit_fee,
    NULL::numeric AS uninstallation_fee,
    0::numeric AS customer_addon_recovery,
    0::numeric AS franchise_fee,
    0::numeric AS shopsy_marketing_fee,
    0::numeric AS cancellation_fee,
    ABS(COALESCE(m.tcs, 0)) AS tcs,
    ABS(COALESCE(m.tds, 0)) AS tds,
    0::numeric AS gst_on_mp_fees,
    COALESCE(m.other_fee, 0) AS mp_other_fee,
    NULL AS offer_amount_discount_mp,
    0::numeric AS item_gst_rate,
    NULL::numeric AS discount_mp_fees,
    0::numeric AS gst_on_discount,
    NULL::numeric AS total_discount_mp_fee,
    NULL AS offer_adjustment_detail,
    NULL::numeric AS dead_weight,
    NULL AS dimensions,
    NULL::numeric AS volumetric_weight,
    NULL AS chargeable_weight_source,
    NULL AS chargeable_weight_type,
    NULL AS chargeable_weight_slab,
    NULL AS shipping_zone,
    MAX(o.order_date) AS order_date,
    NULL::date AS dispatch_date,
    MAX(o.fulfilment_type) AS fulfilment_type,
    COALESCE(MAX(m.sku), MAX(o.sku)) AS seller_sku,
    COALESCE(MAX(o.qty), 1)::bigint AS quantity,
    MAX(o.category) AS product_sub_category,
    NULL AS additional_info,
    CASE
      WHEN m.transaction_type ILIKE '%rto%' THEN 'RTO'
      WHEN m.transaction_type ILIKE '%return%' THEN 'Customer Return'
      ELSE NULL
    END AS return_type,
    NULL AS shopsy_order,
    MAX(m.transaction_type) AS item_return_status,
    NULL AS invoice_id,
    NULL::date AS invoice_date,
    'meesho'::text AS marketplace,
    MAX(m.uploaded_at) AS uploaded_at,
    BOOL_OR(COALESCE(m.claims, 0) > 0) AS spf_received,
    MAX(CASE WHEN COALESCE(m.claims, 0) > 0 THEN m.payment_date ELSE NULL END) AS spf_received_date,
    COALESCE(SUM(m.claims), 0) AS spf_received_amount,
    MAX(CASE WHEN COALESCE(m.claims, 0) > 0 THEN m.settlement_id ELSE NULL END) AS spf_received_neft_id,
    'default'::text AS seller_account
FROM meesho_settlement_items m
LEFT JOIN orders o
  ON o.marketplace = 'meesho'
 AND o.seller_account = 'default'
 AND o.order_item_id = m.order_item_id
WHERE m.order_item_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM meesho_payment_postings np
    WHERE np.seller_account = 'default'
      AND np.transaction_id = m.settlement_id
      AND np.suborder_no = m.order_item_id
  )
GROUP BY
    m.settlement_id,
    m.payment_date,
    m.order_item_id,
    m.bank_settlement,
    m.sale_amount,
    m.transaction_type,
    m.commission_fee,
    m.fixed_fee,
    m.shipping_fee,
    m.reverse_shipping,
    m.tcs,
    m.tds,
    m.other_fee
`;
}
