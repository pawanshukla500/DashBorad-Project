import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import PageHeader from '../components/PageHeader';
import Modal from '../components/Modal';
import { useAuth } from '../context/AuthContext';
import { OPS_ROLES } from '../navigation';
import { hasRole } from '../utils/roles';
import { FLIPKART_UPLOAD_SOP, SOP_UI_STRINGS } from '../data/flipkartUploadSop';
import { MYNTRA_UPLOAD_SOP } from '../data/myntraUploadSop';
import { uploadHref } from '../utils/uploadLinks';
import ordersShot from '../assets/sop/flipkart-upload-orders.png';
import returnsShot from '../assets/sop/flipkart-upload-returns.png';
import paymentShot from '../assets/sop/flipkart-upload-payment.png';
import centreShot from '../assets/sop/portal/seller-hub-report-centre.png';
import taxShot from '../assets/sop/portal/seller-hub-tax-tab.png';
import dateformShot from '../assets/sop/portal/seller-hub-request-dateform.png';
import fulfilmentShot from '../assets/sop/portal/seller-hub-fulfilment-tab.png';
import paymentTabShot from '../assets/sop/portal/seller-hub-payment-tab.png';
import ordersGenShot from '../assets/sop/portal/seller-hub-orders-generated.png';
import returnsFormShot from '../assets/sop/portal/seller-hub-returns-request-form.png';
import returnsGenShot from '../assets/sop/portal/seller-hub-returns-generated.png';
import settledFormShot from '../assets/sop/portal/seller-hub-settled-request-form.png';
import paymentGenShot from '../assets/sop/portal/seller-hub-payment-generated.png';
import myntraMenuShot from '../assets/sop/myntra/myntra-reports-menu.png';
import myntraOpsShot from '../assets/sop/myntra/myntra-operational-reports.png';
import myntraDropdownShot from '../assets/sop/myntra/myntra-report-dropdown.png';
import myntraFinancialShot from '../assets/sop/myntra/myntra-financial-report.png';

// Marketplace-wise data-upload SOPs. Flipkart is built in full; add each next
// marketplace as its own SOP object (same shape as FLIPKART_UPLOAD_SOP) and a
// screenshot set under src/assets/sop/. The page is a guided stepper: the URL
// (?flow=&step=) is the source of truth, so a deep link, the browser
// Back/Forward buttons and the sidebar reset all land on the right step.
const SOP_MARKETPLACES = [FLIPKART_UPLOAD_SOP, MYNTRA_UPLOAD_SOP];
const RC_SHOTS = {
  orders: { src: ordersShot, alt: 'ReconCentral Uploads screen with Flipkart and Sales / Orders selected' },
  returns: { src: returnsShot, alt: 'ReconCentral Uploads screen with Flipkart and Returns selected' },
  payment: { src: paymentShot, alt: 'ReconCentral Uploads screen with Flipkart and FK Settlement Report selected' },
};
// (SHOTS_BY_MARKETPLACE is defined after STEP_SHOTS below.)
// Per-step portal screenshots (0-based step index). `hl` is a highlight box in
// % of the image, placed from the real screen — never guessed.
const HL = {
  requestNew: { x: 87, y: 7, w: 12, h: 7 },
  salesRequest: { x: 62, y: 52, w: 10, h: 5 },
  dateField: { x: 77, y: 44, w: 12, h: 6 },
  dateFieldReturns: { x: 77, y: 38, w: 12, h: 6 },
  dateFieldSettled: { x: 77, y: 46, w: 12, h: 6 },
  returnsRequest: { x: 62, y: 85, w: 10, h: 5 },
  settledRequest: { x: 62, y: 83, w: 10, h: 5 },
  download: { x: 85, y: 36, w: 8, h: 4 },
  dropzone: { x: 56, y: 26, w: 35, h: 18 },
};
const CENTRE = { src: centreShot, alt: 'Flipkart Seller Hub Report Center list with requested reports and Download links', caption: 'Seller Hub → Reports → Report Center: requested reports list; use Download when the report is Generated.', captionHi: 'Seller Hub → Reports → Report Center: मांगी गई रिपोर्ट्स की list; Generated होने पर Download दबाएँ।' };
const STEP_SHOTS = {
  orders: {
    1: { src: ordersGenShot, alt: 'Report Center filtered to Tax Reports, Sales Report rows marked Generated with Download links', caption: 'Report Center → Tax tab: your Sales Report is ready when Status = Generated.', captionHi: 'Report Center → Tax टैब: Status = Generated होने पर Sales Report तैयार है।', hl: HL.download },
    2: { ...CENTRE, hl: HL.requestNew },
    3: { src: taxShot, alt: 'Request New Report drawer on the Tax Reports tab showing the Sales Report item', caption: 'Request New Report → Tax Reports → Sales Report → REQUEST REPORT.', captionHi: 'Request New Report → Tax Reports → Sales Report में REQUEST REPORT दबाएँ।', hl: HL.salesRequest },
    4: { src: taxShot, alt: 'Request New Report drawer on the Tax Reports tab showing the Sales Report item', caption: 'Tax Reports tab → Sales Report row.', captionHi: 'Tax Reports टैब → Sales Report row।', hl: HL.salesRequest },
    5: { src: taxShot, alt: 'Request New Report drawer on the Tax Reports tab showing the Sales Report item', caption: 'Sales Report → REQUEST REPORT opens the form.', captionHi: 'Sales Report → REQUEST REPORT से फ़ॉर्म खुलता है।', hl: HL.salesRequest },
    6: { src: dateformShot, alt: 'Sales Report request form with One Time Request and Select Date Range fields', caption: 'Sales Report → One Time Request → Select Date Range → SUBMIT. Sales reports can only be generated up to 3 days before today.', captionHi: 'Sales Report → One Time Request → Select Date Range चुनकर SUBMIT दबाएँ। Sales रिपोर्ट सिर्फ़ आज से 3 दिन पहले तक बन सकती है।', hl: HL.dateField },
  },
  returns: {
    2: { ...CENTRE, hl: HL.requestNew },
    5: { src: fulfilmentShot, alt: 'Request New Report drawer on the Fulfilment Reports tab showing the Returns item', caption: 'Request New Report → Fulfilment Reports → Returns → REQUEST REPORT.', captionHi: 'Request New Report → Fulfilment Reports → Returns में REQUEST REPORT दबाएँ।', hl: HL.returnsRequest },
    6: { src: returnsFormShot, alt: 'Returns request form with One Time Request and Select Date Range fields', caption: 'Returns → One Time Request → Select Date Range → SUBMIT.', captionHi: 'Returns → One Time Request → Select Date Range चुनकर SUBMIT दबाएँ।', hl: HL.dateFieldReturns },
    8: { src: returnsGenShot, alt: 'Report Center filtered to Fulfilment Reports, Returns rows marked Generated with Download links', caption: 'Report Center → Fulfilment tab: download the Returns row that is Generated.', captionHi: 'Report Center → Fulfilment टैब: Generated Returns row डाउनलोड करें।', hl: HL.download },
  },
  payment: {
    2: { ...CENTRE, hl: HL.requestNew },
    4: { src: paymentTabShot, alt: 'Request New Report drawer on the Payment Reports tab showing the Settled Transactions item', caption: 'Request New Report → Payment Reports → Settled Transactions → REQUEST REPORT.', captionHi: 'Request New Report → Payment Reports → Settled Transactions में REQUEST REPORT दबाएँ।', hl: HL.settledRequest },
    5: { src: settledFormShot, alt: 'Settled Transactions request form with One Time Request, Select Date Range and a notice that pre-Jul-26 details moved to Financial Reports', caption: 'Settled Transactions → One Time Request → Select Date Range → SUBMIT. (Transactions before Jul ’26 are in Financial Reports.)', captionHi: 'Settled Transactions → One Time Request → Select Date Range चुनकर SUBMIT दबाएँ। (Jul ’26 से पहले के ट्रांज़ैक्शंस Financial Reports में हैं।)', hl: HL.dateFieldSettled },
    7: { src: paymentGenShot, alt: 'Report Center filtered to Payment Reports, Settled Transactions rows marked Generated with Download links', caption: 'Report Center → Payment tab: download the Settled Transactions row that is Generated.', captionHi: 'Report Center → Payment टैब: Generated Settled Transactions row डाउनलोड करें।', hl: HL.download },
  },
};
// Screenshots per marketplace. Myntra portal screens are captured live into
// src/assets/sop/myntra/ (manifest.json holds each button's box for the
// highlight); until a capture lands, Myntra steps render without a screenshot
// rather than showing another marketplace's screen.
// Myntra boxes are measured from the captured screens in
// src/assets/sop/myntra/manifest.json (dropdown options measured on the
// screenshot itself). Payments Summary is never screenshotted: it shows live
// amounts, and SOP shots are navigation/request/download screens only.
const MYNTRA_HL = {
  operational: { x: 48.3, y: 30.7, w: 46.2, h: 20.8 },
  paymentReports: { x: 48.3, y: 52.1, w: 46.2, h: 20.8 },
  generate: { x: 84.2, y: 26.9, w: 12, h: 4.3 },
  download: { x: 77.7, y: 47.7, w: 7.3, h: 3.4 },
  ordersOption: { x: 46, y: 21.5, w: 18.5, h: 5 },
  returnsOption: { x: 46, y: 26.3, w: 18.5, h: 5 },
  finDownload: { x: 74.8, y: 60.8, w: 4.7, h: 2.3 },
};
const MYNTRA_STEP_SHOTS = {
  orders: {
    1: { src: myntraMenuShot, alt: 'Myntra Partner Portal left menu with Reports expanded showing Operational Reports', caption: 'Reports expanded: Operational Reports holds the order and return files.', captionHi: 'Reports खुला हुआ: Operational Reports में order और return files हैं।', hl: MYNTRA_HL.operational },
    2: { src: myntraDropdownShot, alt: 'Operational Reports REPORT dropdown open with Seller_Orders_Report first', caption: 'REPORT dropdown → Seller_Orders_Report is the Order Layout file.', captionHi: 'REPORT dropdown → Seller_Orders_Report ही Order Layout file है।', hl: MYNTRA_HL.ordersOption },
    4: { src: myntraOpsShot, alt: 'Operational Reports page with STORE, PARTNER TYPE, REPORT, DATE RANGE filters and GENERATE REPORT button above the completed reports list', caption: 'Set REPORT + DATE RANGE, click GENERATE REPORT, then DOWNLOAD the row when Status is COMPLETED.', captionHi: 'REPORT + DATE RANGE डालें, GENERATE REPORT दबाएँ, फिर Status COMPLETED होने पर row का DOWNLOAD दबाएँ।', hl: MYNTRA_HL.generate },
  },
  returns: {
    0: { src: myntraDropdownShot, alt: 'Operational Reports REPORT dropdown open with Seller_Returns_Report second', caption: 'REPORT dropdown → Seller_Returns_Report is the Return Layout file.', captionHi: 'REPORT dropdown → Seller_Returns_Report ही Return Layout file है।', hl: MYNTRA_HL.returnsOption },
    1: { src: myntraOpsShot, alt: 'Operational Reports page with GENERATE REPORT button above the completed reports list', caption: 'Set DATE RANGE, click GENERATE REPORT, then DOWNLOAD the row when Status is COMPLETED.', captionHi: 'DATE RANGE डालें, GENERATE REPORT दबाएँ, फिर Status COMPLETED होने पर row का DOWNLOAD दबाएँ।', hl: MYNTRA_HL.generate },
  },
  payment: {
    0: { src: myntraFinancialShot, alt: 'Financial Report page with Monthly Reports selected, month picker and payment documents each with DOWNLOAD', caption: 'Reports → Payment Reports (Financial Report): pick the month; each payment document has its own DOWNLOAD. Prepaid/Postpaid splits sit in Payments → Payments Summary (not screenshotted — it shows live amounts).', captionHi: 'Reports → Payment Reports (Financial Report): महीना चुनें; हर payment document का अपना DOWNLOAD है। Prepaid/Postpaid बँटवारा Payments → Payments Summary में है (screenshot नहीं — वहाँ live amounts दिखते हैं)।', hl: MYNTRA_HL.finDownload },
  },
};
const SHOTS_BY_MARKETPLACE = {
  flipkart: { step: STEP_SHOTS, rc: RC_SHOTS },
  myntra: { step: MYNTRA_STEP_SHOTS, rc: {} },
};
const TOOL_STYLES = {
  'Flipkart Website': 'bg-surface-container text-ink',
  'Myntra Partner Portal': 'bg-surface-container text-ink',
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

const stepIdOf = (flowKey, idx) => `${flowKey}-${String(idx + 1).padStart(2, '0')}`;
function parseStepIdx(sop, flowKey, raw) {
  const flow = sop.flows.find(f => f.key === flowKey);
  if (!flow || !raw) return 0;
  const m = String(raw).match(new RegExp(`^${flowKey}-(\\d+)$`));
  if (!m) return 0;
  const idx = parseInt(m[1], 10) - 1;
  return idx >= 0 && idx < flow.steps.length ? idx : 0;
}

const MYNTRA_ACCOUNTS = [
  { key: 'myntra_vb', label: 'Myntra (VB) 10708' },
  { key: 'myntra_ej', label: 'Myntra (EJ) 45833' },
];

export default function SopDataUploadPage() {
  const { user } = useAuth();
  const [lang, setLang] = useState(initialLang);
  const [searchParams, setSearchParams] = useSearchParams();
  const [marketplaceKey, setMarketplaceKey] = useState(() => SOP_MARKETPLACES.find(m => m.marketplace === searchParams.get('marketplace'))?.marketplace || SOP_MARKETPLACES[0].marketplace);
  const sop = SOP_MARKETPLACES.find(m => m.marketplace === marketplaceKey) || SOP_MARKETPLACES[0];
  const [myntraAccount, setMyntraAccount] = useState(() => MYNTRA_ACCOUNTS.find(a => a.key === searchParams.get('account'))?.key || 'myntra_vb');
  const [flowKey, setFlowKey] = useState(() => sop.flows.find(f => f.key === searchParams.get('flow'))?.key || sop.flows[0].key);
  const [stepIdx, setStepIdx] = useState(() => parseStepIdx(sop, sop.flows.find(f => f.key === searchParams.get('flow'))?.key || sop.flows[0].key, searchParams.get('step')));
  const [query, setQuery] = useState('');
  const [viewer, setViewer] = useState(null);
  const [shotLoaded, setShotLoaded] = useState(false);
  const syncedRef = useRef(false);

  const flow = sop.flows.find(f => f.key === flowKey) || sop.flows[0];
  const href = sop.marketplace === 'myntra' ? uploadHref('myntra', myntraAccount, flow.dataset) : uploadHref(sop.marketplace, '', flow.dataset);
  const canOpenUploads = hasRole(user?.role, OPS_ROLES) && !!href;

  useEffect(() => {
    try { localStorage.setItem(LANG_KEY, lang); } catch { /* private mode */ }
  }, [lang]);

  // URL → state: deep links and Back/Forward land on the named step; arriving
  // with a bare path (sidebar link) after being deep-linked resets to step 1.
  useEffect(() => {
    const pf = searchParams.get('flow');
    const ps = searchParams.get('step');
    if (pf || ps) {
      const fk = sop.flows.find(f => f.key === pf)?.key || sop.flows[0].key;
      setFlowKey(fk);
      setStepIdx(parseStepIdx(sop, fk, ps));
      syncedRef.current = true;
    } else if (syncedRef.current) {
      setFlowKey(sop.flows[0].key);
      setStepIdx(0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  useEffect(() => { setShotLoaded(false); }, [flowKey, stepIdx, lang]);

  const goTo = (fk, idx) => {
    setFlowKey(fk);
    setStepIdx(idx);
    setSearchParams({ flow: fk, step: stepIdOf(fk, idx) });
  };

  const t = key => SOP_UI_STRINGS[lang]?.[key] ?? key;
  const flowLabel = f => (lang === 'hi' && f.labelHi ? f.labelHi : f.label);
  const portalPath = lang === 'hi' && flow.portalPathHi ? flow.portalPathHi : flow.portalPath;
  const stepText = s => (lang === 'hi' ? s.hi?.step || s.step : s.step);
  const noteText = s => (lang === 'hi' ? s.hi?.note || s.note || '' : s.note || '');
  const extraText = s => (lang === 'hi' ? s.hi?.extra || s.extra || '' : s.extra || '');
  const detailText = s => (lang === 'hi' ? s.hi?.detail || s.detail || '' : s.detail || '');
  const watchOutText = s => (lang === 'hi' ? s.hi?.watchOut || s.watchOut || '' : s.watchOut || '');
  const loc = obj => (obj ? (lang === 'hi' ? obj.hi ?? obj.en : obj.en) ?? '' : '');
  const q = query.trim().toLowerCase();
  const indexedSteps = flow.steps.map((s, i) => ({ s, i }));
  const visibleSteps = q
    ? indexedSteps.filter(({ s }) => [s.step, s.detail, s.watchOut, s.note, s.extra, s.hi?.step, s.hi?.detail, s.hi?.watchOut, s.hi?.note, s.hi?.extra]
        .filter(Boolean).join(' ').toLowerCase().includes(q))
    : indexedSteps;

  const active = flow.steps[stepIdx] || flow.steps[0];
  const shots = SHOTS_BY_MARKETPLACE[sop.marketplace] || { step: {}, rc: {} };
  const flowShots = shots.step[flow.key] || {};
  const rcShot = shots.rc[flow.key];
  const DROPZONE_STEP = { orders: 21, returns: 14, payment: 13 };
  const activeShot = flowShots[stepIdx]
    || (active.tool === 'ReconCentral' && rcShot
      ? { ...rcShot, caption: `ReconCentral → Data & Setup → Uploads → ${sop.label} → ${flow.datasetLabel}`, captionHi: `ReconCentral → Data & Setup → Uploads → ${sop.label} → ${flow.datasetLabel}`, hl: sop.marketplace === 'flipkart' && DROPZONE_STEP[flow.key] === stepIdx ? HL.dropzone : null }
      : null);
  const isLast = stepIdx >= flow.steps.length - 1;

  const shotFigure = (shot, { enlarge = false } = {}) => (
    <figure>
      <div className="relative">
        <img
          src={shot.src}
          alt={shot.alt}
          lang="en"
          loading="lazy"
          onLoad={() => setShotLoaded(true)}
          className={`sop-shot w-full rounded-xl transition-opacity duration-500 ${shotLoaded || enlarge ? 'opacity-100' : 'opacity-0'}`}
        />
        {shot.hl && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute rounded-md border-2 border-primary bg-primary/10"
            style={{ left: `${shot.hl.x}%`, top: `${shot.hl.y}%`, width: `${shot.hl.w}%`, height: `${shot.hl.h}%` }}
          />
        )}
      </div>
      <figcaption className="flex flex-wrap items-center gap-3 mt-2 text-xs text-secondary">
        <span>{lang === 'hi' && shot.captionHi ? shot.captionHi : shot.caption}</span>
        {enlarge && (
          <button
            type="button"
            onClick={() => setViewer(shot)}
            className="min-h-10 px-3 py-1.5 rounded-lg border border-border bg-surface text-xs font-medium text-secondary hover:text-ink transition-[transform,color] duration-150 active:scale-[0.97]"
          >
            {t('Enlarge screenshot')}
          </button>
        )}
      </figcaption>
    </figure>
  );

  const fixtureTable = (rows, keyOf) => {
    if (!rows?.length) return null;
    const cols = Object.keys(rows[0]);
    return (
      <div className="overflow-x-auto rounded-xl border border-border mt-2">
        <table className="w-full text-xs">
          <thead>
            <tr className="bg-surface-container text-left">
              {cols.map(c => <th key={c} scope="col" className="px-2 py-1.5 font-medium text-secondary whitespace-nowrap">{c}</th>)}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, ri) => (
              <tr key={keyOf(ri)} className="border-t border-border align-top">
                {cols.map(c => <td key={c} className="px-2 py-1.5 text-ink whitespace-nowrap">{String(r[c] ?? '')}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  };

  const flowExtras = (
    <>
      {flow.checklist && (
        <dl className="grid gap-x-4 gap-y-1.5 sm:grid-cols-[10rem_1fr] text-sm mt-3">
          {['report', 'format', 'dateBasis', 'access', 'destination'].map(k => (
            <div key={k} className="contents">
              <dt className="font-medium text-ink">{t({ report: 'Report', format: 'Format', dateBasis: 'Date basis', access: 'Access', destination: 'Destination' }[k])}</dt>
              <dd className="text-secondary">{loc(flow.checklist)[k]}</dd>
            </div>
          ))}
        </dl>
      )}
      {flow.fileChecks && (
        <ul className="list-disc pl-5 mt-3 space-y-1 text-sm text-secondary">
          {(loc(flow.fileChecks) || []).map((line, i) => <li key={i}>{line}</li>)}
        </ul>
      )}
      {flow.fieldMap?.length > 0 && (
        <div className="overflow-x-auto rounded-xl border border-border mt-3">
          <table className="w-full text-xs">
            <thead>
              <tr className="bg-surface-container text-left">
                <th scope="col" className="px-2 py-1.5 font-medium text-secondary">{t('Portal file header')}</th>
                <th scope="col" className="px-2 py-1.5 font-medium text-secondary">{t('ReconCentral field')}</th>
                <th scope="col" className="px-2 py-1.5 font-medium text-secondary">{t('Required')}</th>
                <th scope="col" className="px-2 py-1.5 font-medium text-secondary">{t('Type')}</th>
                <th scope="col" className="px-2 py-1.5 font-medium text-secondary">{t('Example value')}</th>
              </tr>
            </thead>
            <tbody>
              {flow.fieldMap.map((r, i) => (
                <tr key={i} className="border-t border-border align-top">
                  <td className="px-2 py-1.5 text-ink">{r.sourceHeader}</td>
                  <td className="px-2 py-1.5 text-secondary">{r.targetHeader}</td>
                  <td className="px-2 py-1.5 text-secondary">{r.required ? '✓' : '—'}</td>
                  <td className="px-2 py-1.5 text-secondary">{r.type}</td>
                  <td className="px-2 py-1.5 text-secondary whitespace-nowrap">{r.example}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {flow.fieldMapNote && <p className="text-xs text-secondary mt-2">{loc(flow.fieldMapNote)}</p>}
      {flow.key === 'orders' && fixtureTable(flow.fixtures?.ordersRows, i => `ord-${i}`)}
      {flow.key === 'returns' && fixtureTable(flow.fixtures?.returnsRows, i => `ret-${i}`)}
      {flow.key === 'payment' && (flow.fixtures?.paymentSheets || []).map(sheet => (
        <div key={sheet.sheetKey}>
          <h4 className="text-sm font-medium text-ink mt-3">{sheet.sheet} → {sheet.targetTable}</h4>
          {fixtureTable([sheet.row], i => `${sheet.sheetKey}-${i}`)}
        </div>
      ))}
      {flow.remarksExample && (
        <p className="mt-3 text-sm">
          <span className="font-medium text-ink">{t('Remarks example')}: </span>
          <span className="text-secondary select-all">{loc(flow.remarksExample)}</span>
        </p>
      )}
      {flow.coverageNote && <p className="mt-2 text-sm text-secondary">{loc(flow.coverageNote)}</p>}
      {flow.downstream && (
        <p className="mt-2 text-sm text-secondary">
          <span className="font-medium text-ink">{t('Where the rows land')}: </span>
          {loc(flow.downstream).page} ({loc(flow.downstream).path}) — {loc(flow.downstream).trace}
        </p>
      )}
    </>
  );

  const langBtn = code => (
    <button
      key={code}
      type="button"
      onClick={() => setLang(code)}
      aria-pressed={lang === code}
      className={`min-h-10 px-3 py-1.5 rounded-lg text-xs font-medium transition-[transform,background-color,color] duration-150 active:scale-[0.97] ${
        lang === code ? 'bg-primary text-on-primary' : 'bg-surface-container text-secondary hover:text-ink'
      }`}
    >
      {code === 'hi' ? 'हिंदी' : 'English'}
    </button>
  );

  const printShots = [];
  {
    const seen = new Set();
    for (const idx of Object.keys(flowShots).map(Number).sort((a, b) => a - b)) {
      const s = flowShots[idx];
      const k = `${s.src}|${s.hl ? `${s.hl.x},${s.hl.y}` : ''}`;
      if (!seen.has(k)) { seen.add(k); printShots.push(s); }
    }
    if (rcShot) printShots.push({ ...rcShot, caption: `ReconCentral → Data & Setup → Uploads → ${sop.label} → ${flow.datasetLabel}`, captionHi: `ReconCentral → Data & Setup → Uploads → ${sop.label} → ${flow.datasetLabel}` });
  }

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
            className="min-h-10 px-3 py-1.5 rounded-lg border border-border bg-surface text-xs font-medium text-secondary hover:text-ink transition-[transform,background-color,color] duration-150 active:scale-[0.97]"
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
              <p className="text-xs text-secondary mt-0.5 tabular-nums">
                {t('Last updated:')} {sop.lastUpdated}
              </p>
            )}
          </div>
          <span className="ml-auto flex flex-wrap gap-1.5 print:hidden" role="group" aria-label="Marketplace">
            {SOP_MARKETPLACES.map(m => (
              <button
                key={m.marketplace}
                type="button"
                onClick={() => { setMarketplaceKey(m.marketplace); setQuery(''); goTo(m.flows[0].key, 0); }}
                aria-pressed={m.marketplace === sop.marketplace}
                className={`min-h-10 px-3 py-1.5 rounded-lg text-xs font-medium transition-[transform,background-color,color] duration-150 active:scale-[0.97] ${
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

        {sop.marketplace === 'myntra' && (
          <div className="flex flex-wrap items-center gap-1.5 mt-3 print:hidden" role="group" aria-label="Myntra account">
            <span className="text-xs text-secondary">{lang === 'hi' ? 'Account चुनें:' : 'Account:'}</span>
            {MYNTRA_ACCOUNTS.map(a => (
              <button
                key={a.key}
                type="button"
                onClick={() => setMyntraAccount(a.key)}
                aria-pressed={a.key === myntraAccount}
                className={`min-h-10 px-3 py-1.5 rounded-lg text-xs font-medium transition-[transform,background-color,color] duration-150 active:scale-[0.97] ${
                  a.key === myntraAccount ? 'bg-primary text-on-primary' : 'bg-surface-container text-secondary hover:text-ink'
                }`}
              >
                {a.label}
              </button>
            ))}
            <span className="text-xs text-secondary">{lang === 'hi' ? 'Open Uploads इसी account पर खुलेगा।' : 'Open Uploads lands on this account.'}</span>
          </div>
        )}

        <div className="flex flex-wrap gap-1.5 mt-4 print:hidden" role="tablist" aria-label={`${sop.label} upload flows`}>
          {sop.flows.map(f => (
            <button
              key={f.key}
              type="button"
              role="tab"
              aria-selected={f.key === flow.key}
              onClick={() => { setQuery(''); goTo(f.key, 0); }}
              className={`min-h-10 px-3 py-1.5 rounded-lg text-xs font-medium transition-[transform,background-color,color] duration-150 active:scale-[0.97] ${
                f.key === flow.key
                  ? 'bg-primary text-on-primary'
                  : 'bg-surface-container text-secondary hover:text-ink'
              }`}
            >
              {flowLabel(f)}
            </button>
          ))}
        </div>

        {/* Screen: guided stepper */}
        <div className="print:hidden" key={`${flow.key}-${lang}`}>
          <p className="text-xs text-secondary mt-4">
            <span className="font-medium text-ink">{t('Portal path:')}</span>{' '}
            {portalPath.map((crumb, i) => (
              <span key={`${crumb}-${i}`}>
                {i > 0 && <span aria-hidden="true"> › </span>}
                {crumb}
              </span>
            ))}
          </p>

          {visibleSteps.length === 0 ? (
            <p className="mt-4 text-sm text-secondary">
              {t('No steps match your search')}
              <button type="button" onClick={() => setQuery('')} className="ml-2 font-medium text-primary hover:underline">
                {lang === 'hi' ? 'साफ़ करें' : 'Clear'}
              </button>
            </p>
          ) : (
            <div className="grid gap-4 lg:grid-cols-[17rem_1fr] mt-3">
              <aside className="hidden lg:block" aria-label={t('Steps')}>
                <ol className="sticky top-4 max-h-[72vh] overflow-y-auto space-y-1 pr-1">
                  {visibleSteps.map(({ s, i }) => (
                    <li key={`${flow.key}-${i}`}>
                      <button
                        type="button"
                        onClick={() => { setQuery(''); goTo(flow.key, i); }}
                        aria-current={i === stepIdx ? 'step' : undefined}
                        className={`w-full text-left px-3 py-2 rounded-lg text-sm transition-[background-color,color] duration-150 ${
                          i === stepIdx
                            ? 'bg-primary-container text-on-primary-container font-medium'
                            : 'text-secondary hover:bg-surface-container hover:text-ink'
                        }`}
                      >
                        <span data-numeric className="mr-0.5">{i + 1}.</span>{' '}
                        {stepText(s)}
                      </button>
                    </li>
                  ))}
                </ol>
              </aside>

              <div>
                <label className="sr-only" htmlFor="sop-step-picker">{t('Steps')}</label>
                <select
                  id="sop-step-picker"
                  value={stepIdx}
                  onChange={e => goTo(flow.key, Number(e.target.value))}
                  className="lg:hidden w-full min-h-10 mb-3 px-3 py-1.5 text-sm rounded-lg border border-border bg-surface text-ink focus:ring-2 focus:ring-primary/40 focus:border-primary focus:outline-none"
                >
                  {visibleSteps.map(({ s, i }) => (
                    <option key={`${flow.key}-${i}`} value={i}>{i + 1}. {stepText(s)}</option>
                  ))}
                </select>

                <div key={`${flow.key}-${stepIdx}-${lang}`} lang={lang} className="animate-[pageEnter_0.2s_ease-out] motion-reduce:animate-none">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="font-display text-headline-md font-semibold text-ink [text-wrap:balance]">
                      <span data-numeric>{stepIdx + 1} / {flow.steps.length}</span> — {stepText(active)}
                    </h3>
                    <span className={`inline-block px-2 py-0.5 rounded-md text-xs font-medium ${TOOL_STYLES[active.tool] || 'bg-surface-container text-ink'}`}>
                      {active.tool}
                    </span>
                  </div>
                  {detailText(active) && <p className="text-sm text-secondary mt-2 leading-relaxed [text-wrap:pretty]">{detailText(active)}</p>}
                  {watchOutText(active) && (
                    <p className="text-sm mt-2 rounded-lg border border-amber-200 bg-amber-50 text-amber-900 px-3 py-2">
                      <span className="font-medium">{lang === 'hi' ? 'सावधान:' : 'Watch out:'}</span> {watchOutText(active)}
                    </p>
                  )}
                  {noteText(active) && <p className="text-sm mt-2 text-secondary">{noteText(active)}</p>}
                  {extraText(active) && (
                    <p className="text-xs mt-1 text-secondary">
                      <span className="font-medium">{t('Additional info:')}</span> {extraText(active)}
                    </p>
                  )}
                  {activeShot && <div className="mt-4">{shotFigure(activeShot, { enlarge: true })}</div>}

                  <details className="mt-4">
                    <summary className="cursor-pointer min-h-10 flex items-center text-sm font-medium text-primary">
                      {t('Field map & example file')}
                    </summary>
                    {flowExtras}
                  </details>

                  <div className="flex flex-wrap items-center gap-2 mt-5">
                    <button
                      type="button"
                      disabled={stepIdx === 0}
                      onClick={() => goTo(flow.key, stepIdx - 1)}
                      className="min-h-10 px-4 py-1.5 rounded-lg border border-border bg-surface text-xs font-medium text-secondary hover:text-ink disabled:opacity-40 disabled:pointer-events-none transition-[transform,color] duration-150 active:scale-[0.97]"
                    >
                      ← {t('Back')}
                    </button>
                    {!isLast ? (
                      <button
                        type="button"
                        onClick={() => goTo(flow.key, stepIdx + 1)}
                        className="min-h-10 px-4 py-1.5 bg-primary text-on-primary rounded-lg text-xs font-medium hover:bg-primary/90 transition-[transform,background-color] duration-150 active:scale-[0.97]"
                      >
                        {t('Next')}
                      </button>
                    ) : canOpenUploads ? (
                      <Link
                        to={href}
                        className="inline-flex items-center min-h-10 px-4 py-1.5 bg-primary text-on-primary rounded-lg text-xs font-medium hover:bg-primary/90 transition-[transform,background-color] duration-150 active:scale-[0.97]"
                      >
                        {t('Open Uploads')} ({flow.datasetLabel})
                      </Link>
                    ) : null}
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Print: the complete selected flow, expanded */}
        <div className="hidden print:block" aria-hidden="true">
          <h3 className="font-display text-headline-md font-semibold text-ink mt-4">
            {flowLabel(flow)} — {sop.label} ({t('Last updated:')} {sop.lastUpdated})
          </h3>
          <p className="text-xs text-secondary mt-1">
            <span className="font-medium text-ink">{t('Portal path:')}</span>{' '}
            {portalPath.map((crumb, i) => (
              <span key={`${crumb}-${i}`}>{i > 0 && <span aria-hidden="true"> › </span>}{crumb}</span>
            ))}
          </p>
          <ol className="mt-3 space-y-3">
            {flow.steps.map((s, i) => (
              <li key={`print-${flow.key}-${i}`} className="sop-step-figure">
                <p className="text-sm">
                  <strong className="font-medium text-ink">{i + 1}. {stepText(s)}</strong>{' '}
                  <span className="text-secondary">[{s.tool}]</span>
                </p>
                {detailText(s) && <p className="text-sm text-secondary mt-0.5">{detailText(s)}</p>}
                {watchOutText(s) && <p className="text-sm text-amber-900 mt-0.5"><span className="font-medium">{lang === 'hi' ? 'सावधान:' : 'Watch out:'}</span> {watchOutText(s)}</p>}
                {noteText(s) && <p className="text-sm text-secondary mt-0.5">{noteText(s)}</p>}
              </li>
            ))}
          </ol>
          <div className="grid gap-4 sm:grid-cols-2 mt-4">
            {printShots.map((s, i) => (
              <figure key={`print-shot-${i}`} className="sop-step-figure">
                <div className="relative">
                  <img src={s.src} alt={s.alt} lang="en" className="sop-shot w-full rounded-xl" />
                  {s.hl && (
                    <span aria-hidden="true" className="pointer-events-none absolute rounded-md border-2 border-primary bg-primary/10"
                      style={{ left: `${s.hl.x}%`, top: `${s.hl.y}%`, width: `${s.hl.w}%`, height: `${s.hl.h}%` }} />
                  )}
                </div>
                <figcaption className="text-xs text-secondary mt-1.5">{lang === 'hi' && s.captionHi ? s.captionHi : s.caption}</figcaption>
              </figure>
            ))}
          </div>
          {flowExtras}
        </div>
      </section>

      <Modal
        open={!!viewer}
        onClose={() => setViewer(null)}
        title={viewer ? (lang === 'hi' && viewer.captionHi ? viewer.captionHi : viewer.caption) : ''}
        size="full"
      >
        {viewer && shotFigure(viewer)}
      </Modal>
    </div>
  );
}
