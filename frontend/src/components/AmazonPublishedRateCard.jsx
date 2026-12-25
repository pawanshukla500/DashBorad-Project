import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { fetchAmazonPublishedRateCard, loadAmazonPublishedRateCard } from '../api/client';
import ReportError from './ReportError';

const LEVEL_LABELS = { basic: 'Basic', standard: 'Standard', premium: 'Premium or Advanced' };
const NETWORK_LABELS = { ixd: 'IXD (one flat rate)', fc: 'Fulfilment centre (Regional or National rate)' };
const count = value => Number(value || 0).toLocaleString('en-IN');

// Loads Amazon.in's public fees as expected-fee rules. The seller confirms which
// Amazon fee category each product category is billed under; nothing is assumed.
export default function AmazonPublishedRateCard({ sellerAccount, isAdmin, onLoaded }) {
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);
  const [stepLevel, setStepLevel] = useState('');
  const [mapping, setMapping] = useState({});
  const [fbaNetwork, setFbaNetwork] = useState('ixd');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const headingRef = useRef(null);
  // A late answer for the previous account must not fill the form for this one.
  const accountRef = useRef(sellerAccount);
  accountRef.current = sellerAccount;

  const load = () => {
    const account = sellerAccount;
    setError(null);
    fetchAmazonPublishedRateCard(account)
      .then(result => {
        if (account !== accountRef.current) return;
        setStatus(result);
        setStepLevel(result.stepLevel || 'standard');
        setFbaNetwork(result.fbaNetwork || 'ixd');
        setMapping(Object.fromEntries(result.categories.map(row => [row.category, row.loaded || row.suggested || ''])));
      })
      .catch(failure => { if (account === accountRef.current) setError(failure); });
  };

  useEffect(() => {
    setStatus(null);
    setMessage('');
    load();
  }, [sellerAccount]);

  const mappedCount = Object.values(mapping).filter(Boolean).length;

  const submit = async event => {
    event.preventDefault();
    if (status.loadedRules && !window.confirm(`Replace the ${status.loadedRules} rules loaded earlier? Rules you added or edited stay.`)) return;
    const account = sellerAccount;
    setBusy(true);
    setMessage('');
    try {
      const result = await loadAmazonPublishedRateCard({ seller_account: account, step_level: stepLevel, fba_network: fbaNetwork, category_map: mapping });
      if (account !== accountRef.current) return;
      setMessage(`Loaded ${result.loaded} rules.`);
      load();
      onLoaded?.();
    } catch (failure) {
      if (account === accountRef.current) setMessage(failure?.response?.data?.error || 'The rate card was not loaded.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="amazon-published-card" className="rounded-2xl border border-border bg-surface p-4 sm:p-6">
      <h2 id="amazon-published-card" ref={headingRef} tabIndex={-1} className="text-base font-semibold text-ink">Amazon.in published rate card</h2>
      {error && <ReportError msg={error?.response?.data?.error || error.message} status={error?.response?.status ?? 0} onRetry={load} focusRef={headingRef} className="mt-3" />}
      {!error && !status && <p className="mt-3 text-sm text-secondary">Loading…</p>}
      {status && (
        <>
          <p className="mt-1 text-xs text-secondary">
            Fashion fees from <a className="font-medium text-primary underline" href={status.source.url} target="_blank" rel="noreferrer">sell.amazon.in<span className="sr-only"> (opens in a new tab)</span></a>,
            captured {status.source.capturedOn}, effective from {status.source.effectiveFrom} (closing fees revised {status.source.closingRevisedOn}). Amounts are before 18% GST.
          </p>
          <p className="mt-2 text-xs text-ink">
            <span className="font-semibold">Waiver:</span> the referral fee is 0% on items up to ₹1,000. A referral fee charged on such an order shows as overcharged in Payment Check.
            Dated event waivers are under Event waivers.
          </p>
          <p className="mt-1 text-xs text-ink">
            <span className="font-semibold">Refunds:</span> Amazon returns the referral fee and keeps closing, weight handling, pick and pack and technology fees, plus a{' '}
            <a className="font-medium text-primary underline" href={status.source.refundFeeUrl} target="_blank" rel="noreferrer">refund fee<span className="sr-only"> (opens Seller Central in a new tab)</span></a> set by STEP level and item price.
          </p>

          {status.unlinked.skus > 0 && (
            <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
              {count(status.unlinked.skus)} Amazon MSKUs ({count(status.unlinked.orders)} order lines) are not linked to a master SKU, so their category and weight may be wrong.{' '}
              <Link className="font-semibold underline" to="/profit-analysis?queue=unmerged&portal=amazon">Link them</Link>
            </p>
          )}

          {!isAdmin && <p className="mt-3 text-xs text-secondary">{status.loadedRules ? `${status.loadedRules} published rules are loaded.` : 'The published card is not loaded.'} Only an admin can load it.</p>}

          {isAdmin && !status.categories.length && <p className="mt-3 text-xs text-secondary">No Amazon orders for this seller account yet.</p>}

          {isAdmin && status.categories.length > 0 && (
            <form onSubmit={submit} className="mt-4 space-y-3">
              <label className="flex flex-col gap-1 text-xs font-medium text-ink sm:w-64">
                Your Amazon STEP level (sets weight handling and refund fee)
                <select required value={stepLevel} onChange={e => setStepLevel(e.target.value)} className="input bg-surface">
                  <option value="">Choose a level</option>
                  {status.stepLevels.map(level => <option key={level} value={level}>{LEVEL_LABELS[level]}</option>)}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-xs font-medium text-ink sm:w-80">
                FBA weight handling
                <select value={fbaNetwork} onChange={e => setFbaNetwork(e.target.value)} className="input bg-surface">
                  {Object.entries(NETWORK_LABELS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                </select>
                <span className="font-normal text-secondary">Seller Flex orders always use the Seller Flex rate.</span>
              </label>
              <div role="region" aria-label="Product category mapping" tabIndex={0} className="max-h-72 overflow-auto rounded-xl border border-border">
                <table className="w-full text-xs">
                  <thead className="sticky top-0 bg-surface-container-low text-left text-secondary">
                    <tr className="[&>th]:px-3 [&>th]:py-2 [&>th]:font-medium">
                      <th>Your product category</th>
                      <th className="text-right">Order lines</th>
                      <th>Amazon fee category</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {status.categories.map(row => (
                      <tr key={row.category} className="[&>td]:px-3 [&>td]:py-2">
                        <td className="text-ink">{row.category}</td>
                        <td className="text-right tabular-nums text-secondary">{count(row.orders)}</td>
                        <td>
                          <select aria-label={`Amazon fee category for ${row.category}`} value={mapping[row.category] || ''}
                            onChange={e => setMapping(current => ({ ...current, [row.category]: e.target.value }))} className="input w-full bg-surface">
                            <option value="">Leave unpriced</option>
                            {status.feeCategories.map(name => <option key={name} value={name}>{name}</option>)}
                          </select>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <button type="submit" disabled={busy || !mappedCount} aria-busy={busy} aria-describedby="amazon-card-status"
                  className="rounded-full bg-primary px-4 py-2 text-xs font-medium text-on-primary hover:bg-indigo-dark disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:ring-offset-2">
                  {busy ? 'Loading…' : status.loadedRules ? 'Reload rate card' : 'Load rate card'}
                </button>
                <p id="amazon-card-status" role="status" className="text-xs text-secondary">{mappedCount ? message : 'Map at least one product category to load the card.'}</p>
              </div>
            </form>
          )}
        </>
      )}
    </section>
  );
}
