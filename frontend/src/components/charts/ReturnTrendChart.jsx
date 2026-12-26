import MultiSeriesTrendChart from './MultiSeriesTrendChart';

/**
 * Return trend — customer, courier and cancelled / other lines + return rate %.
 */
export default function ReturnTrendChart({ data = [] }) {
  return (
    <MultiSeriesTrendChart
      data={data}
      series={['customerReturns', 'courierReturns', ...(data.some(d => +d.otherReturns > 0) ? ['otherReturns'] : []), 'returnRate']}
      title="Return trend"
      subtitle="Customer, courier and cancelled returns with return rate %"
      showHeaderStats={false}
    />
  );
}
