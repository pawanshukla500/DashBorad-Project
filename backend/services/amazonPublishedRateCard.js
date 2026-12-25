/**
 * Amazon.in published seller fees (fashion categories, standard size), captured
 * from https://sell.amazon.in/fees-and-pricing. All amounts are before 18% GST.
 *
 * These are Amazon's public rates, not a seller's contract: nothing here is
 * seeded by itself. An admin loads them from Rate Cards → Amazon, and any rule
 * entered or edited by hand wins over a loaded one. See docs/AMAZON_RATE_CARD.md.
 */
export const PUBLISHED_SOURCE = 'amazon_published';

export const AMAZON_CARD_SOURCE = Object.freeze({
  url: 'https://sell.amazon.in/fees-and-pricing',
  refundFeeUrl: 'https://sellercentral.amazon.in/help/hub/reference/external/G21531',
  capturedOn: '2026-12-25',
  effectiveFrom: '2026-03-16', // zero-referral expansion and weight handling rates
  closingRevisedOn: '2026-09-07', // closing fees +₹1 up to ₹500, +₹3 above
});

export const REFERRAL_WAIVER_UP_TO = 1000; // referral fee is 0% up to this item price

// category: [referral % above ₹1,000, closing-fee group for ₹0-300, group for ₹301-500]
export const AMAZON_FEE_CATEGORIES = Object.freeze({
  'Apparel - Accessories': [19, 'A', 'C'],
  'Apparel - Sweat Shirts and Jackets': [18, 'A', 'C'],
  'Apparel - Shorts': [24, 'A', 'D'],
  'Apparel - Baby': [7, '#', '##'],
  'Apparel - Ethnic wear': [16.5, '#', 'D'],
  'Apparel - Other innerwear': [18.5, 'A', 'C'],
  'Apparel - Sleepwear': [19, 'A', 'C'],
  'Apparel - Sarees and Dress Materials': [15, 'B', 'D'],
  "Apparel - Men's T-shirts": [23, 'A', 'C'],
  "Apparel - Women's Innerwear and Lingerie": [18, 'A', 'C'],
  'Apparel - Dress': [19, '#', '##'],
  'Apparel - Shirts': [21, '#', '##'],
  'Apparel - Socks and Stockings': [19, '#', '##'],
  'Apparel - Thermals': [19, '#', '##'],
  'Apparel - Other Products': [19, 'A', 'C'],
  'Pants - Trousers, Jeans, Trackpants and Leggings': [19, '#', '##'],
  'Backpacks, Laptop Sleeves and Bags': [14.5, '#', '##'],
  'Eyewear - Sunglasses, Frames and zero power eye glasses': [18.5, 'A', 'C'],
  'Fashion Jewellery': [22.5, 'B', 'D'],
  'Fine Jewellery - Gold Coins': [6, 'B', '##'],
  'Fine Jewellery - studded': [13, 'B', 'D'],
  'Fine Jewellery - unstudded and solitaire': [5, 'B', 'D'],
  'Silver Jewellery': [13, 'B', 'D'],
  'Silver Coins & Bars': [6, 'B', '##'],
  Handbags: [12, '#', '##'],
  'Luggage - Suitcase & Trolleys': [5.5, '#', '##'],
  'Luggage - Travel Accessories': [12, '#', '##'],
  'Luggage - Other products': [8, 'B', 'D'],
  'Flip Flops, Fashion Sandals and Slippers': [15, '#', '##'],
  'Kids shoes': [16, '#', '##'],
  Shoes: [8, '#', '##'],
  Wallets: [14, 'B', 'D'],
  Watches: [15, '#', '##'],
});

export const STEP_LEVELS = Object.freeze(['basic', 'standard', 'premium']); // 'premium' also covers Advanced

const FC_CLOSING = { '#': 27, A: 21, B: 14, '##': 23, C: 19, D: 15 };
const FC_CLOSING_ABOVE_500 = [30, 55];
const FLEX_CLOSING = [7, 13, 38, 69];
const CLOSING_BANDS = [[0, 300], [300.01, 500], [500.01, 1000], [1000.01, 999999]];

// Weight handling per shipment, standard size: [first 500 g, 500 g-1 kg, 1-2 kg], then per extra kg.
const WEIGHT_HANDLING = {
  FBA: {
    perKg: { Regional: 24, National: 34 },
    basic: { Regional: [42, 58, 82], National: [69, 89, 126] },
    standard: { Regional: [39, 54, 78], National: [65, 85, 122] },
    premium: { Regional: [37, 52, 76], National: [63, 83, 120] },
  },
  IXD: { // Inbound Cross Dock: one flat rate, whatever the zone
    perKg: { '': 28 },
    basic: { '': [47, 65, 98] },
    standard: { '': [43, 61, 94] },
    premium: { '': [42, 60, 93] },
  },
  FLEX: { // one flat rate, whatever the zone
    perKg: { '': 34 },
    basic: { '': [55, 75, 112] },
    standard: { '': [51, 71, 108] },
    premium: { '': [49, 69, 106] },
  },
};
const PICK_PACK_UP_TO_1KG = 17;

export const FBA_NETWORKS = Object.freeze(['ixd', 'fc']); // flat IXD rates, or fulfilment centre Regional / National

// Refund fee per returned unit, by item price band (Seller Central help G21531).
const REFUND_FEES = {
  apparelAndShoes: { basic: [30, 45, 60, 84], standard: [27, 42, 57, 78], premium: [24, 39, 51, 66] },
  other: { basic: [50, 75, 100, 140], standard: [45, 70, 95, 130], premium: [40, 65, 85, 110] },
};
const isApparelOrShoes = feeCategory => /^(apparel|pants)\b|shoes|flip flops/i.test(feeCategory);

// Default fee category for a master category. Order matters ("Sarees & Dress Materials" is not a dress).
const SUGGESTIONS = [
  [/saree|dress\s*material/i, 'Apparel - Sarees and Dress Materials'],
  [/kurt|ethnic|lehenga|salwar|sharara|anarkali/i, 'Apparel - Ethnic wear'],
  [/dress|gown/i, 'Apparel - Dress'],
  [/pant|trouser|jean|legging|palazzo/i, 'Pants - Trousers, Jeans, Trackpants and Leggings'],
  [/t-?shirt/i, null], // men's and women's T-shirts differ: the admin picks
  [/shirt/i, 'Apparel - Shirts'],
];

/** The choice the loader wrote into a rule's notes. Fee category names contain commas, so only the known suffixes are cut. */
export const noteChoice = rule => String(rule?.notes || '').split(': ')[1]?.replace(/, (referral fee waived|IXD)$/, '') || null;

/** { <master category>: <Amazon fee category> } as recorded on the loaded referral rules. */
export function feeCategoryMap(rules) {
  const map = {};
  for (const rule of rules || []) {
    if (rule.source !== PUBLISHED_SOURCE || rule.fee_code !== 'commission') continue;
    const found = noteChoice(rule);
    if (AMAZON_FEE_CATEGORIES[found]) map[rule.category] = found;
  }
  return map;
}

export function suggestFeeCategory(masterCategory) {
  const hit = SUGGESTIONS.find(([pattern]) => pattern.test(String(masterCategory || '')));
  return hit ? hit[1] : null;
}

const dayBefore = date => new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

/**
 * The rule rows for one seller. `categoryMap` is { <master category>: <Amazon fee category> };
 * a master category left out gets no referral or FBA closing rule, so it reads "not configured".
 */
export function buildPublishedRules({ stepLevel, categoryMap = {}, fbaNetwork = 'fc' }) {
  if (!STEP_LEVELS.includes(stepLevel)) throw new Error(`STEP level must be one of ${STEP_LEVELS.join(', ')}`);
  if (!FBA_NETWORKS.includes(fbaNetwork)) throw new Error(`FBA network must be one of ${FBA_NETWORKS.join(', ')}`);
  const mapped = Object.entries(categoryMap).filter(([, feeCategory]) => feeCategory);
  if (!mapped.length) throw new Error('Map at least one product category to an Amazon fee category');

  const { effectiveFrom, closingRevisedOn, capturedOn } = AMAZON_CARD_SOURCE;
  const rules = [];
  const add = rule => rules.push({
    program: 'ALL', category: 'ALL', calculation_basis: 'per_unit', price_min: 0, price_max: 999999,
    weight_slab: null, shipping_zone: null, start_date: effectiveFrom, end_date: null, ...rule,
    notes: `Amazon.in published card ${capturedOn}${rule.notes ? `: ${rule.notes}` : ''}`,
  });

  // fees: one per CLOSING_BANDS entry, at today's rates; the earlier period is today's minus the published increase.
  const addClosing = (program, category, fees) => CLOSING_BANDS.forEach(([price_min, price_max], i) => {
    const base = { fee_code: 'fixed_closing_fee', program, category, price_min, price_max };
    add({ ...base, rate: fees[i], start_date: closingRevisedOn });
    add({ ...base, rate: fees[i] - (price_max <= 500 ? 1 : 3), end_date: dayBefore(closingRevisedOn) });
  });

  for (const [category, feeCategory] of mapped) {
    const card = AMAZON_FEE_CATEGORIES[feeCategory];
    if (!card) throw new Error(`Unknown Amazon fee category: ${feeCategory}`);
    const [percent, low, mid] = card;
    const referral = { fee_code: 'commission', category, calculation_basis: 'percent_of_sale' };
    add({ ...referral, rate: 0, price_max: REFERRAL_WAIVER_UP_TO, notes: `${feeCategory}, referral fee waived` });
    add({ ...referral, rate: Number((percent / 100).toFixed(6)), price_min: REFERRAL_WAIVER_UP_TO + 0.01, notes: feeCategory });
    addClosing('FBA', category, [FC_CLOSING[low], FC_CLOSING[mid], ...FC_CLOSING_ABOVE_500]);
    const refunds = REFUND_FEES[isApparelOrShoes(feeCategory) ? 'apparelAndShoes' : 'other'][stepLevel];
    CLOSING_BANDS.forEach(([price_min, price_max], i) => add({ fee_code: 'refund_fee', category, price_min, price_max, rate: refunds[i], notes: `${stepLevel} STEP level` }));
  }

  addClosing('FLEX', 'ALL', FLEX_CLOSING);
  // shortcut: ₹17 covers items up to 1 kg; add weight bands when heavier items are sold through FBA.
  add({ fee_code: 'fba_pick_pack', program: 'FBA', weight_slab: '0-1', rate: PICK_PACK_UP_TO_1KG });

  const fbaCard = fbaNetwork === 'ixd' ? WEIGHT_HANDLING.IXD : WEIGHT_HANDLING.FBA;
  const level = `${stepLevel} STEP level${fbaNetwork === 'ixd' ? ', IXD' : ''}`;
  for (const [program, card] of [['FBA', fbaCard], ['FLEX', WEIGHT_HANDLING.FLEX]]) {
    for (const [zone, [half, one, two]] of Object.entries(card[stepLevel])) {
      // shortcut: slabs stop at 5 kg; heavier shipments read "not configured".
      const extra = card.perKg[zone];
      const slabs = [['0-0.5', half], ['0.5-1', one], ['1-2', two], ['2-3', two + extra], ['3-4', two + 2 * extra], ['4-5', two + 3 * extra]];
      for (const [weight_slab, rate] of slabs) {
        add({ fee_code: 'fba_weight_handling', program, calculation_basis: 'per_order_line', weight_slab, shipping_zone: zone || null, rate, notes: program === 'FBA' ? level : `${stepLevel} STEP level` });
      }
    }
  }
  return rules.map(rule => ({ ...rule, tax_rate: 0.18 }));
}
