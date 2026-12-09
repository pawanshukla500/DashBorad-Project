import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { getChromeExecutablePath } from '../chromeFinder.js';

// The review table's highlight rows, as real Chrome computes them from the shipped style.css.
const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');
const chromePath = (() => { try { const found = getChromeExecutablePath(); return fs.existsSync(found) ? found : null; } catch { return null; } })();
if (!chromePath && process.env.CI) throw new Error('Chrome is required for the review highlight style test on CI; install it or fix desktop/chromeFinder.js.');
const skip = chromePath ? false : 'no Chrome executable found for the review highlight style test';
const css = fs.readFileSync(new URL('../ui/style.css', import.meta.url), 'utf8');
const rows = ['row-anomaly', 'hl-added', 'hl-changed', 'hl-removed'];
const html = `<!doctype html><html data-theme="light"><head><style>${css}</style></head><body><table class="data-table"><tbody>${rows.map(cls => `<tr class="${cls}"><td>${cls}</td></tr>`).join('')}</tbody></table></body></html>`;
const LIGHT = { 'row-anomaly': [245, 158, 11, 0.08], 'hl-added': [16, 185, 129, 0.1], 'hl-changed': [59, 130, 246, 0.08], 'hl-removed': [239, 68, 68, 0.08] };
const DARK = { 'row-anomaly': [245, 158, 11, 0.16], 'hl-added': [16, 185, 129, 0.18], 'hl-changed': [59, 130, 246, 0.16], 'hl-removed': [239, 68, 68, 0.16] };

function assertColour(actual, [r, g, b, alpha], label) {
  const [ar, ag, ab, aa] = actual.match(/[\d.]+/g).map(Number);
  assert.deepEqual([ar, ag, ab], [r, g, b], `${label}: ${actual}`);
  assert.ok(Math.abs(aa - alpha) < 0.005, `${label}: ${actual}`);
}

test('each review highlight keeps its change colour in light and dark themes, and under hover', { skip }, async t => {
  const browser = await puppeteer.launch({ executablePath: chromePath, headless: 'new', args: ['--no-sandbox', '--disable-gpu'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(html);
  const rowColour = cls => page.$eval(`tr.${cls}`, node => getComputedStyle(node).backgroundColor);
  const cellColour = cls => page.$eval(`tr.${cls} td`, node => getComputedStyle(node).backgroundColor);
  for (const [theme, colours] of [['light', LIGHT], ['dark', DARK]]) {
    await page.evaluate(name => document.documentElement.setAttribute('data-theme', name), theme);
    for (const cls of rows) assertColour(await rowColour(cls), colours[cls], `${theme} ${cls}`);
  }
  for (const cls of rows) {
    await page.hover(`tr.${cls} td`);
    assert.equal(await cellColour(cls), 'rgba(0, 0, 0, 0)', `${cls}: the cell must not paint over the row tint on hover`);
    assertColour(await rowColour(cls), DARK[cls], `${cls} row tint under hover`);
  }
});
