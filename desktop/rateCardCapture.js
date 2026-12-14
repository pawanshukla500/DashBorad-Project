const FEE_KEYS = ['platformFee', 'closingFee', 'collectionFee', 'reverseShippingFee', 'pickAndPackFee'];
export function isRateResponseUrl(value) {
  try { const url = new URL(value); return url.protocol === 'https:' && url.hostname === 'seller.flipkart.com' &&
    ['/orchestrator/graphql', '/napi/rate-card/get-complete-category-tree'].includes(url.pathname); } catch { return false; }
}

export function isRateRequest(url, postData) {
  if (!isRateResponseUrl(url)) return false;
  if (new URL(url).pathname.endsWith('get-complete-category-tree')) return true;
  try { const input = JSON.parse(postData).variables.input;
    return Boolean((input.fsn || input.vertical) && input.serviceProfile && input.partnerContext);
  } catch { return false; }
}

export function createRateCardCapture() {
  let records = [], categoryTree = null;
  return {
    reset() { records = []; },
    get categoryTree() { return categoryTree; },
    observe({ url, postData, status, body }) {
      if (!isRateResponseUrl(url)) return;
      if (new URL(url).pathname.endsWith('get-complete-category-tree')) {
        if (status === 200 && body?.result) categoryTree = body.result;
        return;
      }
      let input;
      try { input = JSON.parse(postData).variables.input; } catch { return; }
      if ((!input?.vertical && !input?.fsn) || !input.partnerContext || !input.serviceProfile) return;
      const settlement = body?.data?.settlement;
      const errors = status !== 200 || body?.graphErrors?.length || Object.keys(body?.dataErrors || {}).length || body?.errors?.length;
      const fees = Object.fromEntries(FEE_KEYS.filter(k => settlement && k in settlement).map(k => [k, settlement[k]]));
      // A fee family Seller Hub adds later is evidence for the server's new-fee alert, never silently dropped.
      const unknownFees = settlement && typeof settlement === 'object'
        ? Object.entries(settlement).filter(([k, v]) => !FEE_KEYS.includes(k) && k !== '__typename' && v != null)
          .map(([key, value]) => ({ key, sample: JSON.stringify(value).slice(0, 2000) }))
        : [];
      if (Object.keys(fees).length || unknownFees.length || errors) records.push({ input, status, fees, unknownFees, errors: Boolean(errors) });
    },
    snapshot({ vertical, fsn, marketplace, fulfilment, date }) {
      const fees = {}, tiers = new Set(), unknownFees = new Map();
      for (const record of records) {
        const input = record.input;
        if ((fsn ? input.fsn !== fsn : input.vertical !== vertical) || input.partnerContext !== marketplace || input.serviceProfile !== fulfilment || input.date !== date) continue;
        if (record.errors) throw new Error(`Seller Hub rate response failed (HTTP ${record.status}) for ${fsn || vertical} / ${fulfilment}.`);
        tiers.add(input.darwinTier);
        for (const unknown of record.unknownFees || []) if (!unknownFees.has(unknown.key)) unknownFees.set(unknown.key, unknown);
        for (const [key, fee] of Object.entries(record.fees)) {
          if (!fee || fee.serviceProfile !== fulfilment) throw new Error(`Missing or mismatched ${key} response.`);
          if (fees[key] && JSON.stringify(fees[key]) !== JSON.stringify(fee)) throw new Error(`Conflicting duplicate ${key} responses.`);
          fees[key] = fee;
        }
      }
      if (tiers.size > 1) throw new Error('Rate responses mix seller tiers.');
      const required = fulfilment === 'FBF' ? FEE_KEYS : FEE_KEYS.filter(k => k !== 'pickAndPackFee');
      return { fees, sellerTier: [...tiers][0], missing: required.filter(k => !fees[k]), unknownFees: [...unknownFees.values()], categoryTree };
    }
  };
}

export function attachRateCardCapture(page) {
  if (page.rateCardCapture) return { capture: page.rateCardCapture, detach() {} };
  const capture = createRateCardCapture();
  const receive = async response => {
    if (!isRateRequest(response.url(), response.request().postData())) return;
    try { capture.observe({ url: response.url(), postData: response.request().postData(), status: response.status(), body: await response.json() }); }
    catch { /* A missing/invalid response cannot satisfy the completeness gate. */ }
  };
  page.on?.('response', receive);
  return { capture, detach() { page.off?.('response', receive); } };
}
