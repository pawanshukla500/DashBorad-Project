import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { fetchAgentAlerts } from '../api/client';
import { ACCOUNT_LABELS } from '../utils/desktopAgent';

const CHECK_INTERVAL_MS = 60_000;

/** A marketplace account the desktop agent cannot sync until someone signs in on that PC. */
export default function AgentSignInBanner({ canOpen }) {
  const [accounts, setAccounts] = useState([]);

  useEffect(() => {
    let cancelled = false;
    // A failed check keeps the last answer: ServiceStatusBanner already reports an outage.
    const check = () => fetchAgentAlerts()
      .then(data => { if (!cancelled) setAccounts(data?.signInRequired || []); })
      .catch(() => {});
    check();
    const timer = window.setInterval(check, CHECK_INTERVAL_MS);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, []);

  if (!accounts.length) return null;
  const names = accounts.map(item => `${ACCOUNT_LABELS[item.account] || item.account} (on ${item.worker})`).join(', ');

  return (
    <div role="alert" className="flex shrink-0 flex-wrap items-center gap-3 border-b border-amber-300 bg-amber-50 px-4 py-2.5 text-amber-950 md:px-6">
      <span className="material-symbols-outlined shrink-0 text-[20px]" aria-hidden="true">key_off</span>
      <p className="min-w-0 flex-1 text-sm">
        <span className="font-semibold">Marketplace sign-in needed.</span>{' '}
        Syncing is paused for {names} until you sign in from the desktop app. Missed dates are recovered afterwards.
      </p>
      {canOpen && (
        <Link to="/desktop-agent" className="shrink-0 rounded-md border border-amber-400 bg-white px-3 py-1.5 text-xs font-semibold text-amber-900 hover:bg-amber-100">
          View desktop agent
        </Link>
      )}
    </div>
  );
}
