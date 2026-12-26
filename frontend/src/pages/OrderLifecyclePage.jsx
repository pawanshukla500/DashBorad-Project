import { useState } from 'react';
import { useFilters } from '../context/FilterContext';
import useFetch from '../hooks/useFetch';
import useResettingPage from '../hooks/useResettingPage';
import PageHeader from '../components/PageHeader';
import ReportRegion from '../components/ReportRegion';
import OrderDetailDrawer from '../components/OrderDetailDrawer';
import { currency, formatDateShort } from '../utils/format';
import { fetchUnifiedLinkup } from '../api/client';

export default function OrderLifecyclePage() {
  // The header offers only the marketplace here (ROUTE_FILTERS); dates left over from another page are not applied.
  const { filters: { marketplace }, refreshKey } = useFilters();
  const [page, setPage] = useResettingPage(marketplace);
  const [orderDrawerId, setOrderDrawerId] = useState(null);

  const report = useFetch(
    () => fetchUnifiedLinkup({ marketplace, page, pageSize: 50, _refresh: refreshKey || undefined }),
    [marketplace, page, refreshKey]
  );

  return (
    <div className="space-y-6 animate-in fade-in slide-in-from-bottom-2 duration-500">
      <PageHeader 
        title="Order Linkup"
        subtitle="Every order with its return and the settlements paid against it"
      />

      <ReportRegion label="Orders" report={report}>
      {data => (
      <div className="bg-surface border border-border rounded-xl shadow-sm overflow-hidden flex flex-col">
        {data == null ? (
          <div className="p-8 text-center text-secondary" role="status">Loading orders…</div>
        ) : data.data.length === 0 ? (
          <div className="p-8 text-center text-secondary">No orders found.</div>
        ) : (
          <div className="overflow-x-auto min-h-[500px]">
            <table className="min-w-full text-left text-sm border-collapse">
              <thead className="bg-surface-container text-secondary text-xs sticky top-0 z-10">
                <tr>
                  <th className="px-5 py-3.5 border-b border-border font-medium">Order ID</th>
                  <th className="px-5 py-3.5 border-b border-border font-medium">Marketplace</th>
                  <th className="px-5 py-3.5 border-b border-border font-medium">Date</th>
                  <th className="px-5 py-3.5 border-b border-border font-medium text-right">Invoice amt</th>
                  <th className="px-5 py-3.5 border-b border-border font-medium">Return status</th>
                  <th className="px-5 py-3.5 border-b border-border font-medium text-right">Settlements</th>
                  <th className="px-5 py-3.5 border-b border-border font-medium text-right">Bank received</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {data.data.map(row => (
                  <tr key={row.id} className="hover:bg-surface-container-low transition-colors">
                    <td className="px-5 py-3.5">
                      <button type="button" onClick={() => setOrderDrawerId(row.order_item_id)} className="font-mono text-xs font-medium text-primary hover:underline">
                        {row.order_id}
                      </button>
                    </td>
                    <td className="px-5 py-3.5 capitalize">{row.marketplace}</td>
                    <td className="px-5 py-3.5 whitespace-nowrap tabular-nums">{formatDateShort(row.order_date)}</td>
                    <td className="px-5 py-3.5 text-right font-medium tabular-nums">{currency(row.final_invoice_amount)}</td>
                    <td className="px-5 py-3.5">
                      {row.return_status ? (
                        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-2xs font-medium bg-rose-100 text-rose-700">
                          {row.return_status}
                        </span>
                      ) : (
                        <span className="text-secondary/50">—</span>
                      )}
                    </td>
                    <td className="px-5 py-3.5 text-right font-medium tabular-nums">{Number(row.settlement_count) || '—'}</td>
                    <td className={`px-5 py-3.5 text-right font-semibold tabular-nums ${row.total_bank_settlement > 0 ? 'text-emerald-700' : row.total_bank_settlement < 0 ? 'text-rose-700' : 'text-secondary'}`}>
                      {Number(row.settlement_count) ? currency(row.total_bank_settlement) : 'Not settled'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        
        {data?.total > 0 && (
          <div className="px-5 py-3 border-t border-border bg-surface flex justify-between items-center text-xs">
            <span className="text-secondary font-medium tabular-nums">{data.total.toLocaleString('en-IN')} orders</span>
            <div className="flex items-center gap-2">
              <button 
                onClick={() => setPage(p => Math.max(1, p - 1))}
                disabled={page === 1}
                className="px-3 py-1.5 border border-border rounded text-secondary hover:bg-surface-container disabled:opacity-50 font-medium transition-colors"
              >
                Previous
              </button>
              <button 
                onClick={() => setPage(p => p + 1)}
                disabled={page * 50 >= data.total}
                className="px-3 py-1.5 border border-border rounded text-secondary hover:bg-surface-container disabled:opacity-50 font-medium transition-colors"
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>
      )}
      </ReportRegion>

      {orderDrawerId && (
        <OrderDetailDrawer orderItemId={orderDrawerId} onClose={() => setOrderDrawerId(null)} />
      )}
    </div>
  );
}
