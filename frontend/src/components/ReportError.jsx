// A report request failed. Shown in place of the report's cards so the rest of
// the page (header search, links) stays usable; Retry re-runs the request.
// Retry swaps this box for the loading skeleton, which removes the focused
// button, so focus first moves to focusRef (a report heading or region with
// tabIndex={-1} that stays mounted) instead of dropping to <body>.
// status is useFetch's errorStatus: only a network failure (0) or a server
// error (5xx) gets the connectivity hint; a 401/403/4xx shows its own message.
export default function ReportError({ msg, status, onRetry, focusRef, className = '' }) {
  const connectivity = status === 0 || status >= 500;
  const retry = () => {
    focusRef?.current?.focus();
    onRetry();
  };
  return (
    <div role="alert" className={`rounded-xl border border-rose-200 bg-rose-50 p-4 ${className}`}>
      <p className="text-rose-700 font-semibold mb-1">Could not load this report.</p>
      {msg && <p className="text-rose-700 text-sm font-mono break-words">{msg}</p>}
      {connectivity && <p className="text-rose-700 text-xs mt-2">Check your connection, then make sure the backend is running and the Hostinger PostgreSQL database is reachable.</p>}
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
