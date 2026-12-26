import { useEffect } from 'react';
import { CircleCheck, Info, TriangleAlert } from 'lucide-react';
import { fetchOrderDetail } from '../api/client';
import useFetch from '../hooks/useFetch';
import OrderStatement, { moneyTone, signedMoney } from './OrderStatement';
import AmazonOrderTrail from './AmazonOrderTrail';
import { currencyFull } from '../utils/format';
import { marketplaceName } from '../utils/marketplaceLabels';

export default function OrderDetailDrawer({ orderItemId, onClose }) {
  // useFetch drops the answer to a superseded order and marks the previous one stale.
  const { data, stale, loading, refreshing, error } = useFetch(
    () => fetchOrderDetail(orderItemId), [orderItemId], { enabled: Boolean(orderItemId) },
  );
  const current = stale ? null : data;

  useEffect(() => {
    const h = e => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [onClose]);

  if (!orderItemId) return null;

  return (
    <>
      <button type="button" aria-label="Close order detail drawer" className="fixed inset-0 z-40 modal-backdrop" onClick={onClose} />
      <div className="fixed right-0 top-0 z-50 flex h-full w-full max-w-3xl flex-col overflow-hidden bg-surface shadow-2xl" role="dialog" aria-modal="true" aria-labelledby="order-detail-title">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-border bg-surface-container-low shrink-0">
          <div>
            <p id="order-detail-title" className="text-xs text-secondary font-medium">Order detail</p>
            <p className="text-sm font-mono text-ink mt-0.5 select-all">{orderItemId}</p>
          </div>
          <button type="button" aria-label="Close order detail drawer" onClick={onClose} className="flex h-8 w-8 items-center justify-center rounded-lg text-outline transition-colors hover:bg-surface-container-high hover:text-ink focus-visible:ring-2 focus-visible:ring-primary/40">
            <span className="material-symbols-outlined text-[20px]" aria-hidden="true">close</span>
          </button>
        </div>

        <div className="flex-1 overflow-y-auto">
          {!current && !error && (loading || refreshing || stale) && <LoadingState />}
          {error   && <ErrorState msg={error} />}
          {current && <DetailContent data={current} />}
        </div>
      </div>
    </>
  );
}

// ─── Clickable order item ID cell ────────────────────────────────────────────
export function OrderIdCell({ id, onOpen }) {
  if (!id) return <span className="text-secondary">—</span>;
  return (
    <button
      type="button"
      onClick={() => onOpen(id)}
      className="group inline-flex items-center gap-1 rounded text-left font-mono text-xs font-medium text-primary hover:text-indigo-dark hover:underline focus-visible:ring-2 focus-visible:ring-primary/40"
      title="Click to view full detail"
    >
      <span>{id}</span>
      <span className="material-symbols-outlined text-[13px] opacity-0 transition-opacity group-hover:opacity-100" aria-hidden="true">open_in_new</span>
    </button>
  );
}

// ─── Main content ─────────────────────────────────────────────────────────────
function DetailContent({ data }) {
  const { order, returnInfo, settlementRows, bankReceived, refundAmount, settlementStatus, rcAudit, statement } = data;
  const marketplace = order?.marketplace || settlementRows[0]?.marketplace || 'flipkart';

  return (
    <div className="divide-y divide-border">
      {/* Status Banner */}
      <div className={`px-6 py-3 flex items-center gap-2 ${STATUS_BG[settlementStatus] || 'bg-surface-container-low'}`}>
        <div className={`w-2 h-2 rounded-full ${STATUS_DOT[settlementStatus] || 'bg-surface-container-highest'}`} />
        <span className={`text-sm font-medium ${STATUS_TEXT[settlementStatus] || 'text-secondary'}`}>
          {settlementStatus}
        </span>
        {bankReceived !== 0 && (
          <span className={`ml-auto text-sm font-semibold tabular-nums ${moneyTone(bankReceived)}`}>
            Net: {signedMoney(bankReceived)}
          </span>
        )}
      </div>

      {/* Order Information */}
      <Section icon="inventory_2" title="Order information">
        {order ? (
          <>
            <Grid2>
              <Field label="Order date"    value={order.orderDate} />
              <Field label="Order ID"      value={order.orderId} mono />
              <Field label="Order item ID" value={order.orderItemId} mono />
              <Field label="Seller account" value={order.sellerAccount} />
              <Field label="Product"       value={order.productName} />
              <Field label="Brand"         value={order.brandName} />
              <Field label="Master SKU"    value={order.masterSku} mono />
              <Field label="Order type"    value={order.orderType} />
              <Field label="Return status" value={returnInfo?.returnStatus} />
              <Field label="Rate card from" value={rcAudit?.effectiveFrom} />
              <Field label="Category"      value={<Tag color="indigo">{order.masterCategory || order.category}</Tag>} />
              <Field label="Fulfilment"    value={<Tag color="sky">{order.fulfilmentType}</Tag>} />
              <Field label="Channel"       value={order.sellingChannel} />
              <Field label="Status"        value={order.ordersStatus} />
              <Field label="State"         value={order.deliveryState} />
              <Field label="City"          value={order.deliveryCity} />
              <Field label="Pincode"       value={order.deliveryPincode} />
              <Field label="Quantity"      value={order.qty} />
              <Field label="Weight slab"   value={order.weightSlab} />
              <Field label="Shipping zone" value={order.shippingZone} />
              <Field label="SKU"           value={order.sku} mono />
              <Field label="Marketplace"   value={order.marketplace} />
            </Grid2>
            <div className="mt-4 grid grid-cols-3 gap-3">
              <AmountBox label="Sale amount"     amount={+(order.finalInvoiceAmount || 0)} color="indigo" />
              <AmountBox label="My share"        amount={+(order.myShare || 0)}            color="sky" />
              <AmountBox label="Settlement recv" amount={bankReceived}                     color={bankReceived >= 0 ? 'emerald' : 'rose'} />
            </div>
          </>
        ) : (
          <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 text-sm text-amber-700">
            Order not found in orders table — this order may have been settled directly via FK settlement sheet.
            <div className="mt-2">
              <AmountBox label="Settlement recv" amount={bankReceived} color={bankReceived >= 0 ? 'emerald' : 'rose'} />
            </div>
          </div>
        )}
      </Section>

      {statement && (
        <Section icon="balance" title="Expected vs actual">
          <OrderStatement statement={statement} />
        </Section>
      )}

      {/* NEFT Cycle Breakdown — FK-portal style */}
      {settlementRows.length > 0 && (
        <Section icon="account_balance" title="Settlement by NEFT cycle">
          <NeftCycleTable rows={settlementRows} marketplace={marketplace} />
        </Section>
      )}

      {/* Return Details */}
      {returnInfo && (
        <Section icon="assignment_return" title="Return details">
          <Grid2>
            <Field label="Return ID"      value={returnInfo.returnId} mono />
            <Field label="Return type"    value={<Tag color={returnInfo.returnType?.includes('customer') ? 'orange' : 'purple'}>{(returnInfo.returnType || '').replace(/_/g, ' ')}</Tag>} />
            <Field label="Return status"  value={<Tag color={returnInfo.returnStatus === 'completed' ? 'emerald' : returnInfo.returnStatus === 'cancelled' ? 'rose' : 'amber'}>{returnInfo.returnStatus}</Tag>} />
            <Field label="Result"         value={<Tag color={resultColor(returnInfo.returnResult)}>{returnInfo.returnResult}</Tag>} />
            <Field label="Return reason"  value={(returnInfo.returnReason || '').replace(/_/g, ' ')} />
            <Field label="Sub-reason"     value={(returnInfo.returnSubReason || '').replace(/_/g, ' ')} />
            <Field label="Requested"      value={returnInfo.returnRequestedDate} />
            <Field label="Approved"       value={returnInfo.returnApprovalDate} />
            <Field label="Completion"     value={(returnInfo.returnCompletionType || '').replace(/_/g, ' ')} />
            <Field label="Expectation"    value={(returnInfo.returnExpectation || '').replace(/_/g, ' ')} />
            <Field label="Qty returned"   value={returnInfo.quantity} />
            {returnInfo.finalCondition && <Field label="Condition" value={returnInfo.finalCondition} />}
            {returnInfo.primaryPvOutput && <Field label="PV output" value={returnInfo.primaryPvOutput} />}
          </Grid2>
          {refundAmount > 0 && (
            <div className="mt-3">
              <AmountBox label="Refund debited from account" amount={refundAmount} color="rose" />
            </div>
          )}
        </Section>
      )}

      {/* Amazon: every stored detail for this order id (lines, returns, reimbursements, settlements, timeline) */}
      {order?.marketplace === 'amazon' && order.orderId && (
        <AmazonOrderTrail orderId={order.orderId} wrap={content => <Section icon="account_tree" title="Amazon order trail">{content}</Section>} />
      )}

      {/* RC Fee Comparison */}
      {order && (
        <Section icon="calculate" title="Charged vs rate card">
          <RcFeeComparison rcAudit={rcAudit} order={order} />
        </Section>
      )}

      {/* No settlement note */}
      {settlementRows.length === 0 && (
        <Section icon="hourglass_empty" title="Settlement">
          <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 text-center">
            <p className="text-amber-700 font-medium text-sm">No settlement found for this order</p>
            <p className="text-amber-700 text-xs mt-1">This order has not yet been processed in any imported {marketplaceName(marketplace)} payment.</p>
          </div>
        </Section>
      )}
    </div>
  );
}

// ─── Rate-card check ──────────────────────────────────────────────────────────
// Renders the server's rcAudit: the same feeAudit engine, fee base and ±₹2 rule
// as Payment Check, so the drawer never disagrees with the Order issues list.
const AUDIT_BANNERS = {
  ok:            { cls: 'bg-emerald-50 border-emerald-200 text-emerald-800', text: a => `Fees match the rate card (every compared fee within ±₹${a.tolerance}).` },
  overcharged:   { cls: 'bg-rose-50 border-rose-200 text-rose-800',          text: a => `Charged ₹${a.totalOvercharge.toFixed(2)} above the rate card. Raise a dispute from Payment Check → Order issues.` },
  undercharged:  { cls: 'bg-sky-50 border-sky-200 text-sky-800',             text: a => `Charged ₹${a.totalUndercharge.toFixed(2)} below the rate card.` },
  no_rule:       { cls: 'bg-surface-container-low border-border text-secondary', text: () => 'No rate-card rule matches this order, so nothing is compared.' },
  no_settlement: { cls: 'bg-amber-50 border-amber-200 text-amber-800',       text: () => 'Not settled yet: there is no charged fee to compare.' },
};

function RcFeeComparison({ rcAudit, order }) {
  if (!rcAudit) {
    return <p className="text-xs text-secondary">The rate-card check does not cover this marketplace here.</p>;
  }
  if (!rcAudit.configured) {
    return (
      <div className="bg-surface-container-low border border-border rounded-xl p-4 text-center">
        <p className="text-secondary text-sm font-medium">Rate card not configured</p>
        <p className="text-secondary text-xs mt-1">Set up your rate card to see fee comparison.</p>
      </div>
    );
  }
  const tolerance = rcAudit.tolerance ?? 2;
  const audit = { ...rcAudit, tolerance, totalOvercharge: +(rcAudit.totalOvercharge || 0), totalUndercharge: +(rcAudit.totalUndercharge || 0) };
  const banner = AUDIT_BANNERS[rcAudit.status] || AUDIT_BANNERS.no_rule;
  const lines = rcAudit.lines || [];
  const money = v => `₹${(+v || 0).toFixed(2)}`;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-secondary bg-surface-container-low rounded-lg px-3 py-2">
        <span>Sale price (fee base): <strong className="font-medium tabular-nums text-ink">{money(rcAudit.feeBase)}</strong></span>
        <span>Invoice amount: <strong className="font-medium tabular-nums text-ink">{money(rcAudit.invoiceAmount)}</strong></span>
        <span>Quantity: <strong className="font-medium tabular-nums text-ink">{rcAudit.quantity ?? order?.qty ?? '—'}</strong></span>
        <span>Rate card: <strong className="font-medium text-ink">{rcAudit.rateCategoryKey || '—'}</strong></span>
      </div>

      <div className={`rounded-xl border px-4 py-3 text-xs font-medium ${banner.cls}`}>{banner.text(audit)}</div>

      {lines.length > 0 && (
        <div className="rounded-xl border border-border overflow-hidden">
          <table className="w-full text-xs tabular-nums">
            <thead>
              <tr className="bg-surface-container-low border-b border-border">
                <th className="text-left px-4 py-2.5 text-secondary font-medium">Fee line</th>
                <th className="text-right px-4 py-2.5 text-secondary font-medium">Charged</th>
                <th className="text-right px-4 py-2.5 text-primary font-medium">Expected</th>
                <th className="text-right px-4 py-2.5 text-secondary font-medium">Variance</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {lines.map(line => {
                const issue = Math.abs(line.diff) > tolerance;
                return (
                  <tr key={line.key} className={issue ? (line.diff > 0 ? 'bg-rose-50/60' : 'bg-sky-50/60') : ''}>
                    <td className="px-4 py-2.5 text-secondary">{line.fee}</td>
                    <td className="px-4 py-2.5 text-right text-ink">{money(line.actual)}</td>
                    <td className="px-4 py-2.5 text-right text-primary">{money(line.expected)}</td>
                    <td className={`px-4 py-2.5 text-right font-semibold ${!issue ? 'text-emerald-700' : line.diff > 0 ? 'text-rose-700' : 'text-sky-700'}`}>
                      {!issue ? `within ±₹${tolerance}` : `${line.diff > 0 ? '+' : '−'}${money(Math.abs(line.diff))}`}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="text-2xs text-secondary">Taxes (GST on fees, TCS, TDS){/^(flipkart|shopsy)$/i.test(order?.marketplace || 'flipkart') ? '' : ' and shipping'} are shown in the NEFT cycles above, not compared.</p>
    </div>
  );
}
// ─── NEFT Cycle Breakdown Table (FK-portal style) ────────────────────────────
function NeftCycleTable({ rows, marketplace }) {
  const n = rows.length;
  // Flipkart stores deductions negative; the other marketplaces store charges positive (a reversal negative).
  const direction = /^(flipkart|shopsy)$/i.test(marketplace) ? 1 : -1;
  const charged = new Set(['commission', 'fixedFee', 'collectionFee', 'pickPackFee', 'shippingFee', 'reverseShipping',
    'noCostEmiFee', 'customerAddonRecovery', 'franchiseFee', 'shopsyMarketingFee', 'cancellationFee',
    'installationFee', 'techVisitFee', 'uninstallationFee', 'mpOtherFee', 'gstOnMpFees', 'tcs', 'tds']);
  const signOf = key => (charged.has(key) ? direction : 1);

  const any  = (...keys) => keys.some(k => rows.some(r => Math.abs(+(r[k] || 0)) > 0.001));
  const val  = (r, key) => signOf(key) * +(r[key] || 0);
  const sum  = key => rows.reduce((s, r) => s + val(r, key), 0);

  // Fee lines use raw sign from DB: Forward = negative (deduction), Reverse = positive (credit back)
  const feeLines = [
    { key: 'commission',            label: 'Commission',      rateKey: 'commissionRate' },
    { key: 'fixedFee',              label: 'Fixed fee' },
    { key: 'collectionFee',         label: 'Collection fee' },
    { key: 'pickPackFee',           label: 'Pick & pack fee' },
    { key: 'shippingFee',           label: 'Shipping fee' },
    { key: 'reverseShipping',       label: 'Reverse shipping' },
    { key: 'noCostEmiFee',          label: 'No cost EMI fee' },
    { key: 'customerAddonRecovery', label: 'Customer addon recovery' },
    { key: 'franchiseFee',          label: 'Franchise fee' },
    { key: 'shopsyMarketingFee',    label: 'Shopsy marketing' },
    { key: 'cancellationFee',       label: 'Cancellation fee' },
    { key: 'installationFee',       label: 'Installation fee' },
    { key: 'techVisitFee',          label: 'Tech visit fee' },
    { key: 'uninstallationFee',     label: 'Uninstallation & packaging fee' },
    { key: 'mpOtherFee',            label: 'Other marketplace fees' },
  ].filter(l => any(l.key));

  const taxLines = [
    { key: 'gstOnMpFees', label: 'GST on MP fees' },
    { key: 'tcs',         label: 'TCS' },
    { key: 'tds',         label: 'TDS' },
  ].filter(l => any(l.key));

  // Group totals use raw sums (signs carry through correctly)
  const sellerPrice = r => val(r, 'saleAmount') + val(r, 'totalOfferAmount') + val(r, 'myShare');
  const mpFeeSum    = r => feeLines.reduce((s, f) => s + val(r, f.key), 0);
  const taxSum      = r => taxLines.reduce((s, t) => s + val(r, t.key), 0);
  // Per cycle: did any of these lines carry a value?
  const linesIn     = keys => rows.map(r => keys.some(k => Math.abs(val(r, k)) > 0.005));

  // fmtV: a zero is "—" (invisible on data rows) unless the group's lines cancel in that cycle (₹0.00)
  // fmtTotal: always show a value if any cycle had a line (shows ₹0.00 for nets)
  // linesCancel: a group cell whose cycle had non-zero lines that net to zero shows ₹0.00; a cycle with no lines shows —.
  const fmtV = (v, inactive, linesCancel = false) => {
    if (Math.abs(v) < 0.005) {
      if (linesCancel) return <span className="text-secondary">₹0.00</span>;
      return <span className={inactive ? 'text-surface' : 'text-secondary'}>—</span>;
    }
    const cls = v >= 0 ? 'text-emerald-700' : 'text-rose-700';
    return <span className={cls}>{v >= 0 ? '+' : '−'}₹{Math.abs(v).toFixed(2)}</span>;
  };
  const fmtTotal = (total, anyActive) => {
    if (!anyActive) return <span className="text-surface">—</span>;
    if (Math.abs(total) < 0.005) {
      return <span className="text-secondary font-semibold">₹0.00</span>;
    }
    // The Till date column is tinted, so the total takes the darker shades to keep 4.5:1.
    const cls = total >= 0 ? 'text-emerald-800 font-semibold' : 'text-rose-800 font-semibold';
    return <span className={cls}>{total >= 0 ? '+' : '−'}₹{Math.abs(total).toFixed(2)}</span>;
  };
  // Bank settlement sits on the burgundy row: a zero (or sub-paisa float residue) is unsigned and white.
  const fmtBank = v => (Math.abs(v) < 0.005
    ? <span className="text-white">₹0.00</span>
    : <span className={v >= 0 ? 'text-emerald-300' : 'text-rose-200'}>{v >= 0 ? '+' : '−'}₹{Math.abs(v).toFixed(2)}</span>);
  const fmtCredit = v => {
    if (Math.abs(v) < 0.005) return <span className="text-secondary">—</span>;
    return <span className="text-secondary text-2xs">{v >= 0 ? '' : '−'}₹{Math.abs(v).toFixed(3)}</span>;
  };

  return (
    <div className="overflow-x-auto rounded-xl border border-border">
      <table className="w-full text-xs tabular-nums border-collapse" style={{ minWidth: `${200 + n * 175}px` }}>
        <thead>
          <tr className="bg-primary text-white">
            <th className="text-left px-4 py-3 font-medium min-w-[200px] border-r border-primary">Line item</th>
            {rows.map((r, i) => (
              <th key={i} className="text-right px-3 py-2 font-medium min-w-[160px] border-l border-primary">
                <div className="flex flex-col items-end gap-1">
                  <span className={`text-2xs px-1.5 py-0.5 rounded font-medium uppercase ${
                    (r.neftType || '').toLowerCase().includes('reverse') || (r.neftType || '').toLowerCase().includes('return')
                      ? 'bg-rose-700 text-white' : 'bg-emerald-700 text-white'
                  }`}>{r.neftType || 'Forward'}</span>
                  <span className="font-mono text-2xs text-primary-fixed-dim break-all">{r.neftId}</span>
                  <span className="text-2xs text-primary-fixed-dim tabular-nums">{r.paymentDate}</span>
                </div>
              </th>
            ))}
            {n > 1 && (
              <th className="text-right px-3 py-2 font-medium min-w-[130px] border-l border-primary bg-primary">
                Till date
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {/* ── Seller Price ── */}
          <GroupRow label="Seller price" icon="arrow_upward"
            values={rows.map(sellerPrice)} total={sum('saleAmount') + sum('totalOfferAmount') + sum('myShare')}
            activeCycles={linesIn(['saleAmount', 'totalOfferAmount', 'myShare'])}
            n={n} green fmtV={fmtV} fmtTotal={fmtTotal}
          />
          <DataRow label="Sale amount" indent
            values={rows.map(r => val(r, 'saleAmount'))} total={sum('saleAmount')}
            n={n} green fmtV={fmtV} fmtTotal={fmtTotal}
          />
          {any('totalOfferAmount') && (
            <DataRow label="Total offer" indent
              values={rows.map(r => val(r, 'totalOfferAmount'))} total={sum('totalOfferAmount')}
              n={n} green fmtV={fmtV} fmtTotal={fmtTotal}
            />
          )}
          {any('myShare') && (
            <DataRow label="My share (discount)" indent
              values={rows.map(r => val(r, 'myShare'))} total={sum('myShare')}
              n={n} fmtV={fmtV} fmtTotal={fmtTotal}
            />
          )}

          {/* ── Customer Add-ons ── */}
          {any('customerAddons') && (
            <DataRow label={marketplace === 'amazon' ? 'Other credits' : 'Customer add-ons amount'}
              values={rows.map(r => val(r, 'customerAddons'))} total={sum('customerAddons')}
              n={n} fmtV={fmtV} fmtTotal={fmtTotal}
            />
          )}

          {[['spfReceivedAmount', 'Claims & reimbursements'], ['protectionFund', 'Protection fund'], ['offerAdjustments', 'Offer adjustments']]
            .filter(([key]) => any(key))
            .map(([key, label]) => (
              <DataRow key={key} label={label}
                values={rows.map(r => val(r, key))} total={sum(key)}
                n={n} fmtV={fmtV} fmtTotal={fmtTotal}
              />
            ))}

          {/* ── Refund Amount ── */}
          {any('refund') && (
            <DataRow label="Refund amount"
              values={rows.map(r => val(r, 'refund'))} total={sum('refund')}
              n={n} fmtV={fmtV} fmtTotal={fmtTotal}
            />
          )}

          {/* ── Marketplace Fees ── */}
          {feeLines.length > 0 && <>
            <GroupRow label="Marketplace fees" icon="arrow_downward"
              values={rows.map(mpFeeSum)} total={feeLines.reduce((s, f) => s + sum(f.key), 0)}
              activeCycles={linesIn(feeLines.map(f => f.key))}
              n={n} fmtV={fmtV} fmtTotal={fmtTotal}
            />
            {feeLines.map(f => {
              const rateRow = rows.find(r => +(r.commissionRate || 0) > 0);
              const rateLabel = f.rateKey && rateRow ? ` (${(+(rateRow.commissionRate) * 100).toFixed(1)}%)` : '';
              return (
                <DataRow key={f.key} label={f.label + rateLabel} indent
                  values={rows.map(r => val(r, f.key))} total={sum(f.key)}
                  n={n} fmtV={fmtV} fmtTotal={fmtTotal}
                />
              );
            })}
          </>}

          {/* ── Taxes ── */}
          {taxLines.length > 0 && <>
            <GroupRow label="Taxes" icon="arrow_downward"
              values={rows.map(taxSum)} total={taxLines.reduce((s, t) => s + sum(t.key), 0)}
              activeCycles={linesIn(taxLines.map(t => t.key))}
              n={n} fmtV={fmtV} fmtTotal={fmtTotal}
            />
            {taxLines.map(t => (
              <DataRow key={t.key} label={t.label} indent
                values={rows.map(r => val(r, t.key))} total={sum(t.key)}
                n={n} fmtV={fmtV} fmtTotal={fmtTotal}
              />
            ))}
          </>}

          {/* ── Bank Settlement — always show value, even ₹0.00 ── */}
          <tr className="bg-primary text-white font-semibold text-xs">
            <td className="px-4 py-3 border-r border-primary">Bank settlement</td>
            {rows.map((r, i) => {
              const v = val(r, 'bankSettlement');
              return (
                <td key={i} className="px-3 py-3 text-right border-l border-primary">
                  {fmtBank(v)}
                </td>
              );
            })}
            {n > 1 && (() => {
              const t = sum('bankSettlement');
              return (
                <td className="px-3 py-3 text-right border-l border-primary bg-primary">
                  {fmtBank(t)}
                </td>
              );
            })()}
          </tr>

          {/* ── Input Credits ── */}
          {any('inputGstTcs') && (
            <tr className="bg-surface-container-low border-t border-border">
              <td className="px-4 py-2.5 text-secondary border-r border-border">
                Input GST credits <span className="text-secondary">(GST + TCS)</span>
              </td>
              {rows.map((r, i) => (
                <td key={i} className="px-3 py-2.5 text-right border-l border-border">
                  {fmtCredit(val(r, 'inputGstTcs'))}
                </td>
              ))}
              {n > 1 && (
                <td className="px-3 py-2.5 text-right border-l border-border bg-surface-container">
                  {fmtCredit(sum('inputGstTcs'))}
                </td>
              )}
            </tr>
          )}
          {any('incomeTaxCredits') && (
            <tr className="bg-surface-container-low">
              <td className="px-4 py-2.5 text-secondary border-r border-border">
                Input tax credits <span className="text-secondary">(TDS)</span>
              </td>
              {rows.map((r, i) => (
                <td key={i} className="px-3 py-2.5 text-right border-l border-border">
                  {fmtCredit(val(r, 'incomeTaxCredits'))}
                </td>
              ))}
              {n > 1 && (
                <td className="px-3 py-2.5 text-right border-l border-border bg-surface-container">
                  {fmtCredit(sum('incomeTaxCredits'))}
                </td>
              )}
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

function GroupRow({ label, icon, values, total, n, green, fmtV, fmtTotal, activeCycles }) {
  const active = activeCycles.some(Boolean);
  return (
    <tr className="bg-surface-container border-t-2 border-border">
      <td className="px-4 py-2.5 font-medium text-ink border-r border-border">
        <span className={`material-symbols-outlined mr-1.5 align-middle text-[14px] ${green ? 'text-emerald-600' : 'text-rose-500'}`} aria-hidden="true">{icon}</span>
        {label}
      </td>
      {values.map((v, i) => (
        <td key={i} className="px-3 py-2.5 text-right border-l border-border font-medium">
          {fmtV(v, false, activeCycles[i])}
        </td>
      ))}
      {n > 1 && (
        <td className="px-3 py-2.5 text-right border-l border-border bg-surface-container-high font-medium">
          {fmtTotal(total, active)}
        </td>
      )}
    </tr>
  );
}

function DataRow({ label, values, total, n, fmtV, fmtTotal, indent }) {
  const active = values.some(v => Math.abs(v) > 0.005);
  return (
    <tr className="border-t border-border hover:bg-surface-container-low/60">
      <td className={`py-2 text-secondary border-r border-border ${indent ? 'px-8' : 'px-4'}`}>
        {label}
      </td>
      {values.map((v, i) => (
        <td key={i} className="px-3 py-2 text-right border-l border-border">
          {fmtV(v, true)}
        </td>
      ))}
      {n > 1 && (
        <td className="px-3 py-2 text-right border-l border-border bg-surface-container-low">
          {fmtTotal(total, active)}
        </td>
      )}
    </tr>
  );
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
function Section({ icon, title, children }) {
  return (
    <div className="px-6 py-5">
      <div className="flex items-center gap-2 mb-4">
        <span className="material-symbols-outlined text-[18px] text-primary" aria-hidden="true">{icon}</span>
        <h3 className="text-sm font-semibold text-ink">{title}</h3>
      </div>
      {children}
    </div>
  );
}

function Grid2({ children }) {
  return <div className="grid grid-cols-2 gap-x-6 gap-y-3">{children}</div>;
}

function Field({ label, value, mono }) {
  return (
    <div>
      <p className="text-2xs text-secondary font-medium mb-0.5">{label}</p>
      <div className={`text-xs text-ink tabular-nums ${mono ? 'font-mono break-all' : ''}`}>
        {value != null && value !== '' ? value : <span className="text-secondary">—</span>}
      </div>
    </div>
  );
}

function AmountBox({ label, amount, color }) {
  const cols = {
    primary: { bg: 'bg-primary-container',  text: 'text-primary',  val: 'text-ink' },
    indigo:  { bg: 'bg-primary-container',  text: 'text-primary',  val: 'text-ink' },
    sky:     { bg: 'bg-sky-50',     text: 'text-sky-700',     val: 'text-sky-900'     },
    emerald: { bg: 'bg-emerald-50', text: 'text-emerald-700', val: 'text-emerald-900' },
    rose:    { bg: 'bg-rose-50',    text: 'text-rose-700',    val: 'text-rose-900'    },
    amber:   { bg: 'bg-amber-50',   text: 'text-amber-700',   val: 'text-amber-900'   },
  }[color] || { bg: 'bg-surface-container-low', text: 'text-secondary', val: 'text-ink' };
  return (
    <div className={`${cols.bg} rounded-xl p-3`}>
      <p className={`text-2xs font-medium ${cols.text}`}>{label}</p>
      <p className={`text-base font-semibold mt-1 tabular-nums ${cols.val}`}>{currencyFull(amount)}</p>
    </div>
  );
}

function Tag({ color, children }) {
  const cls = {
    primary: 'bg-primary-container text-primary border border-primary/20',
    indigo:  'bg-primary-container text-primary border border-primary/20',
    sky:     'bg-sky-100 text-sky-700',
    emerald: 'bg-emerald-100 text-emerald-700',
    rose:    'bg-rose-100 text-rose-700',
    amber:   'bg-amber-100 text-amber-700',
    orange:  'bg-orange-100 text-orange-700',
    purple:  'bg-purple-100 text-purple-700',
  }[color] || 'bg-surface-container text-secondary';
  return <span className={`inline-block px-2 py-0.5 rounded-full text-2xs font-medium ${cls}`}>{children}</span>;
}

function resultColor(r) {
  return { Refund: 'rose', Exchange: 'sky', Replace: 'amber' }[r] || 'indigo';
}

const STATUS_BG   = { Settled: 'bg-emerald-50', Unsettled: 'bg-amber-50', 'Fully Returned': 'bg-rose-50', 'Partial Return': 'bg-orange-50', Clawback: 'bg-purple-50' };
const STATUS_DOT  = { Settled: 'bg-emerald-500', Unsettled: 'bg-amber-400', 'Fully Returned': 'bg-rose-500', 'Partial Return': 'bg-orange-400', Clawback: 'bg-purple-500' };
const STATUS_TEXT = { Settled: 'text-emerald-700', Unsettled: 'text-amber-700', 'Fully Returned': 'text-rose-700', 'Partial Return': 'text-orange-700', Clawback: 'text-purple-700' };

function LoadingState() {
  return (
    <div className="p-6 space-y-4 animate-pulse" role="status" aria-live="polite" aria-busy="true">
      <div className="h-10 bg-surface-container rounded-xl" />
      <div className="h-4 w-1/3 bg-surface-container rounded" />
      <div className="grid grid-cols-2 gap-3">
        {Array.from({ length: 8 }).map((_, i) => <div key={i} className="h-8 bg-surface-container rounded" />)}
      </div>
      <div className="h-4 w-1/3 bg-surface-container rounded mt-4" />
      {Array.from({ length: 6 }).map((_, i) => <div key={i} className="h-8 bg-surface-container rounded" />)}
    </div>
  );
}

function ErrorState({ msg }) {
  return (
    <div className="m-6 bg-rose-50 border border-rose-200 rounded-xl p-5" role="alert">
      <p className="text-rose-700 font-medium">Could not load order detail</p>
      <p className="text-rose-600 text-xs mt-1">{msg}</p>
    </div>
  );
}
