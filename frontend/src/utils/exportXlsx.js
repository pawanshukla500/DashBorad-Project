import { waiverPays } from './format';
function sanitizeCell(val) {
  if (typeof val === 'string' && /^[=+\-@\t\r]/.test(val)) {
    return `'${val}`;
  }
  return val;
}

// Build a sheet from header + data rows, set column widths, freeze header row
function makeSheet(XLSX, headers, rows, colWidths) {
  const aoa = [headers.map(sanitizeCell), ...rows.map(row => row.map(sanitizeCell))];
  const ws  = XLSX.utils.aoa_to_sheet(aoa);

  // Freeze top row
  ws['!freeze'] = { xSplit: 0, ySplit: 1 };

  // Column widths
  if (colWidths) {
    ws['!cols'] = colWidths.map(w => ({ wch: w }));
  }

  return ws;
}

// Main export function — receives array of { sheetName, headers, rows, colWidths }
export async function exportXlsx(sheets, filename) {
  const XLSX = await import('xlsx');
  const wb = XLSX.utils.book_new();
  sheets.forEach(({ sheetName, headers, rows, colWidths }) => {
    const ws = makeSheet(XLSX, headers, rows, colWidths);
    XLSX.utils.book_append_sheet(wb, ws, sheetName.slice(0, 31)); // Excel max 31 chars
  });
  XLSX.writeFile(wb, filename.endsWith('.xlsx') ? filename : filename + '.xlsx');
}

// ─── Page-specific builders ───────────────────────────────────────────────────

export function buildSalesExport(orders, filters) {
  const label = filters?.month ? `_${filters.month}` : '';
  const filename = `Sales${label}_${today()}`;

  const headers = ['Date', 'Order Item ID', 'Category', 'Fulfilment', 'State', 'Qty',
                   'Invoice Amt (₹)', 'My Share (₹)', 'Commission (₹)', 'Settlement (₹)',
                   'Status', 'Return Type'];
  const rows = orders.map(o => [
    o.orderDate, o.orderItemId, o.category, o.fulfilmentType, o.deliveryState,
    o.qty, num(o.finalInvoiceAmount), num(o.myShare), num(o.commission),
    num(o.settlementAmount), o.ordersStatus, o.returnType || '—',
  ]);
  const colWidths = [14, 22, 20, 14, 16, 6, 16, 16, 16, 16, 14, 14];

  return { filename, sheets: [{ sheetName: 'Orders', headers, rows, colWidths }] };
}

export function buildReturnsExport(returns, filters) {
  const label = filters?.month ? `_${filters.month}` : '';
  const filename = `Returns${label}_${today()}`;

  const headers = ['Date', 'Order Item ID', 'Category', 'State', 'Return ID',
                   'Return Status', 'Return Type', 'Return Reason', 'Sub Reason',
                   'Result', 'My Share (₹)'];
  const rows = returns.map(r => {
    // /api/returns returns flattened return fields; retain the nested fallback
    // for callers that provide a richer order-detail object.
    const returnInfo = r.returnInfo || r;
    return [
      r.orderDate, r.orderItemId, r.category, r.deliveryState,
      returnInfo.returnId || '—', returnInfo.returnStatus || '—',
      returnInfo.returnType || '—', returnInfo.returnReason || '—',
      returnInfo.returnSubReason || '—', returnInfo.returnResult || '—',
      num(r.myShare),
    ];
  });
  const colWidths = [14, 22, 20, 16, 20, 16, 16, 24, 24, 16, 16];

  return { filename, sheets: [{ sheetName: 'Returns', headers, rows, colWidths }] };
}

export function buildSettlementExport(orders, filters) {
  const label = filters?.month ? `_${filters.month}` : '';
  const filename = `Flipkart_Settlement${label}_${today()}`;

  const headers = ['Date', 'Order Item ID', 'Category', 'Fulfilment', 'State',
                   'Order Amt (₹)', 'Bank Received (₹)', 'Refund (₹)',
                   'Payment Date', 'Status', 'Return Reason'];
  const rows = orders.map(o => [
    o.orderDate, o.orderItemId, o.category, o.fulfilmentType, o.deliveryState,
    num(o.finalInvoiceAmount), num(o.bankReceived), num(o.refundAmount),
    o.paymentDate || '—', o.settlementStatus, o.returnReason || '—',
  ]);
  const colWidths = [14, 22, 20, 14, 16, 16, 18, 14, 16, 18, 24];

  return { filename, sheets: [{ sheetName: 'Reconciliation', headers, rows, colWidths }] };
}

// The 10 settlement fee components of GET /profit-analysis summary.fees,
// keyed by their charges_config key (Admin › Charges can hide each one).
export const PROFIT_FEE_COMPONENTS = [
  { chargeKey: 'commission',       feeKey: 'commission',      label: 'Commission' },
  { chargeKey: 'fixed_fee',        feeKey: 'fixedFee',        label: 'Fixed Fee' },
  { chargeKey: 'collection_fee',   feeKey: 'collectionFee',   label: 'Collection Fee' },
  { chargeKey: 'pick_pack_fee',    feeKey: 'pickPack',        label: 'Pick & Pack' },
  { chargeKey: 'shipping_fee',     feeKey: 'shipping',        label: 'Shipping' },
  { chargeKey: 'reverse_shipping', feeKey: 'reverseShipping', label: 'Reverse Shipping' },
  { chargeKey: 'franchise_fee',    feeKey: 'franchiseFee',    label: 'Franchise Fee' },
  { chargeKey: 'tcs',              feeKey: 'tcs',             label: 'TCS' },
  { chargeKey: 'tds',              feeKey: 'tds',             label: 'TDS' },
  { chargeKey: 'gst_on_mp_fees',   feeKey: 'gstOnFees',       label: 'GST on Fees' },
];

// The breakdown also shows what no stored fee column holds; it has no Admin › Charges setting.
export const FEE_BREAKDOWN_ROWS = [...PROFIT_FEE_COMPONENTS, { feeKey: 'otherFee', label: 'Other Marketplace Fees' }];

export const CUSTOM_CHARGE_TYPE_LABELS = {
  per_order: 'Custom charges (per order)',
  pct_revenue: 'Custom charges (% of revenue)',
  fixed_monthly: 'Custom charges (fixed monthly)',
  flat: 'Custom charges (flat)',
};

export function buildProfitAnalysisExport(data) {
  const filename = `Profit_Analysis_${today()}`;
  const { summary = {}, trend = [], byCategory = [] } = data || {};
  const fees = summary.fees || {};
  const adjustment = summary.chargesAdjustment || {};
  const hiddenKeys = new Set((adjustment.hiddenFees || []).map(fee => fee.key));

  // Sheet 1 – Summary KPIs (settlement figures, then the charges adjustment)
  const summaryRows = [
    ['Total Orders',                 summary.totalOrders || 0],
    ['Gross Revenue (₹)',            num(summary.grossRevenue)],
    ['Bank Received (₹)',            num(summary.bankReceived)],
    ['Refund Debited (₹)',           num(summary.totalRefunds)],
    ['Net Bank Receipt (₹)',         num(summary.netBank)],
    ['Net Bank basis',               'Bank received less Myntra refunds; Flipkart and Amazon refunds are already netted in bank received'],
    ['Net Margin (%)',               num(summary.netMarginPct)],
    ['Marketplace Fees (₹)',         num(summary.fkTotalFees)],
    ['Total COGS (₹)',               num(summary.totalCogs)],
    ['Gross Profit (₹)',             num(summary.grossProfit)],
    ['Profit Margin (%)',            num(summary.profitMarginPct)],
    ['Returns',                      summary.returnCount || 0],
    ['Return Rate (%)',              num(summary.returnRate)],
  ];
  if (adjustment.available === false) {
    summaryRows.push(['Charges settings', 'Unavailable: figures are not charges-adjusted']);
  } else if (adjustment.applied) {
    summaryRows.push(
      ['Hidden fee types',             (adjustment.hiddenFees || []).length],
      ['Hidden fees added back (₹)',   num(adjustment.hiddenAmount)],
      ['Custom charges deducted (₹)',  num(adjustment.customAmount)],
      ['Adjusted Marketplace Fees (₹)', num(adjustment.feeTotal)],
      ['Adjusted Net Bank Receipt (₹)', num(adjustment.netBank)],
      ['Adjusted Net Margin (%)',      num(adjustment.netMarginPct)],
      ['Adjusted Gross Profit (₹)',    num(adjustment.grossProfit)],
      ['Adjusted Profit Margin (%)',   num(adjustment.profitMarginPct)],
    );
  }

  // Sheet 2 – Fee Breakdown (settlement components, then custom charges)
  const feeRows = [
    ...FEE_BREAKDOWN_ROWS.map(({ chargeKey, feeKey, label }) => [
      label, num(fees[feeKey] || 0), hiddenKeys.has(chargeKey) ? 'Hidden in Charges settings' : 'Included',
    ]),
    ...(adjustment.customByType || []).map(entry => [
      CUSTOM_CHARGE_TYPE_LABELS[entry.customType] || CUSTOM_CHARGE_TYPE_LABELS.flat, num(entry.amount), 'Custom charge',
    ]),
  ];

  // Sheet 3 – Category P&L
  const catHeaders = ['Category', 'Orders', 'Returns', 'Return Rate (%)', 'Revenue (₹)',
                      'Bank Received (₹)', 'Fees (₹)', 'Refunds (₹)', 'Net Bank (₹)',
                      'COGS (₹)', 'Gross Profit (₹)'];
  const catRows = byCategory.map(c => [
    c.category, num(c.orders), num(c.returns), num(c.returnRate), num(c.revenue),
    num(c.bankReceived), num(c.fkTotalFees), num(c.refunds), num(c.netBank),
    num(c.cogs), num(c.grossProfit),
  ]);

  // Sheet 4 – Trend by period
  const trendHeaders = ['Period', 'Revenue (₹)', 'Bank Received (₹)', 'Fees (₹)',
                        'Refunds (₹)', 'Net Bank (₹)', 'COGS (₹)', 'Gross Profit (₹)'];
  const trendRows = trend.map(t => [
    t.period, num(t.revenue), num(t.bankReceived), num(t.fkTotalFees),
    num(t.refunds), num(t.netBank), num(t.cogs), num(t.grossProfit),
  ]);

  return {
    filename,
    sheets: [
      { sheetName: 'Summary',       headers: ['Metric', 'Value'],                  rows: summaryRows, colWidths: [30, 24] },
      { sheetName: 'Fee Breakdown', headers: ['Fee Type', 'Amount (₹)', 'Status'], rows: feeRows,     colWidths: [30, 18, 26] },
      { sheetName: 'Category P&L',  headers: catHeaders,                           rows: catRows,     colWidths: [22,8,8,14,16,18,14,14,16,14,16] },
      { sheetName: 'Monthly Trend', headers: trendHeaders,                         rows: trendRows,   colWidths: [12,16,18,14,14,16,14,16] },
    ],
  };
}

export function buildStatementExport(allData, months, activeMonth) {
  const filename = `Flipkart_Statement_${activeMonth || today()}`;
  const sheets   = [];

  // Sheet per uploaded month
  months.forEach(m => {
    const items = allData.filter(d => d.month === m);
    const headers = ['Description', 'Category', 'Credits (₹)', 'Debits (₹)',
                     'Net Settled Amount (₹)', '% of Sale Amount'];
    const rows = items.map(d => [
      d.description, d.category, num(d.credits), num(d.debits), num(d.net),
      parseFloat(d.pct || 0).toFixed(2) + '%',
    ]);
    sheets.push({ sheetName: m, headers, rows, colWidths: [30, 16, 16, 16, 22, 16] });
  });

  // Comparison sheet (all months side by side)
  if (months.length > 1) {
    const descs = [...new Set(allData.map(d => d.description))];
    const pivot  = {};
    allData.forEach(d => {
      if (!pivot[d.description]) pivot[d.description] = { description: d.description, category: d.category };
      pivot[d.description][d.month] = d.net;
      pivot[d.description][d.month + '_pct'] = d.pct;
    });
    const cmpHeaders = ['Description', 'Category',
      ...months.flatMap(m => [`${m} Net (₹)`, `${m} % of Sale`])];
    const cmpRows = descs.map(desc => {
      const row = pivot[desc] || {};
      return [desc, row.category || '',
        ...months.flatMap(m => [num(row[m] ?? ''), row[m + '_pct'] !== undefined ? parseFloat(row[m + '_pct']).toFixed(2) + '%' : ''])];
    });
    const cmpWidths = [30, 16, ...months.flatMap(() => [18, 14])];
    sheets.push({ sheetName: 'Comparison', headers: cmpHeaders, rows: cmpRows, colWidths: cmpWidths });
  }

  return { filename, sheets };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function today() {
  return new Date().toISOString().slice(0, 10);
}
function num(v) {
  const n = parseFloat(v);
  return isNaN(n) ? (v ?? '') : n;
}

// Fee and bank columns are the raw settlement ledger: signed sums over every
// settlement row of the order (sale, return, re-settlement), not the paid-row
// actuals the fee audit compares.
export function buildDetailedReportExport(data, month, marketplace) {
  const filename = `Detailed_Report_${marketplace || 'all'}_${month || today()}`;
  const ledger = label => `${label} (Rs, raw settlement ledger: signed, all rows)`;
  const headers = ['Date', 'Order Item ID', 'Category', 'Brand', 'Fulfilment', 'Invoice Amt (Rs)', ledger('Bank Settlement'), ledger('Commission'), 'Comm Dispute', ledger('Fixed Fee'), 'Fixed Dispute', ledger('Collection Fee'), ledger('Pick/Pack'), ledger('Shipping'), ledger('Rev Shipping')];
  const rows = data.map(o => [
    o.order_date, o.order_item_id, o.category, o.brand_name, o.fulfilment_type,
    num(o.final_invoice_amount), num(o.bank_settlement), num(o.commission),
    o.comm_dispute || 'open', num(o.fixed_fee), o.fixed_dispute || 'open',
    num(o.collection_fee), num(o.pick_pack_fee), num(o.shipping_fee), num(o.reverse_shipping)
  ]);
  const colWidths = [14, 22, 20, 20, 14, 16, 20, 16, 14, 16, 14, 16, 16, 16, 16];
  return { filename, sheets: [{ sheetName: 'Details', headers, rows, colWidths }] };
}

// Weight handling lines to raise with Amazon: per SKU for the re-measure request, per order as evidence.
export function buildAmazonWeightDisputeExport(disputes, scope = 'all-data') {
  if (!disputes.length) throw new Error('No weight handling disputes in this selection.');
  const bySku = new Map();
  for (const line of disputes) {
    const key = `${line.sku || ''}|${line.reason}|${line.weight_kg}`;
    const sku = bySku.get(key) || { ...line, orders: 0, claim: 0 };
    sku.orders += 1;
    sku.claim += line.claim;
    bySku.set(key, sku);
  }
  return {
    filename: `Amazon_Weight_Disputes_${scope}_${today()}`,
    sheets: [
      {
        sheetName: 'By SKU',
        headers: ['SKU', 'Category', 'Reason', 'Orders', 'Packed weight up to (kg)', 'Claim incl. GST (Rs)', 'Sample order ID'],
        rows: [...bySku.values()].sort((a, b) => b.claim - a.claim)
          .map(sku => [sku.sku || '', sku.category || '', sku.reason, sku.orders, num(sku.weight_kg), num(sku.claim), sku.order_id]),
        colWidths: [28, 22, 32, 10, 24, 20, 23],
      },
      {
        sheetName: 'Orders',
        headers: ['Order ID', 'Order date', 'SKU', 'Program', 'Qty', 'Weight per piece (kg)', 'Charged incl. GST (Rs)', 'Card rate incl. GST (Rs)', 'Claim incl. GST (Rs)', 'Reason'],
        rows: disputes.map(line => [line.order_id, String(line.order_date || '').slice(0, 10), line.sku || '', line.program, line.quantity,
          num(line.weight_kg), num(line.billed), num(line.expected), num(line.claim), line.reason]),
        colWidths: [23, 13, 28, 10, 7, 20, 22, 23, 20, 32],
      },
    ],
  };
}

// Amazon sends a payment ledger rather than one flat fee row per order. Keeping
// each fee line in the export gives the finance team evidence for a case.
export function buildAmazonPaymentExport(data, month = '') {
  const scope = month || 'all-data';
  const summary = data?.summary || {};
  const feeBreakdown = data?.feeBreakdown || [];
  const caseRows = [];
  const paymentRows = [];

  (data?.rows || []).forEach(order => {
    Object.values(order.fees || {}).forEach(fee => {
      if (!(fee.actualTotal > 0 || fee.credits > 0)) return;
      const row = [
        order.order_id, order.sku || '', order.program || '', order.quantity || 1,
        num(order.sale_amount), num(order.net_settlement), fee.label,
        num(fee.actualBase), num(fee.actualTax), num(fee.credits), num(fee.actualTotal),
        fee.expectedTotal == null ? '' : num(fee.expectedTotal),
        fee.variance == null ? '' : num(fee.variance), fee.status || '',
        fee.waiver ? `${waiverPays(fee.code, fee.waiver.rate)} till ${String(fee.waiver.end_date).slice(0, 10)}` : '',
      ];
      paymentRows.push(row);
      if (fee.status === 'overcharged') caseRows.push(row);
    });
  });

  const paymentHeaders = ['Order ID', 'SKU', 'Program', 'Qty', 'Sale value (Rs)', 'Net settled (Rs)', 'Fee parameter', 'Actual base (Rs)', 'GST (Rs)', 'Credits (Rs)', 'Actual fee (Rs)', 'Expected fee (Rs)', 'Variance (Rs)', 'Status', 'Waiver applied'];
  const paymentWidths = [23, 22, 12, 8, 16, 16, 31, 16, 12, 13, 16, 16, 16, 20, 22];
  return {
    filename: `Amazon_Payment_Check_${scope}_${today()}`,
    sheets: [
      {
        sheetName: 'Summary',
        headers: ['Metric', 'Value'],
        rows: [
          ['Settlement scope', scope], ['Sale value (Rs)', num(summary.grossSales)],
          ['Actual fee charges (Rs)', num(summary.actualFees)], ['Expected charges on checked lines (Rs)', num(summary.expectedFees)],
          ['Charged on the same lines (Rs)', num(summary.comparedFees)],
          ['Potential overcharge (Rs)', num(summary.potentialOvercharge)], ['Charges checked against a rate', summary.configuredComparisons || 0],
          ['Charges needing a verified rate', summary.unconfiguredCharges || 0], ['Charges on returns, not checked', summary.returnReviewCharges || 0],
          ['Weight charges of shared shipments, not checked', summary.sharedShipmentCharges || 0],
          ['Export note', 'Return credits are separate from sale-fee comparisons. This export contains the payment lines currently shown in the payment check.'],
        ],
        colWidths: [36, 98],
      },
      {
        sheetName: 'Fee Parameters',
        headers: ['Fee parameter', 'Actual base (Rs)', 'GST (Rs)', 'Credits (Rs)', 'Net charged (Rs)', 'Charged on checked lines (Rs)', 'Expected (Rs)', 'Variance (Rs)', 'Lines checked', 'Lines with this fee', 'On returns', 'Shared shipment', 'Needs a rate'],
        rows: feeBreakdown.map(fee => [fee.label, num(fee.actualBase), num(fee.actualTax), num(fee.credits), num(fee.actualTotal), ...(fee.configuredLines ? [num(fee.comparedTotal), num(fee.expectedTotal), num(fee.variance)] : ['', '', '']), fee.configuredLines || 0, fee.eligibleLines || 0, fee.returnReviewLines || 0, fee.sharedShipmentLines || 0, fee.unconfiguredLines || 0]),
        colWidths: [32, 18, 14, 14, 18, 24, 16, 16, 14, 18, 12, 16, 14],
      },
      { sheetName: 'Potential Fee Leaks', headers: paymentHeaders, rows: caseRows, colWidths: paymentWidths },
      { sheetName: 'Payment Evidence', headers: paymentHeaders, rows: paymentRows, colWidths: paymentWidths },
    ],
  };
}
