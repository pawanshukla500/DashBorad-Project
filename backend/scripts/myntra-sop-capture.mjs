// Myntra SOP screenshot capture: the operator logs in manually in the visible
// Chrome window this script opens; once the portal boot API confirms the
// expected seller, the script waits for a GO file and then tours Reports,
// screenshotting each screen and recording every visible button's box (as %
// of the viewport) so the SOP highlight boxes come from the real screen.
// Usage: node scripts/myntra-sop-capture.mjs --account=myntra_vb|myntra_ej
// Signal files live in .runtime/myntra-sop-capture/ (status-<account>.json,
// <account>.go). Screenshots + manifest.json land in
// frontend/src/assets/sop/myntra/. No credentials are read or stored here;
// the login profile persists under .runtime/ so re-runs skip the login.
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer';

const SELLERS = { myntra_vb: '10708', myntra_ej: '45833' };
const account = (process.argv.find(a => a.startsWith('--account=')) || '--account=myntra_vb').split('=')[1];
const expected = SELLERS[account];
if (!expected) { console.error(`Unknown account ${account}`); process.exit(1); }

const root = path.resolve(process.cwd(), '..');
const signalDir = path.join(root, '.runtime', 'myntra-sop-capture');
const profileDir = path.join(signalDir, `profile-${account}`);
const outDir = path.join(root, 'frontend', 'src', 'assets', 'sop', 'myntra');
fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(outDir, { recursive: true });
const statusFile = path.join(signalDir, `status-${account}.json`);
const goFile = path.join(signalDir, `${account}.go`);
const setStatus = state => fs.writeFileSync(statusFile, JSON.stringify({ account, sellerId: expected, state, at: new Date().toISOString() }, null, 2));
const sleep = ms => new Promise(r => setTimeout(r, ms));

const browser = await puppeteer.launch({
  headless: false,
  userDataDir: profileDir,
  defaultViewport: { width: 1440, height: 900 },
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--window-size=1440,960'],
});
const page = (await browser.pages())[0] || await browser.newPage();
await page.goto('https://partnerportal.myntra.com/', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
console.log(`[sop-capture] Chrome is open. Log in manually as seller ${expected} (${account}), then wait for LOGGED_IN.`);
setStatus('waiting-login');

// Same boot check as the desktop Worker: only the expected seller counts.
let sellerId = '';
for (let i = 0; i < 200 && sellerId !== expected; i++) {
  sellerId = await page.evaluate(async () => {
    try {
      const res = await fetch('https://partnersapi.myntrainfo.com/api/boot/partners', { credentials: 'include' });
      const boot = await res.json();
      return String(boot?.session?.sellerId || '');
    } catch { return ''; }
  }).catch(() => '');
  if (sellerId !== expected) await sleep(3000);
}
if (sellerId !== expected) { console.error('[sop-capture] Login timed out or wrong account.'); setStatus('login-timeout'); await browser.close(); process.exit(1); }
console.log(`[sop-capture] LOGGED_IN seller=${sellerId}. Waiting for GO file: ${goFile}`);
setStatus('ready');

for (let i = 0; i < 1800 && !fs.existsSync(goFile); i++) await sleep(1000);
if (!fs.existsSync(goFile)) { console.error('[sop-capture] GO timeout.'); setStatus('go-timeout'); await browser.close(); process.exit(1); }
setStatus('touring');

const manifest = { account, sellerId, capturedAt: new Date().toISOString(), screens: [] };
async function visibleButtons() {
  return page.evaluate(() => [...document.querySelectorAll('a, button, [role="tab"], [role="menuitem"]')]
    .map(el => {
      const r = el.getBoundingClientRect();
      return { text: (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60), box: r.width && r.height ? { x: Math.round(r.x / innerWidth * 1000) / 10, y: Math.round(r.y / innerHeight * 1000) / 10, w: Math.round(r.width / innerWidth * 1000) / 10, h: Math.round(r.height / innerHeight * 1000) / 10 } : null };
    }).filter(b => b.text && b.box && b.box.x < 100 && b.box.y < 100 && b.box.x + b.box.w > 0 && b.box.y + b.box.h > 0));
}
// `menu` names the items of an open menu: the picture is cut to them and the
// left nav, because the dashboard behind the menu shows live sales figures.
async function shot(name, menu) {
  const file = `${name}.png`;
  const buttons = await visibleButtons().catch(() => []);
  let clip;
  if (menu) {
    const boxes = menu.map(text => buttons.find(b => b.text === text)?.box);
    if (boxes.includes(undefined)) { console.log(`[sop-capture] MISS menu items, no ${file} taken`); return; }
    const { width, height } = page.viewport();
    const top = Math.min(...boxes.map(b => b.y)) / 100 * height;
    clip = { x: 0, y: top, width: Math.max(...boxes.map(b => b.x + b.w)) / 100 * width, height: Math.max(...boxes.map(b => b.y + b.h)) / 100 * height - top };
  }
  await page.screenshot({ path: path.join(outDir, file), clip });
  manifest.screens.push({ file, clip, url: page.url(), title: await page.title().catch(() => ''), buttons });
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(`[sop-capture] shot ${file} (${buttons.length} buttons) ${page.url()}`);
}
// Verified live navigation (VB session, Dec 2026): left nav Reports expands
// to Operational Reports / Payment Reports / Stock Movement Report.
// Operational Reports (/Reports/ops-reports) generates Seller_Orders_Report
// and Seller_Returns_Report; Payment Reports is the Financial Report page
// (/Reports/seller-reports). Payments Summary holds live amounts, so it is
// never screenshotted for the SOP (repo rule: navigation/request/download
// screens only, no metric data).
async function visibleBoxOf(text, maxX = 2000) {
  return page.evaluate((t, mx) => {
    const els = [...document.querySelectorAll('div,span,li,a,button')].filter(e => { const r = e.getBoundingClientRect(); return (e.innerText || '').trim() === t && r.width > 0 && r.height > 0 && r.x < mx; });
    if (!els.length) return null;
    els.sort((a, c) => a.getBoundingClientRect().width - c.getBoundingClientRect().width);
    const r = els[0].getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }, text, maxX).catch(() => null);
}
async function clickVisible(text, maxX) {
  const box = await visibleBoxOf(text, maxX);
  if (!box) { console.log(`[sop-capture] MISS ${text}`); return false; }
  await page.mouse.click(box.x, box.y);
  await page.waitForNetworkIdle({ timeout: 15000 }).catch(() => {});
  await sleep(2500);
  console.log(`[sop-capture] clicked ${text} → ${page.url()}`);
  return true;
}
async function gotoDashboard() {
  await page.goto('https://partners.myntrainfo.com/Dashboard?tab=overview', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  await sleep(5000);
}

await gotoDashboard();
if (await clickVisible('Reports', 340)) await shot('myntra-reports-menu', ['Operational Reports', 'Payment Reports', 'Stock Movement Report']);
if (await clickVisible('Operational Reports')) {
  await shot('myntra-operational-reports');
  const rep = await page.evaluate(() => {
    const el = [...document.querySelectorAll('div,span,label')].find(e => (e.innerText || '').trim() === 'REPORT');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + 60, y: r.y + 34 };
  }).catch(() => null);
  if (rep) {
    await page.mouse.click(rep.x, rep.y);
    await sleep(2000);
    await shot('myntra-report-dropdown');
    await page.keyboard.press('Escape').catch(() => {});
  }
}
await gotoDashboard();
await clickVisible('Reports', 340);
if (await clickVisible('Payment Reports')) await shot('myntra-financial-report');
fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
console.log('[sop-capture] DONE', outDir);
setStatus('done');
await browser.close();
