/**
 * Amazon "IMPORTANT: Event Waiver" e-mails (IN-Seller-Promotions@amazon.com).
 *
 * The admin pastes one or many e-mails on Rate Cards → Amazon; each table row becomes a
 * waiver. No mail, no waiver: nothing here is seeded, and the negotiated rates stay in the
 * database, never in this repository. See docs/AMAZON_RATE_CARD.md.
 */
import { AMAZON_FEE_CATEGORIES } from './amazonPublishedRateCard.js';

const FEE_LINE = /^(referral|weight\s*handling)\s*fees?$/i;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DATE_PART = "(\\d{1,2})\\s*[a-z]*[\\s,]+([a-z]{3})[a-z]*[\\s,'’]*(\\d{4})";
const PERIOD = new RegExp(`${DATE_PART}\\s*(?:till|to|-)\\s*${DATE_PART}`, 'i');
const NO_LIMIT = 999999999;

const categoryKey = value => String(value || '').toLowerCase().replace(/&/g, 'and').replace(/\s+/g, ' ').trim();
const CATEGORY_BY_KEY = new Map(Object.keys(AMAZON_FEE_CATEGORIES).map(name => [categoryKey(name), name]));

function isoDate(day, month, year) {
  const index = MONTHS.indexOf(month.toLowerCase());
  const date = new Date(Date.UTC(Number(year), index, Number(day)));
  return index >= 0 && date.getUTCMonth() === index ? date.toISOString().slice(0, 10) : null;
}

/** '(0 to 1000)', '>1000', '<=1000', '(300,500)' → [min, max] per item, or null. */
function priceBand(text) {
  const part = text.split(/item\s*price/i)[1];
  if (part == null) return null;
  const range = /(\d+(?:\.\d+)?)\s*(to|,)\s*(\d+(?:\.\d+)?)/i.exec(part);
  if (range) return [Number(range[1]) + (range[2] === ',' ? 0.01 : 0), Number(range[3])];
  const upTo = /<=\s*(\d+(?:\.\d+)?)/.exec(part);
  if (upTo) return [0, Number(upTo[1])];
  const above = />\s*(\d+(?:\.\d+)?)/.exec(part);
  return above ? [Number(above[1]) + 0.01, NO_LIMIT] : null;
}

function parseRow([categoryLine, feeLine, rateLine, brand, period]) {
  const category = CATEGORY_BY_KEY.get(categoryKey(categoryLine.split(/item\s*price/i)[0].replace(/[\s\-–(]+$/, '')));
  if (!category) return { reason: 'Unknown product category' };
  const band = priceBand(categoryLine);
  if (!band || band[1] < band[0]) return { reason: 'Item price range was not understood' };

  const referral = /^referral/i.test(feeLine);
  const percent = /^(\d+(?:\.\d+)?)\s*%(.*)$/.exec(rateLine || '');
  if (!percent || Number(percent[1]) > 100 || (!referral && !/st(an)?d/i.test(percent[2]))) return { reason: `Promotional rate "${rateLine || ''}" was not understood` };

  const dates = PERIOD.exec(period || '');
  const start_date = dates && isoDate(dates[1], dates[2], dates[3]);
  const end_date = dates && isoDate(dates[4], dates[5], dates[6]);
  if (!start_date || !end_date) return { reason: `Promotion period "${period || ''}" was not understood` };
  if (end_date < start_date) return { reason: `Promotion ends before it starts: "${period}"` };

  return {
    waiver: {
      fee_code: referral ? 'commission' : 'fba_weight_handling',
      fee_category: category,
      brand_name: String(brand || '').slice(0, 120) || null,
      price_min: band[0],
      price_max: band[1],
      rate: Number((Number(percent[1]) / 100).toFixed(6)),
      start_date,
      end_date,
    },
  };
}

/** Each fee-component cell anchors one row: category before it; rate, brand and period after it. */
export function parseWaiverEmails(text) {
  const cells = String(text || '').split(/[\r\n\t]+/).map(line => line.replace(/\*/g, '').trim()).filter(Boolean);
  const waivers = new Map();
  const rejected = new Map();
  cells.forEach((cell, i) => {
    if (i === 0 || !FEE_LINE.test(cell)) return;
    const row = parseRow([cells[i - 1], cell, cells[i + 1], cells[i + 2], cells[i + 3]]);
    if (row.waiver) waivers.set(Object.values(row.waiver).join('|'), row.waiver);
    else rejected.set(`${cells[i - 1]}|${cells[i + 1]}|${cells[i + 3]}`, { row: `${cells[i - 1]} · ${cell}`, reason: row.reason });
  });
  return { waivers: [...waivers.values()], rejected: [...rejected.values()] };
}

/** The waiver with the lowest promotional rate for this line, or null. Overlaps never add up. */
export function bestWaiver(waivers, { feeCode, feeCategory, unitPrice, orderDate }) {
  const date = String(orderDate || '').slice(0, 10);
  if (!date || !feeCategory) return null;
  return (waivers || [])
    .filter(w => w.fee_code === feeCode && categoryKey(w.fee_category) === categoryKey(feeCategory)
      && unitPrice >= Number(w.price_min) && unitPrice <= Number(w.price_max)
      && date >= String(w.start_date).slice(0, 10) && date <= String(w.end_date).slice(0, 10))
    .sort((a, b) => Number(a.rate) - Number(b.rate))[0] || null;
}
