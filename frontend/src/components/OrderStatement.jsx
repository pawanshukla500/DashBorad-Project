import { currencyFull } from '../utils/format';

// The server's expected-vs-actual statement (backend/services/orderStatement.js): money to the seller is positive,
// deductions are negative. Red = deduction, green = credit, amber = pending or not verified by a rule.

export function signedMoney(value) {
  const amount = Number(value) || 0;
  if (Math.abs(amount) < 0.005) return currencyFull(0);
  return `${amount > 0 ? '+' : '−'}${currencyFull(Math.abs(amount))}`;
}

export const moneyTone = value => (value > 0.005 ? 'text-emerald-700' : value < -0.005 ? 'text-rose-700' : 'text-secondary');

const TOTALS = new Set(['net_sales', 'net_settlement']);
const STATUS_TONES = {
  matched: 'bg-emerald-50 border-emerald-200 text-emerald-800',
  short_paid: 'bg-rose-50 border-rose-200 text-rose-800',
  overcharged: 'bg-rose-50 border-rose-200 text-rose-800',
  excess_paid: 'bg-emerald-50 border-emerald-200 text-emerald-800',
  undercharged: 'bg-emerald-50 border-emerald-200 text-emerald-800',
};

const Money = ({ value, pending, amber }) => (pending
  ? <span className="text-amber-800">Pending</span>
  : <span className={amber ? 'text-amber-800' : moneyTone(value)}>{signedMoney(value)}</span>);

function Table({ caption, rows, pending }) {
  return (
    <div className="overflow-x-auto rounded-xl border border-border">
      <table className="w-full text-xs tabular-nums">
        <caption className="sr-only">{caption}</caption>
        <thead className="border-b border-border bg-surface-container-low text-secondary">
          <tr>
            {['Particulars', 'Expected', 'Actual', 'Difference'].map((label, index) => (
              <th key={label} scope="col" className={`px-3 py-2 font-medium ${index ? 'text-right' : 'text-left'}`}>{label}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rows.map(row => (
            <tr key={row.key} className={TOTALS.has(row.key) ? 'bg-surface-container-low/60 font-semibold' : ''}>
              <th scope="row" className="px-3 py-2 text-left font-medium text-ink">
                {row.label}
                {row.unverified && (
                  <span className="ml-2 whitespace-nowrap rounded-full bg-amber-100 px-2 py-0.5 text-2xs font-medium text-amber-800">Not verified</span>
                )}
              </th>
              <td className="whitespace-nowrap px-3 py-2 text-right"><Money value={row.expected} amber={row.unverified} /></td>
              <td className="whitespace-nowrap px-3 py-2 text-right"><Money value={row.actual} pending={pending} /></td>
              <td className="whitespace-nowrap px-3 py-2 text-right">
                {pending || (row.unverified && !row.difference) ? <span className="text-secondary">—</span> : <Money value={row.difference} />}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const total = (key, label, pair) => ({ key, label, ...pair, difference: Math.round((pair.actual - pair.expected) * 100) / 100 });

export default function OrderStatement({ statement }) {
  const { summary, lines, status } = statement;
  const pending = status === 'pending';
  const totals = [
    total('gross_sales', 'Gross sales', summary.grossSales),
    total('sales_returns', 'Sales returns', summary.salesReturns),
    total('net_sales', 'Net sales', summary.netSales),
    total('deductions', 'Total deductions', summary.deductions),
    total('credits', 'Total credits', summary.credits),
    total('net_settlement', 'Net settlement', summary.net),
  ];
  return (
    <div className="space-y-3">
      <div className={`rounded-xl border px-4 py-3 text-xs ${STATUS_TONES[status] || 'bg-amber-50 border-amber-200 text-amber-800'}`}>
        <p className="font-semibold">{statement.statusLabel}{statement.orderStatus ? ` · ${statement.orderStatus}` : ''}</p>
        {statement.reason && <p className="mt-1">{statement.reason}</p>}
      </div>

      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {[
          ['Seller adjustments', summary.adjustments],
          ['Outstanding', summary.outstanding && -summary.outstanding],
          ['Excess received', summary.excess],
          ['Variance', pending ? null : summary.variance],
        ].map(([label, value]) => (
          <div key={label} className="rounded-xl bg-surface-container-low p-3">
            <dt className="text-2xs font-medium text-secondary">{label}</dt>
            <dd className="mt-1 text-sm font-semibold tabular-nums">
              {value === null
                ? <span className="text-amber-800">Pending</span>
                : label === 'Outstanding'
                  ? <span className={value ? 'text-rose-700' : 'text-secondary'}>{currencyFull(Math.abs(value))}</span>
                  : <Money value={value} />}
            </dd>
          </div>
        ))}
      </dl>

      <Table caption="Settlement summary" rows={totals} pending={pending} />
      <Table caption="Expected and actual by particular" rows={lines} pending={pending} />
      <p className="text-2xs text-secondary">
        Money to you is positive, deductions are negative. A short settlement is negative, an excess positive.
        Lines marked Not verified have no rule to check them and are accepted as charged.
      </p>
    </div>
  );
}
