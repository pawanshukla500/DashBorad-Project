import { createHash } from 'node:crypto';

// Seller Hub login helper: a small always-on-top pop-up showing the Flipkart login saved in
// ReconCentral while the Seller Hub sign-in waits. The password lives only in this module's
// memory while the pop-up is open; it is never logged, written to disk or sent to the main window.

export const LOGIN_HELPER_CLIPBOARD_CLEAR_MS = 45_000;
export const LOGIN_HELPER_SIZE = { width: 320, height: 300 };
const FLIPKART_CHANNELS = new Set(['flipkart', 'shopsy', 'flipkart_shopsy', 'both']);
const digest = value => createHash('sha256').update(String(value)).digest('hex');

/**
 * One step of the sign-in wait: open on entering a Flipkart-family 'login_prompt', close once the wait ends.
 * 'navigating' happens inside a sign-in (Next, OTP pages), so it neither opens nor closes the pop-up.
 */
export function nextLoginHelperStep(waiting, { status, marketplace } = {}) {
  if (status === 'login_prompt') {
    if (waiting) return { waiting, action: null };
    return FLIPKART_CHANNELS.has(String(marketplace || '').toLowerCase()) ? { waiting: true, action: 'open' } : { waiting: false, action: null };
  }
  if (!waiting || status === 'navigating') return { waiting, action: null };
  return { waiting: false, action: 'close' };
}

export function createLoginHelper({
  BrowserWindow, screen, clipboard, ipcMain, preloadPath, htmlPath, loadAccount, revealPassword, theme = () => 'light',
  setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout
}) {
  let win = null;
  let generation = 0;
  let accountPromise = null;
  let account = null;
  let password = null;
  let clipboardTimer = null;
  let pendingClear = null;
  let clipboardWork = null;

  const isOpen = () => Boolean(win && !win.isDestroyed());
  const forget = () => { generation += 1; accountPromise = null; account = null; password = null; };

  // Clipboard calls are asynchronous: one at a time, so a clear can never overtake the copy it belongs to.
  function onClipboard(task) {
    const work = Promise.resolve(clipboardWork).then(task);
    const settled = work.catch(() => {}).then(() => { if (clipboardWork === settled) clipboardWork = null; });
    clipboardWork = settled;
    return work;
  }

  function handle(channel, handler) {
    ipcMain.handle(channel, async (event, ...args) => {
      if (!isOpen() || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
        return { success: false, error: 'Untrusted login helper sender.' };
      }
      try {
        return await handler(...args);
      } catch (error) {
        return { success: false, forbidden: error?.code === 'FORBIDDEN', error: error?.message || 'Request failed.' };
      }
    });
  }

  async function currentAccount() {
    const gen = generation;
    accountPromise ||= Promise.resolve().then(loadAccount);
    try {
      const loaded = await accountPromise;
      if (gen === generation) account = loaded;
      return loaded;
    } catch (error) {
      if (gen === generation) accountPromise = null; // a later Retry fetches again
      throw error;
    }
  }

  async function currentPassword() {
    if (password !== null) return password;
    const saved = await currentAccount();
    if (!saved?.hasPassword) throw new Error('No password is saved for this account in ReconCentral.');
    const gen = generation;
    const value = await revealPassword(saved.id);
    if (gen !== generation) throw new Error('The login helper was closed.');
    password = value;
    return value;
  }

  handle('login-helper:get-state', async () => {
    const saved = await currentAccount();
    return { success: true, account: saved && { label: saved.label, loginId: saved.loginId, hasPassword: saved.hasPassword } };
  });
  handle('login-helper:reveal', async () => ({ success: true, password: await currentPassword() }));
  handle('login-helper:copy', async field => {
    if (field !== 'login_id' && field !== 'password') return { success: false, error: 'Unknown field.' };
    const value = field === 'password' ? await currentPassword() : (await currentAccount())?.loginId;
    if (!value) return { success: false, error: 'Nothing to copy.' };
    // Keep only a hash: the timer must not hold the password after the pop-up closes.
    const copied = digest(value);
    clearTimeoutFn(clipboardTimer);
    pendingClear = () => {
      clipboardTimer = null;
      pendingClear = null;
      onClipboard(async () => { if (digest(await clipboard.readText()) === copied) await clipboard.writeText(''); }).catch(() => {});
    };
    clipboardTimer = setTimeoutFn(pendingClear, LOGIN_HELPER_CLIPBOARD_CLEAR_MS);
    await onClipboard(() => clipboard.writeText(value));
    return { success: true, clearsAfterSeconds: LOGIN_HELPER_CLIPBOARD_CLEAR_MS / 1000 };
  });
  handle('login-helper:close', async () => { close(); return { success: true }; });

  function open({ focus = false } = {}) {
    if (isOpen()) {
      if (focus) win.show(); else win.showInactive();
      return;
    }
    forget();
    const { workArea } = screen.getPrimaryDisplay();
    const { width, height } = LOGIN_HELPER_SIZE;
    const dark = theme() === 'dark';
    const created = new BrowserWindow({
      x: Math.round(workArea.x + workArea.width - width - 12),
      y: Math.round(workArea.y + (workArea.height - height) / 2),
      width, height, useContentSize: true, show: false, resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
      alwaysOnTop: true, autoHideMenuBar: true, title: 'Seller Hub saved login', backgroundColor: dark ? '#1e293b' : '#ffffff', // style.css --bg-card
      webPreferences: { preload: preloadPath, nodeIntegration: false, contextIsolation: true, sandbox: true }
    });
    win = created;
    created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    created.webContents.on('will-navigate', event => event.preventDefault());
    created.webContents.on('will-attach-webview', event => event.preventDefault());
    // Shown without taking focus from the Seller Hub sign-in unless the user opened it on demand.
    created.once('ready-to-show', () => { if (win === created) { if (focus) created.show(); else created.showInactive(); } });
    created.on('closed', () => { if (win === created) { win = null; forget(); dispose(); } });
    created.loadFile(htmlPath, { query: { theme: dark ? 'dark' : 'light' } });
  }

  function close() {
    if (isOpen()) win.close();
  }

  /**
   * Runs a pending clipboard clear now (pop-up closed, app quitting): a copied password must not outlive the app.
   * Returns a promise to wait for while clipboard work is unfinished, otherwise null.
   */
  function dispose() {
    if (pendingClear) {
      clearTimeoutFn(clipboardTimer);
      pendingClear();
    }
    return clipboardWork;
  }

  return { open, close, isOpen, dispose };
}
