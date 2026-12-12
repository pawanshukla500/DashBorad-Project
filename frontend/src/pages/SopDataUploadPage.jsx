import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import PageHeader from '../components/PageHeader';
import { FLIPKART_UPLOAD_SOP, SOP_UI_STRINGS } from '../data/flipkartUploadSop';
import { uploadHref } from '../utils/uploadLinks';
import ordersShot from '../assets/sop/flipkart-upload-orders.png';
import returnsShot from '../assets/sop/flipkart-upload-returns.png';
import paymentShot from '../assets/sop/flipkart-upload-payment.png';
import centreShot from '../assets/sop/portal/seller-hub-report-centre.png';
import taxShot from '../assets/sop/portal/seller-hub-tax-tab.png';
import dateformShot from '../assets/sop/portal/seller-hub-request-dateform.png';
import fulfilmentShot from '../assets/sop/portal/seller-hub-fulfilment-tab.png';
import paymentTabShot from '../assets/sop/portal/seller-hub-payment-tab.png';

// Marketplace-wise data-upload SOPs. Flipkart is built in full; add each next
// marketplace as its own SOP object (same shape as FLIPKART_UPLOAD_SOP) and a
// screenshot set under src/assets/sop/. Portal (Seller Hub) screenshots keyed
// by flow render above the ReconCentral upload screenshot.
const SOP_MARKETPLACES = [FLIPKART_UPLOAD_SOP];
const PORTAL_SHOTS = {
  orders: [
    { src: centreShot, alt: 'Flipkart Seller Hub Report Center list with requested reports and Download links', caption: 'Seller Hub → Reports → Report Center: requested reports list; use Download when the report is Generated.', captionHi: 'Seller Hub → Reports → Report Center: requested reports की list; report Generated होने पर Download दबाएँ।' },
    { src: taxShot, alt: 'Request New Report drawer on the Tax Reports tab showing the Sales Report item', caption: 'Request New Report → Tax Reports → Sales Report → REQUEST REPORT.', captionHi: 'Request New Report → Tax Reports → Sales Report में REQUEST REPORT दबाएँ।' },
    { src: dateformShot, alt: 'Sales Report request form with One Time Request and Select Date Range fields', caption: 'Sales Report → One Time Request → Select Date Range → SUBMIT.', captionHi: 'Sales Report → One Time Request → Select Date Range चुनकर SUBMIT दबाएँ।' },
  ],
  returns: [
    { src: centreShot, alt: 'Flipkart Seller Hub Report Center list with requested reports and Download links', caption: 'Seller Hub → Reports → Report Center: requested reports list; use Download when the report is Generated.', captionHi: 'Seller Hub → Reports → Report Center: requested reports की list; report Generated होने पर Download दबाएँ।' },
    { src: fulfilmentShot, alt: 'Request New Report drawer on the Fulfilment Reports tab showing the Returns item', caption: 'Request New Report → Fulfilment Reports → Returns → REQUEST REPORT.', captionHi: 'Request New Report → Fulfilment Reports → Returns में REQUEST REPORT दबाएँ।' },
  ],
  payment: [
    { src: centreShot, alt: 'Flipkart Seller Hub Report Center list with requested reports and Download links', caption: 'Seller Hub → Reports → Report Center: requested reports list; use Download when the report is Generated.', captionHi: 'Seller Hub → Reports → Report Center: requested reports की list; report Generated होने पर Download दबाएँ।' },
    { src: paymentTabShot, alt: 'Request New Report drawer on the Payment Reports tab showing the Settled Transactions item', caption: 'Request New Report → Payment Reports → Settled Transactions → REQUEST REPORT.', captionHi: 'Request New Report → Payment Reports → Settled Transactions में REQUEST REPORT दबाएँ।' },
  ],
};
const SCREENSHOTS = {
  orders: { src: ordersShot, alt: 'ReconCentral Uploads screen with Flipkart and Sales / Orders selected' },
  returns: { src: returnsShot, alt: 'ReconCentral Uploads screen with Flipkart and Returns selected' },
  payment: { src: paymentShot, alt: 'ReconCentral Uploads screen with Flipkart and FK Settlement Report selected' },
};
const TOOL_STYLES = {
  'Flipkart Website': 'bg-surface-container text-ink',
  ReconCentral: 'bg-primary-container text-on-primary-container',
  Excel: 'bg-surface-container-high text-ink',
};
const LANG_KEY = 'sop-lang';

function initialLang() {
  try {
    return localStorage.getItem(LANG_KEY) === 'hi' ? 'hi' : 'en';
  } catch {
    return 'en';
  }
}

export default function SopDataUploadPage() {
  const [lang, setLang] = useState(initialLang);
  const [marketplaceKey, setMarketplaceKey] = useState(SOP_MARKETPLACES[0].marketplace);
  const sop = SOP_MARKETPLACES.find(m => m.marketplace === marketplaceKey) || SOP_MARKETPLACES[0];
  const [searchParams] = useSearchParams();
  const initialFlow = sop.flows.find(f => f.key === searchParams.get('flow'))?.key || sop.flows[0].key;
  const [flowKey, setFlowKey] = useState(initialFlow);
  const flow = sop.flows.find(f => f.key === flowKey) || sop.flows[0];
  const [shotLoaded, setShotLoaded] = useState(false);
  const [query, setQuery] = useState('');
  const shot = SCREENSHOTS[flow.key];
  const href = uploadHref(sop.marketplace, '', flow.dataset);

  useEffect(() => {
    try { localStorage.setItem(LANG_KEY, lang); } catch { /* private mode */ }
  }, [lang]);

  useEffect(() => { setShotLoaded(false); }, [flowKey, lang]);

  const t = key => SOP_UI_STRINGS[lang]?.[key] ?? key;
  const flowLabel = f => (lang === 'hi' && f.labelHi ? f.labelHi : f.label);
  const portalPath = lang === 'hi' && flow.portalPathHi ? flow.portalPathHi : flow.portalPath;
  const stepText = s => (lang === 'hi' ? s.hi?.step || s.step : s.step);
  const noteText = s => (lang === 'hi' ? s.hi?.note || s.note || '' : s.note || '');
  const extraText = s => (lang === 'hi' ? s.hi?.extra || s.extra || '' : s.extra || '');
  const detailText = s => (lang === 'hi' ? s.hi?.detail || s.detail || '' : s.detail || '');
  const watchOutText = s => (lang === 'hi' ? s.hi?.watchOut || s.watchOut || '' : s.watchOut || '');
  const q = query.trim().toLowerCase();
  const indexedSteps = flow.steps.map((s, i) => ({ s, i }));
  const visibleSteps = q
    ? indexedSteps.filter(({ s }) => [s.step, s.detail, s.watchOut, s.note, s.extra, s.hi?.step, s.hi?.detail, s.hi?.watchOut, s.hi?.note, s.hi?.extra]
        .filter(Boolean).join(' ').toLowerCase().includes(q))
    : indexedSteps;

  const langBtn = code => (
    <button
      key={code}
      type="button"
      onClick={() => setLang(code)}
      aria-pressed={lang === code}
      className={`min-h-10 px-3 py-1.5 rounded-lg text-xs font-semibold transition-[transform,background-color,color] duration-150 active:scale-[0.97] ${
        lang === code ? 'bg-primary text-on-primary' : 'bg-surface-container text-secondary hover:text-ink'
      }`}
    >
      {code === 'hi' ? 'हिंदी' : 'English'}
    </button>
  );

  return (
    <div className="space-y-4">
      <PageHeader title={t('Data Upload SOP')} subtitle={t('Marketplace-wise, step-by-step SOPs for order, return and payment data uploads.')}>
        <div className="flex flex-wrap items-center gap-1.5">
          <input
            type="search"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder={t('Search steps…')}
            aria-label={t('Search steps…')}
            className="min-h-10 w-44 max-w-full px-3 py-1.5 text-xs rounded-lg border border-border bg-surface text-ink placeholder:text-outline focus:ring-2 focus:ring-primary/40 focus:border-primary focus:outline-none transition-colors"
          />
          <button
            type="button"
            onClick={() => window.print()}
            className="min-h-10 px-3 py-1.5 rounded-lg border border-border bg-surface text-xs font-semibold text-secondary hover:text-ink transition-[transform,background-color,color] duration-150 active:scale-[0.97]"
          >
            {t('Print / PDF')}
          </button>
          <div className="flex items-center gap-1.5" role="group" aria-label={lang === 'hi' ? 'भाषा चुनें' : 'Choose language'}>
            {langBtn('en')}
            {langBtn('hi')}
          </div>
        </div>
      </PageHeader>

      <section
        aria-label={t('Data Upload SOP — Marketplace wise')}
        className="sop-print-area border border-border rounded-2xl bg-surface p-4 md:p-5 shadow-sm"
      >
        <div className="flex flex-wrap items-center gap-2">
          <div>
            <h2 className="font-display text-headline-md font-semibold text-ink [text-wrap:balance]">
              {t('Data Upload SOP — Marketplace wise')}
            </h2>
            {sop.lastUpdated && (
              <p className="text-xs text-outline mt-0.5">
                {t('Last updated:')} {sop.lastUpdated}
              </p>
            )}
          </div>
          <span className="ml-auto flex flex-wrap gap-1.5 print:hidden" role="group" aria-label="Marketplace">
            {SOP_MARKETPLACES.map(m => (
              <button
                key={m.marketplace}
                type="button"
                onClick={() => { setMarketplaceKey(m.marketplace); setFlowKey(m.flows[0].key); }}
                aria-pressed={m.marketplace === sop.marketplace}
                className={`min-h-10 px-3 py-1.5 rounded-lg text-xs font-semibold transition-[transform,background-color,color] duration-150 active:scale-[0.97] ${
                  m.marketplace === sop.marketplace
                    ? 'bg-primary text-on-primary'
                    : 'bg-surface-container text-secondary hover:text-ink'
                }`}
              >
                {m.label}
              </button>
            ))}
          </span>
        </div>

        <div className="flex flex-wrap gap-1.5 mt-4 print:hidden" role="tablist" aria-label={`${sop.label} upload flows`}>
          {sop.flows.map(f => (
            <button
              key={f.key}
              type="button"
              role="tab"
              aria-selected={f.key === flow.key}
              onClick={() => setFlowKey(f.key)}
              className={`min-h-10 px-3 py-1.5 rounded-lg text-xs font-semibold transition-[transform,background-color,color] duration-150 active:scale-[0.97] ${
                f.key === flow.key
                  ? 'bg-primary text-on-primary'
                  : 'bg-surface-container text-secondary hover:text-ink'
              }`}
            >
              {flowLabel(f)}
            </button>
          ))}
        </div>

        <div key={`${flow.key}-${lang}`} lang={lang} className="animate-[pageEnter_0.35s_ease-out]">
          <p className="text-xs text-secondary mt-4">
            <span className="font-semibold text-ink">{t('Portal path:')}</span>{' '}
            {portalPath.map((crumb, i) => (
              <span key={`${crumb}-${i}`}>
                {i > 0 && <span aria-hidden="true"> › </span>}
                {crumb}
              </span>
            ))}
          </p>

          <div className="overflow-x-auto mt-3 rounded-xl border border-border">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-surface-container text-left">
                  <th scope="col" className="px-3 py-2 font-semibold text-secondary w-10">#</th>
                  <th scope="col" className="px-3 py-2 font-semibold text-secondary">{t('Steps')}</th>
                  <th scope="col" className="px-3 py-2 font-semibold text-secondary w-36">{t('Tool')}</th>
                  <th scope="col" className="px-3 py-2 font-semibold text-secondary">{t('Notes')}</th>
                </tr>
              </thead>
              <tbody>
                {visibleSteps.length === 0 && (
                  <tr className="border-t border-border">
                    <td colSpan={4} className="px-3 py-6 text-center text-secondary text-sm">
                      {t('No steps match your search')}
                      <button
                        type="button"
                        onClick={() => setQuery('')}
                        className="ml-2 font-semibold text-primary hover:underline"
                      >
                        {lang === 'hi' ? 'साफ़ करें' : 'Clear'}
                      </button>
                    </td>
                  </tr>
                )}
                {visibleSteps.map(({ s, i }) => (
                  <tr key={`${flow.key}-${i}`} className="border-t border-border align-top">
                    <td className="px-3 py-2 text-secondary" data-numeric>{i + 1}</td>
                    <td className="px-3 py-2">
                      <span className="text-ink font-medium [text-wrap:pretty]">{stepText(s)}</span>
                      {detailText(s) && (
                        <span className="block text-xs text-secondary mt-1 leading-relaxed [text-wrap:pretty]">{detailText(s)}</span>
                      )}
                      {watchOutText(s) && (
                        <span className="block text-xs mt-1 text-amber-800">
                          <span className="font-semibold">{lang === 'hi' ? 'सावधान:' : 'Watch out:'}</span> {watchOutText(s)}
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-2">
                      <span className={`inline-block px-2 py-0.5 rounded-md text-xs font-semibold ${TOOL_STYLES[s.tool] || 'bg-surface-container text-ink'}`}>
                        {s.tool}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-secondary">
                      {noteText(s)}
                      {extraText(s) && (
                        <span className="block text-xs mt-0.5">
                          <span className="font-semibold">{t('Additional info:')}</span> {extraText(s)}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {PORTAL_SHOTS[flow.key]?.length > 0 && (
            <div className="grid gap-4 sm:grid-cols-2 mt-5">
              {PORTAL_SHOTS[flow.key].map((p, i) => (
                <figure key={`${flow.key}-portal-${i}`}>
                  <img src={p.src} alt={p.alt} lang="en" loading="lazy" className="sop-shot w-full rounded-xl" />
                  {(lang === 'hi' ? p.captionHi : p.caption) && <figcaption className="text-xs text-secondary mt-1.5">{lang === 'hi' ? p.captionHi : p.caption}</figcaption>}
                </figure>
              ))}
            </div>
          )}

          {shot && (
            <figure className="mt-5">
              <img
                src={shot.src}
                alt={shot.alt}
                lang="en"
                loading="lazy"
                onLoad={() => setShotLoaded(true)}
                className={`sop-shot w-full rounded-xl transition-opacity duration-500 ${shotLoaded ? 'opacity-100' : 'opacity-0'}`}
              />
              <figcaption className="flex flex-wrap items-center gap-3 mt-2 text-xs text-secondary">
                <span>
                  ReconCentral → Data &amp; Setup → Uploads → {sop.label} → {flow.datasetLabel}
                </span>
                {href && (
                  <Link
                    to={href}
                    className="inline-flex items-center gap-1.5 min-h-10 px-3 py-1.5 bg-primary text-on-primary rounded-lg text-xs font-semibold hover:bg-primary/90 transition-[transform,background-color] duration-150 active:scale-[0.97]"
                  >
                    {t('Open Uploads')} ({flow.datasetLabel})
                  </Link>
                )}
              </figcaption>
            </figure>
          )}
        </div>
      </section>
    </div>
  );
}
