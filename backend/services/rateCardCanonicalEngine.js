import { getPool } from '../db/index.js';
import { planRateCardChanges } from './rateCardObservationPlan.js';

export const roundCurrency = value => Number(Number(value).toFixed(2));
export const roundRate = value => Number(Number(value).toFixed(6));

// The comparison only reads, so a connection that breaks part-way through is replayed on a new connection.
const COMPARE_RETRY_DELAYS_MS = [300, 1200];
const isDatabaseUnavailable = error => error?.name === 'DatabaseUnavailableError';

export async function compareScrapedRatesWithActive(observations, options = {}) {
  const { marketplace = 'flipkart', sellerAccount = 'default',
    effectiveDate = observations?.[0]?.effectiveDate || new Date().toISOString().slice(0, 10), dbClient = null, complete = false } = options;
  const plan = client => planRateCardChanges(client, observations, { marketplace, sellerAccount, effectiveDate, complete });
  if (dbClient) return plan(dbClient);
  for (let attempt = 0; ; attempt++) {
    const client = await getPool().connect();
    try {
      const result = await plan(client);
      client.release();
      return result;
    } catch (error) {
      client.release(error);
      if (!isDatabaseUnavailable(error) || attempt >= COMPARE_RETRY_DELAYS_MS.length) throw error;
      await new Promise(resolve => setTimeout(resolve, COMPARE_RETRY_DELAYS_MS[attempt]));
    }
  }
}
