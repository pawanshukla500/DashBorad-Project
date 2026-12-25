import { useEffect, useRef, useState } from 'react';
import { deleteAmazonFeeWaiver, fetchAmazonFeeWaivers, importAmazonFeeWaivers } from '../api/client';
import ReportError from './ReportError';
import { waiverPays } from '../utils/format';

const FEES = { commission: 'Referral fee', fba_weight_handling: 'Weight handling' };
const rupees = value => `₹${Number(value).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const day = value => new Date(`${String(value).slice(0, 10)}T00:00:00`).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });

function priceRange({ price_min: min, price_max: max }) {
  const from = Number(min);
  // A lower bound of 1000.01 means "above 1,000"; a whole number is itself included.
  const lower = from % 1 ? `Above ${rupees(Math.floor(from))}` : `From ${rupees(from)}`;
  if (Number(max) >= 999999999) return lower;
  return from ? `${lower} up to ${rupees(max)}` : `Up to ${rupees(max)}`;
}

// Waivers come only from Amazon's "IMPORTANT: Event Waiver" e-mails, pasted here by an admin.
export default function AmazonFeeWaivers({ sellerAccount, isAdmin }) {
  const [waivers, setWaivers] = useState(null);
  const [error, setError] = useState(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState({ message: '', rejected: [] });
  const headingRef = useRef(null);
  // A late answer for the previous account must not fill the table for this one.
  const accountRef = useRef(sellerAccount);
  accountRef.current = sellerAccount;

  const load = () => {
    const account = sellerAccount;
    setError(null);
    fetchAmazonFeeWaivers(account)
      .then(response => { if (account === accountRef.current) setWaivers(response.waivers); })
      .catch(failure => { if (account === accountRef.current) setError(failure); });
  };

  useEffect(() => {
    setWaivers(null);
    setResult({ message: '', rejected: [] });
    setText(''); // e-mail text typed for one account must not be saved under another
    load();
  }, [sellerAccount]);

  const submit = async event => {
    event.preventDefault();
    const account = sellerAccount;
    setBusy(true);
    setResult({ message: '', rejected: [] });
    try {
      const response = await importAmazonFeeWaivers({ seller_account: account, text });
      if (account !== accountRef.current) return;
      setResult({
        message: response.found ? `Read ${response.found} waiver rows, ${response.added} new.` : 'No waiver rows were found in that text.',
        rejected: response.rejected,
      });
      if (response.found && !response.rejected.length) {
        headingRef.current?.focus(); // clearing the text disables the focused button
        setText('');
      }
      load();
    } catch (failure) {
      if (account === accountRef.current) setResult({ message: failure?.response?.data?.error || 'The waivers were not saved.', rejected: [] });
    } finally {
      setBusy(false);
    }
  };

  const remove = async waiver => {
    if (!window.confirm(`Remove the ${FEES[waiver.fee_code]} waiver from ${day(waiver.start_date)} to ${day(waiver.end_date)}?`)) return;
    try {
      await deleteAmazonFeeWaiver(waiver.id);
      headingRef.current?.focus(); // the focused row is about to go
      load();
    } catch (failure) {
      setResult({ message: failure?.response?.data?.error || 'The waiver was not removed.', rejected: [] });
    }
  };

  return (
    <section aria-labelledby="amazon-fee-waivers" className="rounded-2xl border border-border bg-surface p-4 sm:p-6">
      <h2 id="amazon-fee-waivers" ref={headingRef} tabIndex={-1} className="text-base font-semibold text-ink">Event waivers</h2>
      <p className="mt-1 text-xs text-secondary">
        From the “IMPORTANT: Event Waiver” e-mails of IN-Seller-Promotions@amazon.com, matched on order date. Payment Check applies the biggest waiver when dates overlap,
        none where no e-mail covers the date, and none on exchange orders.
      </p>

      {isAdmin && (
        <form onSubmit={submit} className="mt-4 space-y-2">
          <label className="flex flex-col gap-1 text-xs font-medium text-ink">
            Paste one or more waiver e-mails, including their tables
            <textarea required rows={6} maxLength={500000} value={text} onChange={e => setText(e.target.value)} className="input w-full bg-surface font-normal" />
          </label>
          <div className="flex flex-wrap items-center gap-3">
            <button type="submit" disabled={busy || !text.trim()} aria-busy={busy}
              className="rounded-full bg-primary px-4 py-2 text-xs font-medium text-on-primary hover:bg-indigo-dark disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:ring-offset-2">
              {busy ? 'Adding…' : 'Add waivers'}
            </button>
            <p role="status" className="text-xs text-secondary">{result.message}</p>
          </div>
          {result.rejected.length > 0 && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
              <p className="font-semibold">{result.rejected.length} rows were not added. Check them against the e-mail:</p>
              <ul className="mt-1 list-disc pl-4">
                {result.rejected.map(item => <li key={`${item.row}|${item.reason}`}>{item.row}: {item.reason}</li>)}
              </ul>
            </div>
          )}
        </form>
      )}

      {error && <ReportError msg={error?.response?.data?.error || error.message} status={error?.response?.status ?? 0} onRetry={load} focusRef={headingRef} className="mt-3" />}
      {!error && !waivers && <p className="mt-3 text-sm text-secondary">Loading…</p>}
      {!error && waivers && !waivers.length && <p className="mt-3 text-sm text-secondary">No waivers added for this seller account, so Payment Check expects the full rate.</p>}
      {!error && waivers?.length > 0 && (
        <div role="region" aria-label="Saved waivers" tabIndex={0} className="mt-4 max-h-[28rem] overflow-auto rounded-xl border border-border">
          <table className="w-full min-w-[720px] text-xs tabular-nums">
            <thead className="sticky top-0 bg-surface-container-low text-left text-secondary">
              <tr className="[&>th]:px-3 [&>th]:py-2 [&>th]:font-medium">
                <th>Order dates</th><th>Fee</th><th>Amazon fee category</th><th>Item price</th><th className="text-right">You pay</th>
                {isAdmin && <th><span className="sr-only">Actions</span></th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {waivers.map(waiver => (
                <tr key={waiver.id} className="[&>td]:px-3 [&>td]:py-2">
                  <td className="whitespace-nowrap text-ink">{day(waiver.start_date)} to {day(waiver.end_date)}</td>
                  <td className="text-ink">{FEES[waiver.fee_code] || waiver.fee_code}</td>
                  <td className="text-secondary">{waiver.fee_category}</td>
                  <td className="whitespace-nowrap text-secondary">{priceRange(waiver)}</td>
                  <td className="whitespace-nowrap text-right font-semibold text-ink">{waiverPays(waiver.fee_code, waiver.rate)}</td>
                  {isAdmin && <td className="text-right"><button type="button" onClick={() => remove(waiver)} className="rounded-md px-2 py-1 font-medium text-primary underline hover:bg-surface-container-low focus-visible:ring-2 focus-visible:ring-primary/40" aria-label={`Remove ${FEES[waiver.fee_code]} waiver for ${waiver.fee_category} from ${day(waiver.start_date)}`}>Remove</button></td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
