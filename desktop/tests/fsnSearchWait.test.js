import test from 'node:test';
import assert from 'node:assert/strict';
import { waitForFsnSearchAccepted } from '../fsnSearchWait.js';

const search = { fsn: 'FABG4NS3EJ4ZMXES', marketplace: 'flipkart', fulfilment: 'fbf' };
const routeFor = query => `#dashboard/payments/rate-card?query=${encodeURIComponent(JSON.stringify(query))}`;
const acceptedRoute = routeFor({ fsn: search.fsn, marketplace: search.marketplace, fulfillment: search.fulfilment });

// A page whose route names the searched FSN only from check `acceptedAfter` onwards, as a slow search does.
function slowSearchPage(acceptedAfter, route = acceptedRoute) {
  let checks = 0;
  return {
    checks: () => checks,
    async evaluate(fn, ...args) {
      checks += 1;
      globalThis.location = { hash: checks > acceptedAfter ? route : '#dashboard/payments/rate-card' };
      return fn(...args);
    }
  };
}

test('a search whose route updates a few checks late is still accepted', async t => {
  t.after(() => { delete globalThis.location; });
  const pauses = [];
  const page = slowSearchPage(3);
  assert.equal(await waitForFsnSearchAccepted(page, search, { pause: async ms => { pauses.push(ms); } }), true);
  assert.equal(page.checks(), 4);
  assert.deepEqual(pauses, [500, 500, 500]);
});

test('a route that changes only after real time passes is accepted once it does', async t => {
  t.after(() => { delete globalThis.location; });
  const started = Date.now();
  const page = {
    async evaluate(fn, ...args) {
      globalThis.location = { hash: Date.now() - started >= 300 ? acceptedRoute : '#dashboard/payments/rate-card' };
      return fn(...args);
    }
  };
  assert.equal(await waitForFsnSearchAccepted(page, search, { intervalMs: 100 }), true);
  assert.ok(Date.now() - started >= 300, 'the search must wait for the route, not check once');
});

test('a search the route never names is refused after a bounded number of checks', async t => {
  t.after(() => { delete globalThis.location; });
  const page = slowSearchPage(Infinity);
  assert.equal(await waitForFsnSearchAccepted(page, search, { attempts: 5, pause: async () => {} }), false);
  assert.equal(page.checks(), 5);
});

test('the route must name this FSN, channel and fulfilment', async t => {
  t.after(() => { delete globalThis.location; });
  const otherFulfilment = slowSearchPage(0, routeFor({ fsn: search.fsn, marketplace: 'flipkart', fulfillment: 'non-fbf' }));
  assert.equal(await waitForFsnSearchAccepted(otherFulfilment, search, { attempts: 2, pause: async () => {} }), false);
  const otherFsn = slowSearchPage(0, routeFor({ fsn: 'ANOTHERFSN0000000', marketplace: 'flipkart', fulfillment: 'fbf' }));
  assert.equal(await waitForFsnSearchAccepted(otherFsn, search, { attempts: 2, pause: async () => {} }), false);
});
