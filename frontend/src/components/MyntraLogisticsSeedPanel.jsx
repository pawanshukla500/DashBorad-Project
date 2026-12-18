import { useEffect, useRef, useState } from 'react';
import { seedMyntraLogisticsText } from '../api/client';

const SELLER_IDS = { myntra_vb: '10708', myntra_ej: '45833' };
const errorText = error => error?.response?.data?.error || error?.message || 'Request failed';

const fieldClass = 'w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-ink placeholder:text-outline focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/40 transition-colors';
const labelClass = 'mb-1 block text-xs font-medium text-ink';
const secondaryBtn = 'inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-secondary transition-colors hover:border-primary/40 hover:text-primary disabled:opacity-50';
const primaryBtn = 'whitespace-nowrap rounded-lg bg-primary px-4 py-1.5 text-xs font-medium text-on-primary shadow-sm transition-colors hover:bg-primary/90 disabled:opacity-50';

/**
 * Seed one signed-in Myntra portal capture (pasted text) into
 * rc_myntra_logistics_fee. The flow is preview-first: a dry run shows the
 * normalized rows and skipped unlisted cells, and seeding needs an explicit
 * confirm. The server re-verifies the seller ID and refuses partial
 * extractions before writing anything.
 */
export default function MyntraLogisticsSeedPanel({ initialAccount = 'myntra_vb' }) {
  const [account, setAccount] = useState(SELLER_IDS[initialAccount] ? initialAccount : 'myntra_vb');
  const [sellerId, setSellerId] = useState(SELLER_IDS[initialAccount] || SELLER_IDS.myntra_vb);
  const [effectiveFrom, setEffectiveFrom] = useState('');
  const [effectiveTo, setEffectiveTo] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [preview, setPreview] = useState(null);
  const [done, setDone] = useState(null);
  const [confirming, setConfirming] = useState(false);
  const confirmRef = useRef(null);

  // The page switches VB/EJ without remounting this panel; follow its
  // account and drop any evidence gathered for the previous one.
  const [prevInitialAccount, setPrevInitialAccount] = useState(initialAccount);
  if (initialAccount !== prevInitialAccount) {
    setPrevInitialAccount(initialAccount);
    if (SELLER_IDS[initialAccount]) {
      setAccount(initialAccount);
      setSellerId(SELLER_IDS[initialAccount]);
      setPreview(null);
      setDone(null);
      setConfirming(false);
      setError('');
    }
  }

  // Latest-form mirror for in-flight guards: a preview/seed response is
  // applied only when the form still matches what was sent. The page can
  // switch VB/EJ mid-flight (render-phase reset above), and a late VB
  // preview must never land under EJ.
  const formRef = useRef(null);
  formRef.current = { account, sellerId, effectiveFrom, effectiveTo, text };
  const matchesSent = (sent) => {
    const cur = formRef.current;
    return Boolean(cur)
      && cur.account === sent.account
      && cur.sellerId === sent.sellerId
      && cur.effectiveFrom === sent.effectiveFrom
      && cur.effectiveTo === sent.effectiveTo
      && cur.text === sent.text;
  };

  // The Seed button unmounts when the confirm step appears; move focus to
  // Confirm seed so keyboard users are not dropped on the page body.
  useEffect(() => {
    if (confirming) confirmRef.current?.focus();
  }, [confirming]);

  const touch = (apply) => (...args) => {
    apply(...args);
    setPreview(null);
    setDone(null);
    setConfirming(false);
    setError('');
  };
  const setAccountTouched = touch((value) => { setAccount(value); setSellerId(SELLER_IDS[value] || ''); });

  const payload = (dryRun) => ({
    text,
    sellerAccount: account,
    verifiedSellerId: sellerId.trim(),
    effectiveFrom,
    effectiveTo: effectiveTo || null,
    sourceTitle: 'Logistics & Other Charges Rate Card',
    dryRun,
  });

  const validate = () => {
    if (!text.trim()) return 'Paste the captured card text first.';
    if (!effectiveFrom) return 'Enter the effective-from date printed on the card.';
    if (!sellerId.trim()) return 'Enter the seller ID shown in the signed-in portal.';
    return '';
  };

  const runPreview = async () => {
    const problem = validate();
    if (problem) { setError(problem); return; }
    setBusy('preview');
    setError('');
    setDone(null);
    setConfirming(false);
    const sent = { account, sellerId, effectiveFrom, effectiveTo, text };
    try {
      const result = await seedMyntraLogisticsText(payload(true));
      if (matchesSent(sent)) setPreview(result);
    } catch (err) {
      setPreview(null);
      setError(errorText(err));
    } finally {
      setBusy('');
    }
  };

  const runSeed = async () => {
    setBusy('seed');
    setError('');
    const sent = { account, sellerId, effectiveFrom, effectiveTo, text };
    try {
      const result = await seedMyntraLogisticsText(payload(false));
      if (matchesSent(sent)) setDone(result);
      setPreview(null);
      setConfirming(false);
    } catch (err) {
      setError(errorText(err));
      setConfirming(false);
    } finally {
      setBusy('');
    }
  };

  return (
    <section className="overflow-hidden rounded-xl border border-border/80 bg-surface shadow-sm" aria-labelledby="myntra-logistics-seed-title">
      <div className="border-b border-border/80 px-5 py-4">
        <h2 id="myntra-logistics-seed-title" className="text-sm font-semibold text-ink">Seed Myntra logistics card</h2>
        <p className="text-xs text-secondary">
          Paste a signed-in portal capture with Reverse, Forward and Pick &amp; Pack sections. Preview first — seeding is
          append-only and rejects periods the database already covers.
        </p>
      </div>
      {/* Disabled while a request is in flight, so no edit can race the
          preview/seed it belongs to (touch clears stale previews). */}
      <fieldset disabled={Boolean(busy)} className="min-w-0 space-y-4 px-5 py-4">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <label htmlFor="myntra-seed-account" className={labelClass}>Seller account</label>
            <select id="myntra-seed-account" className={fieldClass} disabled={Boolean(busy)} value={account} onChange={e => setAccountTouched(e.target.value)}>
              <option value="myntra_vb">Myntra VB</option>
              <option value="myntra_ej">Myntra EJ</option>
            </select>
          </div>
          <div>
            <label htmlFor="myntra-seed-seller-id" className={labelClass}>Seller ID shown in portal</label>
            <input id="myntra-seed-seller-id" className={fieldClass} disabled={Boolean(busy)} value={sellerId} onChange={e => touch(setSellerId)(e.target.value)} inputMode="numeric" />
          </div>
          <div>
            <label htmlFor="myntra-seed-from" className={labelClass}>Effective from</label>
            <input id="myntra-seed-from" type="date" className={fieldClass} disabled={Boolean(busy)} value={effectiveFrom} onChange={e => touch(setEffectiveFrom)(e.target.value)} />
          </div>
          <div>
            <label htmlFor="myntra-seed-to" className={labelClass}>Effective to (optional)</label>
            <input id="myntra-seed-to" type="date" className={fieldClass} disabled={Boolean(busy)} value={effectiveTo} onChange={e => touch(setEffectiveTo)(e.target.value)} />
          </div>
        </div>
        <div>
          <label htmlFor="myntra-seed-text" className={labelClass}>Captured card text</label>
          <textarea
            id="myntra-seed-text"
            disabled={Boolean(busy)}
            className={`${fieldClass} font-mono`}
            rows={8}
            value={text}
            onChange={e => touch(setText)(e.target.value)}
            placeholder={'Reverse Logistics\nLevel 1 106 127 182\nPick & Pack\nLevel 1 17'}
          />
        </div>
        {error && <p role="alert" className="text-xs text-primary">{error}</p>}
        {preview && (
          <div role="status" className="space-y-2">
            <p className="text-xs text-ink">
              <span className="font-medium">{preview.rows} rows ready</span> to seed for {preview.sellerAccount} from {effectiveFrom}.
            </p>
            {preview.skipped?.length > 0 && (
              <p className="text-xs text-secondary">
                Not seeded (not listed): {preview.skipped.map(s => `${s.levelLabel} · zone ${s.zone ?? '—'} · not listed`).join('; ')}
              </p>
            )}
            {preview.sample?.length > 0 && (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="text-secondary">
                    <tr>
                      <th scope="col" className="py-1 pr-4 font-medium">Fee</th>
                      <th scope="col" className="py-1 pr-4 font-medium">Level</th>
                      <th scope="col" className="py-1 pr-4 font-medium">Zone</th>
                      <th scope="col" className="py-1 font-medium">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.sample.map((row, index) => (
                      <tr key={`${row.feeFamily}-${row.levelLabel}-${row.zone ?? ''}-${index}`} className="border-t border-border/60">
                        <td className="py-1 pr-4 text-ink">{row.feeFamily}</td>
                        <td className="py-1 pr-4 text-secondary">{row.levelLabel}</td>
                        <td className="py-1 pr-4 text-secondary">{row.zone ?? '—'}</td>
                        <td className="whitespace-nowrap py-1 text-secondary tabular-nums">₹{row.amount}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
        {done && (
          <p role="status" className="text-xs text-ink">
            Inserted {done.inserted} rows for {done.sellerAccount}
            {done.skipped?.length ? `; ${done.skipped.length} unlisted cell(s) skipped` : ''}.
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={secondaryBtn} disabled={Boolean(busy)} onClick={runPreview}>
            {busy === 'preview' ? 'Previewing…' : 'Preview rows'}
          </button>
          {!confirming && (
            <button type="button" className={primaryBtn} disabled={!preview || Boolean(busy)} onClick={() => setConfirming(true)}>
              Seed card
            </button>
          )}
          {confirming && (
            <>
              <span className="text-xs text-ink">Seed {preview?.rows ?? 0} rows for {account} from {effectiveFrom}?</span>
              <button type="button" ref={confirmRef} className={primaryBtn} disabled={!preview || Boolean(busy)} onClick={runSeed}>
                {busy === 'seed' ? 'Seeding…' : 'Confirm seed'}
              </button>
              <button type="button" className={secondaryBtn} disabled={Boolean(busy)} onClick={() => setConfirming(false)}>
                Cancel
              </button>
            </>
          )}
        </div>
      </fieldset>
    </section>
  );
}
