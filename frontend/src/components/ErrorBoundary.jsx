import { Component } from 'react';
import { isChunkLoadError, reloadOnceForNewRelease } from '../utils/chunkReload';

// A failure this soon after "Try again", with the same message, is the retry
// reproducing a cached failure rather than a new problem.
const RETRY_REPEAT_WINDOW_MS = 2_000;

// Catches render errors for the routed page.
//
// `resetKey` (the current pathname) clears the error when the user navigates,
// so one broken page no longer leaves every other tab showing the same error
// until a manual reload. A failed lazy chunk after a deploy reloads once to
// pick up the new release instead of showing an error at all.
export default class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null, staleRelease: false };
    this.retriedAt = 0;
    this.retriedMessage = null;
    this.retry = this.retry.bind(this);
  }

  static getDerivedStateFromError(error) {
    return {
      error: error?.message || String(error),
      staleRelease: isChunkLoadError(error),
    };
  }

  componentDidCatch(error, info) {
    console.error('Dashboard error:', error, info?.componentStack);
    if (isChunkLoadError(error)) {
      reloadOnceForNewRelease();
      return;
    }
    // React.lazy keeps a rejected import, so re-rendering after "Try again"
    // can only reproduce the same failure. If the retry fails the same way
    // straight away, reload the page so the import really runs again.
    const message = error?.message || String(error);
    if (this.retriedAt && Date.now() - this.retriedAt < RETRY_REPEAT_WINDOW_MS && message === this.retriedMessage) {
      this.retriedAt = 0;
      window.location.reload();
    }
  }

  componentDidUpdate(prevProps) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null, staleRelease: false });
    }
  }

  retry() {
    this.retriedAt = Date.now();
    this.retriedMessage = this.state.error;
    this.setState({ error: null, staleRelease: false });
  }

  render() {
    const { error, staleRelease } = this.state;
    if (!error) return this.props.children;

    if (staleRelease) {
      return (
        <div className="m-6 rounded-xl border border-primary/20 bg-primary-container p-6" role="status">
          <p className="font-semibold text-on-primary-container">A new version of ReconCentral is available</p>
          <p className="mt-1 text-sm text-on-primary-container/80">Reloading to load the latest release…</p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="mt-3 rounded-lg bg-primary px-3 py-1.5 text-sm font-semibold text-on-primary hover:bg-primary/90"
          >
            Reload now
          </button>
        </div>
      );
    }

    return (
      <div className="m-6 rounded-xl border border-rose-200 bg-rose-50 p-6" role="alert">
        <div className="flex items-start gap-3">
          <span className="material-symbols-outlined mt-0.5 shrink-0 text-[20px] text-rose-500" aria-hidden="true">error</span>
          <div>
            <p className="font-semibold text-rose-700">This page hit an error</p>
            <p className="mt-1 font-mono text-sm text-rose-600">{error}</p>
            <p className="mt-2 text-xs text-rose-700/80">Other pages still work. Pick one from the sidebar, or try this page again.</p>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={this.retry}
                className="rounded-lg bg-rose-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-rose-700 focus-visible:ring-2 focus-visible:ring-rose-400"
              >
                Try again
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="rounded-md text-sm text-rose-700 underline hover:no-underline focus-visible:ring-2 focus-visible:ring-rose-400"
              >
                Reload page
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }
}
