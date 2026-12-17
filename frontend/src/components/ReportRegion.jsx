import { useRef } from 'react';
import ReportError from './ReportError';

// The failed-report rule, for any useFetch result (report). A failed request shows
// ReportError with Retry, never an empty state or zeros. children(data) gets the report
// only for the current filters: data fetched for other filters (stale) becomes null, so
// the section shows its skeleton while the new selection loads, never the previous
// selection's figures. A failed refresh of the same filters keeps the verified report
// under the error (useFetch keeps its data). Error, skeleton and report share one
// focusable region so Retry keeps focus off <body>; empty:hidden keeps a report with no
// rows out of the page spacing.
export default function ReportRegion({ label, report, className = '', children }) {
  const regionRef = useRef(null);
  const data = report.stale ? null : report.data;
  return (
    <section ref={regionRef} tabIndex={-1} aria-label={label} className={`empty:hidden ${className}`}>
      {report.error && <ReportError msg={report.error} status={report.errorStatus} onRetry={report.refetch} focusRef={regionRef} className="mb-4" />}
      {(!report.error || data != null) && children(data)}
    </section>
  );
}
