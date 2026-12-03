// A report request failed. Shown in place of the report's cards so the rest of
// the page (header search, links) stays usable; Retry re-runs the request.
// Retry swaps this box for the loading skeleton, which removes the focused
// button, so focus first moves to focusRef (a report heading or region with
// tabIndex={-1} that stays mounted) instead of dropping to <body>.
export default function ReportError({ msg, onRetry, focusRef, className = '' }) {
  const retry = () => {
    focusRef?.current?.focus();
    onRetry();
  };
  return (
    <div role="alert" className={`rounded-xl border border-rose-200 bg-rose-50 p-4 ${className}`}>
      <p className="text-rose-700 font-semibold mb-1">Failed to load data</p>
      {msg && <p className="text-rose-700 text-sm font-mono break-words">{msg}</p>}
      <p className="text-rose-700 text-xs mt-2">Make sure the backend is running and the Hostinger PostgreSQL database is reachable.</p>
      {onRetry && (
        <button
          type="button"
          onClick={retry}
          className="mt-3 rounded-lg bg-rose-700 px-3 py-1.5 text-sm font-semibold text-white hover:bg-rose-800 focus-visible:ring-2 focus-visible:ring-rose-400"
        >
          Retry
        </button>
      )}
    </div>
  );
}
