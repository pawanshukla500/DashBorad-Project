import { useState } from 'react';
import { Link } from 'react-router-dom';
import PageHeader from '../components/PageHeader';
import { FLIPKART_UPLOAD_SOP } from '../data/flipkartUploadSop';
import { uploadHref } from '../utils/uploadLinks';
import ordersShot from '../assets/sop/flipkart-upload-orders.png';
import returnsShot from '../assets/sop/flipkart-upload-returns.png';
import paymentShot from '../assets/sop/flipkart-upload-payment.png';

// Marketplace-wise data-upload SOPs. Flipkart is built in full; add each next
// marketplace as its own SOP object (same shape as FLIPKART_UPLOAD_SOP) and a
// screenshot set under src/assets/sop/.
const SOP_MARKETPLACES = [FLIPKART_UPLOAD_SOP];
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

export default function SopDataUploadPage() {
  const [marketplaceKey, setMarketplaceKey] = useState(SOP_MARKETPLACES[0].marketplace);
  const sop = SOP_MARKETPLACES.find(m => m.marketplace === marketplaceKey) || SOP_MARKETPLACES[0];
  const [flowKey, setFlowKey] = useState(sop.flows[0].key);
  const flow = sop.flows.find(f => f.key === flowKey) || sop.flows[0];
  const shot = SCREENSHOTS[flow.key];
  const href = uploadHref(sop.marketplace, '', flow.dataset);

  return (
    <div className="space-y-4">
      <PageHeader
        title="Data Upload SOP"
        subtitle="Marketplace-wise, step-by-step SOPs for order, return and payment data uploads."
      />

      <section aria-label="Marketplace-wise SOPs" className="border border-border rounded-2xl bg-surface p-4 md:p-5 shadow-sm">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="font-display text-headline-md font-semibold text-ink">Data Upload SOP — Marketplace wise</h2>
          <span className="ml-auto flex flex-wrap gap-1.5" role="group" aria-label="Marketplace">
            {SOP_MARKETPLACES.map(m => (
              <button
                key={m.marketplace}
                type="button"
                onClick={() => { setMarketplaceKey(m.marketplace); setFlowKey(m.flows[0].key); }}
                aria-pressed={m.marketplace === sop.marketplace}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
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

        <div className="flex flex-wrap gap-1.5 mt-4" role="tablist" aria-label={`${sop.label} upload flows`}>
          {sop.flows.map(f => (
            <button
              key={f.key}
              type="button"
              role="tab"
              aria-selected={f.key === flow.key}
              onClick={() => setFlowKey(f.key)}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                f.key === flow.key
                  ? 'bg-primary text-on-primary'
                  : 'bg-surface-container text-secondary hover:text-ink'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>

        <p className="text-xs text-secondary mt-4">
          <span className="font-semibold text-ink">Portal path:</span>{' '}
          {flow.portalPath.map((crumb, i) => (
            <span key={crumb}>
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
                <th scope="col" className="px-3 py-2 font-semibold text-secondary">Steps</th>
                <th scope="col" className="px-3 py-2 font-semibold text-secondary w-36">Tool</th>
                <th scope="col" className="px-3 py-2 font-semibold text-secondary">Notes</th>
              </tr>
            </thead>
            <tbody>
              {flow.steps.map((s, i) => (
                <tr key={`${flow.key}-${i}`} className="border-t border-border align-top">
                  <td className="px-3 py-2 text-secondary" data-numeric>{i + 1}</td>
                  <td className="px-3 py-2 text-ink font-medium">{s.step}</td>
                  <td className="px-3 py-2">
                    <span className={`inline-block px-2 py-0.5 rounded-md text-xs font-semibold ${TOOL_STYLES[s.tool] || 'bg-surface-container text-ink'}`}>
                      {s.tool}
                    </span>
                  </td>
                  <td className="px-3 py-2 text-secondary">
                    {s.note}
                    {s.extra && (
                      <span className="block text-xs mt-0.5">
                        <span className="font-semibold">Additional info:</span> {s.extra}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {shot && (
          <figure className="mt-5">
            <img
              src={shot.src}
              alt={shot.alt}
              className="w-full rounded-xl border border-border"
              loading="lazy"
            />
            <figcaption className="flex flex-wrap items-center gap-3 mt-2 text-xs text-secondary">
              <span>
                ReconCentral → Data &amp; Setup → Uploads → {sop.label} → {flow.datasetLabel}
              </span>
              {href && (
                <Link
                  to={href}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-primary text-on-primary rounded-lg text-xs font-semibold hover:bg-primary/90 transition-colors"
                >
                  Open Uploads ({flow.datasetLabel})
                </Link>
              )}
            </figcaption>
          </figure>
        )}
      </section>
    </div>
  );
}
