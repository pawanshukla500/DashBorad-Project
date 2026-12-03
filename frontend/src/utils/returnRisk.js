// Return-rate severity bands for Profit & Loss (ProfitAnalysisPage): the Refund
// Debited KPI and every Return % cell use these, so one rate gets one band.
// Classes keep text at >= 4.5:1 contrast on their own background.
const BANDS = {
  critical: { level: 'critical', label: 'Critical', className: 'bg-rose-700 text-white' },
  high:     { level: 'high',     label: 'High',     className: 'bg-orange-100 text-orange-800' },
  watch:    { level: 'watch',    label: 'Watch',    className: 'bg-amber-100 text-amber-800' },
  healthy:  { level: 'healthy',  label: 'Healthy',  className: 'bg-emerald-50 text-emerald-700' },
};

/** Band for a return rate in percent: Critical >= 25, High >= 15, Watch >= 8, else Healthy. */
export function returnRiskBand(rate) {
  const value = rate == null || rate === '' ? NaN : Number(rate);
  if (!Number.isFinite(value) || value < 8) return BANDS.healthy;
  if (value >= 25) return BANDS.critical;
  if (value >= 15) return BANDS.high;
  return BANDS.watch;
}
