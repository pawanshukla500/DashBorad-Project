import { useMemo } from 'react';
import { TrendingUp, TrendingDown } from 'lucide-react';
import { CartesianGrid, ComposedChart, Line, XAxis, YAxis, Area, Bar } from 'recharts';
import { Card, CardContent } from '@/components/ui/card';
import {
  ChartContainer,
  ChartTooltip,
  ChartLegend,
  ChartLegendContent,
} from '@/components/ui/line-charts-9';
import ChartEmpty from './ChartEmpty';
import { currency, dateRange, num } from '@/utils/format';
import { compactCurrency, normalizeTrendRows } from './chartTheme';

/**
 * Multi-series recon trend — coloured lines for Sales / Bank / Returns / Orders.
 * Better than stacked pillars when comparing trajectories over time.
 */
const SERIES = {
  revenue: { key: 'revenue', label: 'Gross sales', color: '#902A4A', format: 'money' },
  bank: { key: 'myShare', label: 'Bank received', color: '#3B82F6', format: 'money' },
  returns: { key: 'returns', label: 'Returns', color: '#EF4444', format: 'count', yAxis: 'right' },
  orders: { key: 'orders', label: 'Orders', color: '#10B981', format: 'count', yAxis: 'right' },
  customerReturns: { key: 'customerReturns', label: 'Customer returns', color: '#F59E0B', format: 'count' },
  courierReturns: { key: 'courierReturns', label: 'Courier / RTO', color: '#64748B', format: 'count' },
  otherReturns: { key: 'otherReturns', label: 'Cancelled / other', color: '#0EA5E9', format: 'count' },
  returnRate: { key: 'returnRate', label: 'Return rate %', color: '#EF4444', format: 'pct', yAxis: 'right' },
};

function buildConfig(seriesKeys) {
  const config = {};
  for (const k of seriesKeys) {
    const s = SERIES[k];
    if (s) config[s.key] = { label: s.label, color: s.color };
  }
  return config;
}

function ReconTooltip({ active, payload, label, seriesKeys }) {
  if (!active || !payload?.length) return null;
  return (
    <div className="bg-surface border border-border rounded-lg p-3 shadow-lg min-w-[10rem]">
      <div className="text-sm font-medium text-ink mb-2 tabular-nums">{label}</div>
      <div className="space-y-1.5">
        {payload.map((item) => {
          const meta = Object.values(SERIES).find((s) => s.key === item.dataKey);
          const raw = item.value;
          let display = num(raw);
          if (meta?.format === 'money') display = currency(raw);
          if (meta?.format === 'pct') display = `${(+raw || 0).toFixed(1)}%`;
          return (
            <div key={item.dataKey} className="flex items-center justify-between gap-6 text-xs">
              <span className="flex items-center gap-1.5 text-secondary">
                <span className="w-2 h-2 rounded-full shrink-0" style={{ background: item.color || meta?.color }} />
                {meta?.label || item.name}
              </span>
              <span className="font-medium tabular-nums text-ink">{display}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * @param {object} props
 * @param {array} props.data - trend rows from API
 * @param {string[]} props.series - keys from SERIES (default sales set)
 * @param {string} props.title
 * @param {string} props.subtitle
 * @param {boolean} props.showHeaderStats - gross sales of the newest period against the same days before (rows with `comparison`)
 */
export default function MultiSeriesTrendChart({
  data = [],
  series = ['revenue', 'bank', 'orders'],
  title = 'Performance trend',
  subtitle,
  showHeaderStats = true,
  heightClass = 'h-80',
  variant = 'line',
}) {
  const rows = useMemo(() => {
    const normalized = normalizeTrendRows(data);
    return normalized.map((d) => ({
      ...d,
      returns: +(d.returns ?? 0) || ((d.customerReturns || 0) + (d.courierReturns || 0) + (d.otherReturns || 0)),
    }));
  }, [data]);

  const seriesKeys = series.filter((k) => SERIES[k]);
  const chartConfig = useMemo(() => buildConfig(seriesKeys), [seriesKeys.join(',')]);

  // The API compares the newest period with the same days of the one before it; two bars of different length are not comparable.
  const newest = data.findLast(d => d.comparison);
  const comparison = newest?.comparison;
  const lastVal = +newest?.revenue || 0;
  const prevVal = +comparison?.previousRevenue || 0;
  const deltaPct = prevVal > 0 ? ((lastVal - prevVal) / prevVal) * 100 : 0;
  const up = deltaPct >= 0;

  const hasRight = seriesKeys.some((k) => SERIES[k]?.yAxis === 'right');

  if (!rows.length) {
    return (
      <Card className="w-full">
        <CardContent className="p-5">
          <h3 className="text-sm font-semibold text-ink mb-1">{title}</h3>
          {subtitle && <p className="text-xs text-secondary mb-4">{subtitle}</p>}
          <ChartEmpty />
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="w-full overflow-hidden">
      <CardContent className="flex flex-col gap-4 p-5">
        {showHeaderStats && comparison && (
          <div>
            <h3 className="text-sm text-secondary font-medium mb-1">{title}</h3>
            <div className="flex flex-wrap items-baseline gap-2 sm:gap-3">
              <span className="text-2xl sm:text-3xl font-semibold text-ink tabular-nums">
                {currency(lastVal)}
              </span>
              <span className="text-sm text-secondary tabular-nums">gross sales, {dateRange(comparison.from, comparison.to)}</span>
              {prevVal > 0 && (
                <div className={`flex items-center gap-1 text-sm ${up ? 'text-emerald-700' : 'text-rose-700'}`}>
                  {up ? <TrendingUp className="w-4 h-4" /> : <TrendingDown className="w-4 h-4" />}
                  <span className="font-medium tabular-nums">{up ? '+' : ''}{deltaPct.toFixed(1)}%</span>
                  <span className="text-secondary font-normal">vs {dateRange(comparison.previousFrom, comparison.previousTo)}</span>
                </div>
              )}
            </div>
            {subtitle && <p className="text-xs text-secondary mt-1">{subtitle}</p>}
          </div>
        )}

        {!(showHeaderStats && comparison) && (
          <div>
            <h3 className="text-sm font-semibold text-ink">{title}</h3>
            {subtitle && <p className="text-xs text-secondary mt-0.5">{subtitle}</p>}
          </div>
        )}

        <ChartContainer config={chartConfig} className={`${heightClass} w-full aspect-auto`}>
          <ComposedChart data={rows} margin={{ top: 12, right: hasRight ? 16 : 8, left: 4, bottom: 8 }}>
            <defs>
              {seriesKeys.slice(0, 1).map((k) => {
                const s = SERIES[k];
                return (
                  <linearGradient key={s.key} id={`fill-${s.key}`} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={s.color} stopOpacity={0.18} />
                    <stop offset="100%" stopColor={s.color} stopOpacity={0} />
                  </linearGradient>
                );
              })}
            </defs>
            <CartesianGrid strokeDasharray="4 8" vertical={false} stroke="hsl(var(--border))" strokeOpacity={0.9} />
            <XAxis
              dataKey="period"
              axisLine={false}
              tickLine={false}
              tick={{ fontSize: 11, fill: '#515f74' }}
              tickMargin={10}
            />
            <YAxis
              yAxisId="left"
              axisLine={false}
              tickLine={false}
              tick={{ fontSize: 10, fill: '#515f74' }}
              tickFormatter={(v) =>
                seriesKeys.some((k) => SERIES[k]?.format === 'money' && SERIES[k]?.yAxis !== 'right')
                  ? compactCurrency(v)
                  : num(v)
              }
              width={56}
            />
            {hasRight && (
              <YAxis
                yAxisId="right"
                orientation="right"
                axisLine={false}
                tickLine={false}
                tick={{ fontSize: 10, fill: '#515f74' }}
                tickFormatter={(v) =>
                  seriesKeys.some((k) => SERIES[k]?.format === 'pct') ? `${v}%` : num(v)
                }
                width={44}
              />
            )}
            <ChartTooltip content={<ReconTooltip seriesKeys={seriesKeys} />} />
            <ChartLegend content={<ChartLegendContent />} />
            
            {variant === 'bar' ? (
              seriesKeys.map((k) => {
                const s = SERIES[k];
                return (
                  <Bar
                    key={s.key}
                    yAxisId={s.yAxis === 'right' ? 'right' : 'left'}
                    dataKey={s.key}
                    name={s.label}
                    fill={s.color}
                    radius={[2, 2, 0, 0]}
                    maxBarSize={40}
                  />
                );
              })
            ) : (
              <>
                {seriesKeys.slice(0, 1).map((k) => {
                  const s = SERIES[k];
                  return (
                    <Area
                      key={`area-${s.key}`}
                      yAxisId={s.yAxis === 'right' ? 'right' : 'left'}
                      type="linear"
                      dataKey={s.key}
                      name={s.label}
                      fill={`url(#fill-${s.key})`}
                      stroke={s.color}
                      strokeWidth={2.5}
                      dot={{ r: rows.length <= 3 ? 5 : 3, fill: s.color, strokeWidth: 2, stroke: '#fff' }}
                      activeDot={{ r: 6, strokeWidth: 0 }}
                    />
                  );
                })}
                {seriesKeys.slice(1).map((k) => {
                  const s = SERIES[k];
                  return (
                    <Line
                      key={s.key}
                      yAxisId={s.yAxis === 'right' ? 'right' : 'left'}
                      type="linear"
                      dataKey={s.key}
                      name={s.label}
                      stroke={s.color}
                      strokeWidth={2.5}
                      dot={{ r: rows.length <= 3 ? 5 : 3, fill: s.color, strokeWidth: 2, stroke: '#fff' }}
                      activeDot={{ r: 6, strokeWidth: 0 }}
                    />
                  );
                })}
              </>
            )}
          </ComposedChart>
        </ChartContainer>
      </CardContent>
    </Card>
  );
}

export { SERIES };
