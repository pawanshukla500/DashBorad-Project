import test from 'node:test';
import assert from 'node:assert/strict';
import { routeNamesSearch, submitFsnSearch } from '../fsnSearchWait.js';

const search = { fsn: 'FABG4NS3EJ4ZMXES', marketplace: 'flipkart', fulfilment: 'fbf' };
const routeFor = query => `#dashboard/payments/rate-card?query=${encodeURIComponent(JSON.stringify(query))}`;
const acceptedRoute = routeFor({ fsn: search.fsn, marketplace: search.marketplace, fulfillment: search.fulfilment });
const noPause = async () => {};

// A search driver whose widget can lose the typed FSN (`inputLostOn`, 1-based typing attempt) and whose route
// names the search only from read `routeAcceptedFrom` onwards, counted per submission.
function widgetDriver({ inputLostOn = [], enterIgnoredOn = [], routeAcceptedAfter = 0 } = {}) {
  const calls = { type: 0, enter: 0, read: 0 };
  let value = '';
  let submissions = 0;
  let submitted = false;
  return {
    calls,
    driver: {
      async clearInput() { value = ''; },
      async typeFsn() { calls.type += 1; value = inputLostOn.includes(calls.type) ? '' : search.fsn; },
      async readInput() { return value; },
      async pressEnter() {
        calls.enter += 1;
        submissions += 1;
        submitted = !enterIgnoredOn.includes(calls.enter) && value === search.fsn;
        return true;
      },
      async readRoute() {
        calls.read += 1;
        return submitted && submissions > 0 && calls.read > routeAcceptedAfter ? acceptedRoute : '#dashboard/payments/rate-card';
      }
    }
  };
}

test('a search the widget accepts first time needs one type, one Enter and no retry', async () => {
  const { driver, calls } = widgetDriver({ routeAcceptedAfter: 2 });
  assert.deepEqual(await submitFsnSearch(driver, search, { pause: noPause }), { accepted: true, attempts: 1, route: acceptedRoute });
  assert.deepEqual(calls, { type: 1, enter: 1, read: 3 });
});

test('a widget that resets the typed FSN is typed again before Enter', async () => {
  const { driver, calls } = widgetDriver({ inputLostOn: [1], routeAcceptedAfter: 0 });
  const result = await submitFsnSearch(driver, search, { pause: noPause });
  assert.equal(result.accepted, true);
  assert.equal(result.attempts, 2);
  assert.equal(calls.type, 2);
  assert.equal(calls.enter, 1, 'Enter is pressed only once the field holds the FSN');
});

test('an Enter the widget ignores is pressed again on the next attempt', async () => {
  const { driver, calls } = widgetDriver({ enterIgnoredOn: [1], routeAcceptedAfter: 0 });
  const result = await submitFsnSearch(driver, search, { polls: 3, pause: noPause });
  assert.equal(result.accepted, true);
  assert.equal(result.attempts, 2);
  assert.equal(calls.enter, 2);
});

test('a search the route never names is refused after the bounded attempts, with the last route seen', async () => {
  const { driver, calls } = widgetDriver({ routeAcceptedAfter: Infinity });
  const result = await submitFsnSearch(driver, search, { attempts: 3, polls: 2, pause: noPause });
  assert.equal(result.accepted, false);
  assert.equal(result.attempts, 3);
  assert.equal(result.route, '#dashboard/payments/rate-card');
  assert.equal(calls.enter, 3);
});

test('a route that changes only after real time passes is accepted once it does', async () => {
  const started = Date.now();
  const driver = {
    async clearInput() {},
    async typeFsn() {},
    async readInput() { return search.fsn; },
    async pressEnter() {},
    async readRoute() { return Date.now() - started >= 300 ? acceptedRoute : '#dashboard/payments/rate-card'; }
  };
  const result = await submitFsnSearch(driver, search, { pollIntervalMs: 100, pause: ms => new Promise(resolve => setTimeout(resolve, ms)) });
  assert.equal(result.accepted, true);
  assert.ok(Date.now() - started >= 300, 'the search must wait for the route, not check once');
});

test('the route must name this FSN, channel and fulfilment', () => {
  assert.equal(routeNamesSearch(acceptedRoute, search), true);
  assert.equal(routeNamesSearch(routeFor({ fsn: search.fsn, marketplace: 'flipkart', fulfillment: 'non-fbf' }), search), false);
  assert.equal(routeNamesSearch(routeFor({ fsn: 'ANOTHERFSN0000000', marketplace: 'flipkart', fulfillment: 'fbf' }), search), false);
  assert.equal(routeNamesSearch('#dashboard/payments/rate-card', search), false);
  assert.equal(routeNamesSearch('#dashboard/payments/rate-card?query=%7Bbroken', search), false);
});
