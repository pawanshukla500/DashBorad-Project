/**
 * Cross-Platform Chrome & Chromium Binary Resolver
 * 
 * Accurately discovers Google Chrome, Chromium, Brave, or Edge across:
 * - Windows (Program Files, LocalAppData)
 * - Linux (/usr/bin, /snap/bin, $PATH, which)
 * - macOS (/Applications)
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execSync } from 'child_process';

export function getChromeExecutablePath() {
  // 1. Explicit override from environment
  if (process.env.PUPPETEER_EXECUTABLE_PATH && fs.existsSync(process.env.PUPPETEER_EXECUTABLE_PATH)) {
    return process.env.PUPPETEER_EXECUTABLE_PATH;
  }
  if (process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN)) {
    return process.env.CHROME_BIN;
  }

  const isWin = process.platform === 'win32';
  const isMac = process.platform === 'darwin';
  const localAppData = process.env.LOCALAPPDATA || '';

  // 2. Windows standard paths
  const winPaths = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(localAppData, 'Google\\Chrome\\Application\\chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    path.join(localAppData, 'Microsoft\\Edge\\Application\\msedge.exe')
  ];

  // 3. Linux standard paths
  const linuxPaths = [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/usr/bin/brave-browser',
    '/usr/bin/microsoft-edge',
    '/usr/bin/microsoft-edge-stable'
  ];

  // 4. macOS standard paths
  const macPaths = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
  ];

  const possiblePaths = isWin ? winPaths : isMac ? macPaths : linuxPaths;
  const found = possiblePaths.find(p => {
    try {
      return Boolean(p && fs.existsSync(p));
    } catch {
      return false;
    }
  });

  if (found) return found;

  // 5. Dynamic fallback for Unix via `which`
  if (!isWin) {
    for (const binName of ['google-chrome', 'google-chrome-stable', 'chromium-browser', 'chromium', 'brave']) {
      try {
        const stdout = execSync(`which ${binName} 2>/dev/null`, { encoding: 'utf8' }).trim();
        if (stdout && fs.existsSync(stdout)) {
          return stdout;
        }
      } catch {}
    }
  }

  // 6. Chrome for Testing in the puppeteer cache (no system Chrome, e.g. a Linux worker PC)
  const cached = findCachedChromeForTesting();
  if (cached) return cached;

  // Final fallback string
  if (isWin) return 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  if (isMac) return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  return '/usr/bin/google-chrome';
}

const MAC_ARM = 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const MAC_X64 = 'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
// Binaries this machine can run, best first: an Intel Mac cannot run an arm64 build, while an
// Apple Silicon Mac runs its own build or an x64 one under Rosetta.
const chromeForTestingBinaries = (platform, arch) => ({
  linux: ['chrome-linux64/chrome'],
  win32: ['chrome-win64\\chrome.exe', 'chrome-win32\\chrome.exe'],
  darwin: arch === 'arm64' ? [MAC_ARM, MAC_X64] : [MAC_X64],
})[platform] || [];

const versionParts = name => (name.split('-').pop() || '').split('.').map(n => Number.parseInt(n, 10) || 0);
const newerFirst = (a, b) => {
  const [x, y] = [versionParts(a), versionParts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((y[i] || 0) !== (x[i] || 0)) return (y[i] || 0) - (x[i] || 0);
  return 0;
};

/**
 * Newest Chrome for Testing installed by puppeteer (`<cache>/chrome/<platform>-<version>/...`),
 * or null. The cache is PUPPETEER_CACHE_DIR, else ~/.cache/puppeteer.
 */
export function findCachedChromeForTesting({ platform = process.platform, arch = process.arch, cacheDir, homeDir } = {}) {
  // os.homedir() is USERPROFILE on Windows (where puppeteer caches), even under Git Bash's HOME.
  const home = homeDir || os.homedir();
  const root = path.join(cacheDir || process.env.PUPPETEER_CACHE_DIR || path.join(home, '.cache', 'puppeteer'), 'chrome');
  const binaries = chromeForTestingBinaries(platform, arch);
  let versions = [];
  try {
    versions = fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort(newerFirst);
  } catch {
    return null;
  }
  for (const version of versions) {
    for (const binary of binaries) {
      const candidate = path.join(root, version, ...binary.split(/[\\/]/));
      try {
        if (fs.existsSync(candidate)) return candidate;
      } catch {}
    }
  }
  return null;
}
