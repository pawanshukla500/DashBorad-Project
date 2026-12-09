import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const uiPath = name => new URL(`../ui/${name}`, import.meta.url);
const sandbox = { window: {}, console };
vm.runInNewContext(fs.readFileSync(uiPath('reviewHelpers.js'), 'utf8'), sandbox);
const helpers = sandbox.window.rateCardReviewHelpers;

test('each review row takes the highlight of its diff change type', () => {
  assert.equal(helpers.rowClass({ changeType: 'ADDED' }), 'hl-added');
  assert.equal(helpers.rowClass({ changeType: 'MODIFIED' }), 'hl-changed');
  assert.equal(helpers.rowClass({ changeType: 'REMOVED' }), 'hl-removed');
  assert.equal(helpers.rowClass({ changeType: 'UNCHANGED' }), '');
  assert.equal(helpers.rowClass({}), '');
  assert.equal(helpers.rowClass(null), '');
});

test('a flagged anomaly keeps its amber highlight whatever changed', () => {
  assert.equal(helpers.rowClass({ anomaly: true, changeType: 'MODIFIED' }), 'row-anomaly');
  assert.equal(helpers.rowClass({ anomaly: true, changeType: 'ADDED' }), 'row-anomaly');
  assert.equal(helpers.rowClass({ anomaly: true }), 'row-anomaly');
});

test('the review table, stylesheet and legend use the same highlight classes', () => {
  const renderer = fs.readFileSync(uiPath('renderer.js'), 'utf8');
  assert.equal(renderer.split('changeType: change?.changeType').length - 1, 5, 'every card row carries its change type');
  assert.match(renderer, /changeType: change\.changeType/);
  assert.match(renderer, /changeType: anom\.changeType/);
  assert.match(renderer, /window\.rateCardReviewHelpers\?\.rowClass\(r\)/);
  const css = fs.readFileSync(uiPath('style.css'), 'utf8');
  for (const cls of ['row-anomaly', 'hl-added', 'hl-changed', 'hl-removed']) {
    assert.match(css, new RegExp(`tr\\.${cls}\\b`), `${cls} needs a style`);
  }
  assert.match(fs.readFileSync(uiPath('index.html'), 'utf8'), /id="diff-highlight-legend"/);
});
