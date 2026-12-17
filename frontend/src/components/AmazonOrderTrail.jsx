import { useEffect, useState } from 'react';
import { fetchAmazonOrderTrail } from '../api/client';
import { currencyFull, istDay } from '../utils/format';

// Everything stored for one Amazon order id, from the API sync and the manual Flex returns upload:
// the lines (one per SKU), returns (FBA and Flex), reimbursements, settlement money, a dated timeline and the links still missing.
const AMAZON_ORDER_ID = /^\d{3}-\d{7}-\d{7}$/;
const TIMELINE_LABEL = { ordered: 'Ordered', returned: 'Returned', sale: 'Sale', refund: 'Refund', deposit: 'Deposit', reimbursed: 'Reimbursed' };

const day = istDay;

function Block({ title, children }) {
  return (
    <div>
      <h4 className="text-2xs font-semibold text-secondary mb-1.5">{title}</h4>
      {children}
    </div>
  );
}

function Table({ head, rows }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-2xs">
        <thead>
          <tr className="text-left text-secondary">{head.map(h => <th key={h} scope="col" className="py-1 pr-3 font-medium whitespace-nowrap">{h}</th>)}</tr>
        </thead>
        <tbody className="divide-y divide-border text-ink">
          {rows.map((cells, i) => (
            // eslint-disable-next-line react/no-array-index-key -- rows are display-only and never reordered
            <tr key={i}>{cells.map((c, j) => <td key={j} className="py-1 pr-3 whitespace-nowrap">{c ?? '—'}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// `wrap` is called with the content to show (the drawer passes its titled Section), so a heading never shows over an empty body.
// It is a plain function, not a component, so a parent re-render does not remount the trail and close its open settlements.
export default function AmazonOrderTrail({ orderId, wrap = content => content }) {
  const valid = AMAZON_ORDER_ID.test(String(orderId || ''));
  const [loaded, setState] = useState({ forId: null, status: 'loading', trail: null, error: null });
  // An answer belongs to the id it was fetched for: after the id changes (or turns invalid) the old amounts and links never show.
  const state = loaded.forId === orderId ? loaded : { status: 'loading' };

  useEffect(() => {
    if (!valid) return undefined;
    let live = true;
    fetchAmazonOrderTrail(orderId)
      .then(trail => { if (live) setState({ forId: orderId, status: 'ready', trail, error: null }); })
      .catch(e => {
        if (!live) return;
        const code = e?.response?.status;
        // 404: nothing stored by the sync for this id; 503 from the sync feature itself: not set up on this server. Neither is a failure of the drawer;
        // any other 503 (database down) is.
        if (code === 404 || e?.response?.data?.feature === 'amazon-sync') setState({ forId: orderId, status: 'none', trail: null, error: null });
        else setState({ forId: orderId, status: 'error', trail: null, error: e?.response?.data?.error || e.message });
      });
    return () => { live = false; };
  }, [orderId, valid]);

  if (!valid || state.status === 'none') return null;
  if (state.status === 'loading') return wrap(<p className="text-xs text-secondary" role="status" aria-busy="true">Loading the order trail…</p>);
  if (state.status === 'error') return wrap(<p className="text-xs text-rose-700" role="alert">Could not load the order trail: {state.error}</p>);

  const t = state.trail;
  const totals = t.settlementTotals;
  return wrap(
    <div className="space-y-4" data-testid="amazon-order-trail">
      {t.flags.length > 0 && (
        <ul className="space-y-1" aria-label="Links still missing">
          {t.flags.map(f => <li key={f.code} className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-1.5 text-2xs text-amber-700">{f.message}</li>)}
        </ul>
      )}

      <Block title={`Order lines (${t.lines.length})`}>
        {t.lines.length ? (
          <Table
            head={['SKU', 'Qty', 'Status', 'Fulfilment', 'Warehouse', 'Payment', 'Amount']}
            rows={t.lines.map(l => [l.sku, l.qty, l.item_status || l.order_status, l.fulfilment_type, l.warehouse_id, l.payment_method, currencyFull(l.final_invoice_amount)])}
          />
        ) : <p className="text-2xs text-secondary">No order line is stored for this id.</p>}
      </Block>

      <Block title={`Returns (${t.returns.length})`}>
        {t.returns.length ? (
          <Table
            head={['Type', 'SKU', 'Qty', 'Kind', 'Date', 'Reason', 'Reference']}
            rows={t.returns.map(r => [r.fulfilment_type === 'Flex' ? 'Flex (manual upload)' : r.fulfilment_type, r.sku, r.quantity, (r.return_type || '').replace(/_/g, ' '), day(r.return_date || r.return_requested_date || r.return_approval_date), (r.return_reason || '').replace(/_/g, ' '), r.return_id || r.license_plate_number])}
          />
        ) : <p className="text-2xs text-secondary">No return for this order.</p>}
      </Block>

      {t.reimbursements.length > 0 && (
        <Block title={`Reimbursements (${currencyFull(t.reimbursementTotal)})`}>
          <Table
            head={['SKU', 'Reason', 'Qty', 'Amount', 'Approved']}
            rows={t.reimbursements.map(r => [r.sku, (r.reason || '').replace(/_/g, ' '), r.quantity_total, currencyFull(r.amount_total), day(r.approval_date)])}
          />
        </Block>
      )}

      <Block title={`Settlements (${t.settlements.length})`}>
        {t.settlements.length ? (
          <>
            <p className="text-2xs text-secondary mb-1.5">
              Sale {currencyFull(totals.sale)} · Refunds {currencyFull(totals.refunds)} · Fees {currencyFull(totals.fees)} · Other {currencyFull(totals.other)} · <b className="text-ink">Net {currencyFull(totals.net)}</b>
            </p>
            <div className="space-y-2">
              {t.settlements.map(s => (
                <details key={s.settlementId} className="rounded-lg border border-border px-3 py-1.5">
                  <summary className="cursor-pointer text-2xs text-ink">
                    <span className="font-mono">{s.settlementId}</span> · deposited {day(s.depositDate)} · net {currencyFull(s.net)}
                  </summary>
                  <Table
                    head={['SKU', 'Type', 'Group', 'Description', 'Amount']}
                    rows={s.lines.map(l => [l.sku, l.transactionType, l.amountType, l.amountDescription, currencyFull(l.amount)])}
                  />
                </details>
              ))}
            </div>
          </>
        ) : <p className="text-2xs text-secondary">No settlement line carries this order id yet.</p>}
      </Block>

      <Block title="Timeline">
        <ol className="space-y-1">
          {t.timeline.map((e, i) => (
            // The index is part of the key: two SKUs of one RMA or reimbursement id share date, type and reference. The list is static.
            // eslint-disable-next-line react/no-array-index-key -- see above
            <li key={`${e.at}-${e.type}-${e.ref || e.label}-${i}`} className="flex gap-3 text-2xs">
              <span className="w-20 shrink-0 text-secondary whitespace-nowrap">{day(e.at)}</span>
              <span className="w-20 shrink-0 font-semibold text-ink">{TIMELINE_LABEL[e.type] || e.type}</span>
              <span className="text-secondary">{e.label}{e.ref ? ` (${e.ref})` : ''}</span>
            </li>
          ))}
        </ol>
      </Block>
      <p className="text-2xs text-secondary">Orders synced through {day(t.syncedThrough?.orders)}; settlements through {day(t.syncedThrough?.settlements)}.</p>
    </div>,
  );
}
