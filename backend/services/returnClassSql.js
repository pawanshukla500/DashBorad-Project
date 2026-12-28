// One return taxonomy for every report: each return falls in exactly one class
// and one QC state, so the parts always add up to the total.
import { MYNTRA_SYNTHESIZED_RETURN_REASONS } from './myntraSettlementReportingRollups.js';

export const RETURN_CLASS_LABELS = Object.freeze({
  customer: 'Customer return',
  courier: 'Courier return (RTO)',
  pre_dispatch: 'Cancelled before dispatch',
  request_cancelled: 'Return request cancelled',
  exchange: 'Exchange or replacement',
  unclassified: 'Type not recognised',
});

/**
 * Which row speaks for an Amazon order item that has several (one per unit or RMA): the newest, and of rows tied on both
 * dates the one stored last. Every "latest Amazon return" pick uses it, so they cannot disagree or change between runs.
 */
export const latestAmazonReturnSql = (r = '') => {
  const p = r && `${r}.`;
  return `${p}return_date_time DESC NULLS LAST, ${p}uploaded_at DESC, ${p}id DESC`;
};

const type = r => `LOWER(TRIM(COALESCE(${r}.return_type, '')))`;
const preDispatch = r => `(${r}.marketplace = 'myntra' AND ${r}.return_reason IN (${MYNTRA_SYNTHESIZED_RETURN_REASONS.map(v => `'${v}'`).join(', ')}))`;
const requestCancelled = r => `LOWER(TRIM(${r}.return_status)) IN ('cancelled', 'canceled')`;

/** The class of return `r` (order_returns / returns alias): a key of RETURN_CLASS_LABELS. */
export const returnClassSql = (r = 'ret') => `CASE
  WHEN ${preDispatch(r)} THEN 'pre_dispatch'
  WHEN ${requestCancelled(r)} THEN 'request_cancelled'
  WHEN ${type(r)} ~ '(exchange|replace)' THEN 'exchange'
  WHEN ${type(r)} LIKE '%customer%' OR ${type(r)} = 'return' THEN 'customer'
  WHEN ${type(r)} ~ '(courier|rto)' THEN 'courier'
  ELSE 'unclassified' END`;

// The condition checked at receipt, else the pickup verification. "did_not_pass" reads as "did not pass": to PostgreSQL an
// underscore is a letter, so a word after one has no word start.
const condition = r => `TRANSLATE(LOWER(COALESCE(NULLIF(TRIM(${r}.final_condition), ''), NULLIF(TRIM(${r}.primary_pv_output), ''), '')), '_-', '  ')`;
const NEGATED_DAMAGE = String.raw`\m(un|non|not|no|without) *(damag|defect)[a-z]*`;
// "Not good", "non-sellable", "not in good condition"; but not "not damaged, good".
const NEGATED_GOOD = String.raw`\m(not|non|no) *((in|of|a|an|very|any) +)*(good|sellable|pass)`;

/**
 * QC state of return `r`: not_applicable (nothing comes back), pending, bad,
 * good or unclassified. "Undamaged", "not damaged" and "non-defective" are good.
 */
export const returnQcSql = (r = 'ret') => `CASE
  WHEN ${preDispatch(r)} OR ${requestCancelled(r)} THEN 'not_applicable'
  WHEN ${condition(r)} = '' THEN 'pending'
  WHEN ${condition(r)} ~ '(reject|fail|bad|scrap|unsell|expired)' OR ${condition(r)} ~ '${NEGATED_GOOD}' THEN 'bad'
  WHEN ${condition(r)} ~ '(damag|defect)' THEN
    CASE WHEN REGEXP_REPLACE(${condition(r)}, '${NEGATED_DAMAGE}', '', 'g') ~ '(damag|defect)' THEN 'bad' ELSE 'good' END
  WHEN ${condition(r)} ~ '(good|sellable|pass|new|unopened)' THEN 'good'
  ELSE 'unclassified' END`;
