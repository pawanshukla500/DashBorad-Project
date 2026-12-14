import fs from 'node:fs';
import path from 'node:path';

// The Seller Hub session as the web app shows it: states, counts, cookie names and expiries.
// Cookie values are never written here, so the report can be sent to the server with every heartbeat.
export const SESSION_REPORT_FILE = 'seller-hub-session.json';
const MAX_COOKIES = 60;

export function sanitizeCookies(cookies = []) {
  return (Array.isArray(cookies) ? cookies : []).slice(0, MAX_COOKIES).map(cookie => {
    const expires = Number(cookie?.expires);
    const persistent = Number.isFinite(expires) && expires > 0;
    return {
      name: String(cookie?.name || '').slice(0, 120),
      domain: String(cookie?.domain || '').slice(0, 120),
      expires: persistent ? new Date(expires * 1000).toISOString() : null,
      session: !persistent
    };
  });
}

// Best effort: a report that cannot be written must never fail a scrape or a sign-in.
export function writeSellerHubSessionReport(dir, { profileState, cookies = [], now = new Date() } = {}) {
  try {
    const report = {
      profileState: String(profileState || 'unknown').slice(0, 40),
      checkedAt: now.toISOString(),
      cookieCount: Array.isArray(cookies) ? cookies.length : 0,
      cookies: sanitizeCookies(cookies)
    };
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, SESSION_REPORT_FILE);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(report), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
    return report;
  } catch {
    return null;
  }
}

export function readSellerHubSessionReport(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, SESSION_REPORT_FILE), 'utf8'));
  } catch {
    return null;
  }
}
