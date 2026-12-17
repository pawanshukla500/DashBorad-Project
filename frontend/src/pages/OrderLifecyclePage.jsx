import { useState } from 'react';
import useFetch from '../hooks/useFetch';
import PageHeader from '../components/PageHeader';
import OrderDetailDrawer from '../components/OrderDetailDrawer';
import { currency, formatDateShort } from '../utils/format';
import { fetchUnifiedLinkup } from '../api/client';

export default function OrderLifecyclePage() {
  const [page, setPage] = useState(1);
  const [orderDrawerId, setOrderDrawerId] = useState(null);

  const { data, loading, error } = useFetch(
    () => fetchUnifiedLinkup({ page, pageSize: 50 }),
    [page]
  );
  const rows = data?.data || [];

  return (
    <div className="space-y-6 animate-in fade-in slide-in-from-bottom-2 duration-500">
      <PageHeader 
        title="Unified Linkup" 
        subtitle="Complete linkage of sales, returns, and payments across all marketplaces"
      />

      <div className="bg-surface border border-border rounded-xl shadow-sm overflow-hidden flex flex-col">
        {loading && !data ? (
          <div className="p-8 text-center text-secondary">Loading...</div>
        ) : error ? (
          <div className="p-8 text-center text-rose-500">{error}</div>
        ) : rows.length === 0 ? (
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
                {rows.map((row, i) => (
                  <tr 
                    key={row.order_item_id || i} 
                    className="hover:bg-surface-container-low transition-colors cursor-pointer"
                    onClick={() => setOrderDrawerId(row.order_item_id)}
                  >
                    <td className="px-5 py-3.5 font-mono text-xs font-medium text-primary">{row.order_id}</td>
                    <td className="px-5 py-3.5 capitalize">{row.marketplace}</td>
                    <td className="px-5 py-3.5 whitespace-nowrap tabular-nums">{formatDateShort(row.order_date)}</td>
                    <td className="px-5 py-3.5 text-right font-medium tabular-nums">{currency(row.final_invoice_amount)}</td>
                    <td className="px-5 py-3.5">
                      {row.return_status ? (
                        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-2xs font-medium bg-rose-100 text-rose-700 uppercase">
                          {row.return_status}
                        </span>
                      ) : (
                        <span className="text-secondary/50">—</span>
                      )}
                    </td>
                    <td className="px-5 py-3.5 text-right font-medium tabular-nums">{row.settlement_count}</td>
                    <td className={`px-5 py-3.5 text-right font-semibold tabular-nums ${row.total_bank_settlement > 0 ? 'text-emerald-600' : row.total_bank_settlement < 0 ? 'text-rose-600' : 'text-secondary'}`}>
                      {currency(row.total_bank_settlement)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        
        {data?.total > 0 && (
          <div className="px-5 py-3 border-t border-border bg-surface flex justify-between items-center text-xs">
            <span className="text-secondary font-medium tabular-nums">Total {data.total.toLocaleString()} linked orders</span>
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

      {orderDrawerId && (
        <OrderDetailDrawer orderItemId={orderDrawerId} onClose={() => setOrderDrawerId(null)} />
      )}
    </div>
  );
}
