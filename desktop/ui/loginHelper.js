// Seller Hub login helper pop-up. Never logs: the password must not reach any console or log.
const api = window.loginHelper;
// Same light/dark choice as the main window (this page does not run its theme code).
document.documentElement.dataset.theme = new URLSearchParams(location.search).get('theme') === 'dark' ? 'dark' : 'light';
const el = id => document.getElementById(id);
const passwordInput = el('lh-password');
const toggle = el('lh-toggle');
const copyPassword = el('lh-copy-password');
const say = text => { el('lh-status').textContent = text; };

function passwordUnavailable(message) {
  toggle.disabled = true;
  copyPassword.disabled = true;
  passwordInput.placeholder = 'Not available';
  say(message);
}

function hidePassword() {
  passwordInput.type = 'password';
  passwordInput.value = '';
  toggle.textContent = 'Show';
  toggle.setAttribute('aria-pressed', 'false');
}

function handleFailure(result, fallback) {
  if (result?.forbidden) passwordUnavailable('Only an operator or admin can see the saved password. Use the login ID and type the password yourself.');
  else say(result?.error || fallback);
}

async function load() {
  el('lh-retry').hidden = true;
  say('');
  const result = await api.getState().catch(error => ({ success: false, error: error.message }));
  if (!result?.success) {
    el('lh-account').textContent = result?.error || 'The saved login could not be loaded.';
    el('lh-retry').hidden = false;
    return;
  }
  if (!result.account) {
    el('lh-account').textContent = 'No Flipkart login is saved in ReconCentral. Add it in Administration → Marketplace Accounts.';
    el('lh-fields').hidden = true;
    return;
  }
  el('lh-account').textContent = result.account.label;
  el('lh-login-id').value = result.account.loginId || '';
  el('lh-copy-login').disabled = !result.account.loginId;
  if (!result.account.loginId) say('No login ID is saved for this account.');
  if (!result.account.hasPassword) passwordUnavailable('No password is saved for this account in ReconCentral.');
  el('lh-fields').hidden = false;
}

toggle.addEventListener('click', async () => {
  if (passwordInput.type === 'text') { hidePassword(); say('Password hidden.'); return; }
  const result = await api.revealPassword().catch(error => ({ success: false, error: error.message }));
  if (!result?.success) { handleFailure(result, 'The saved password could not be loaded.'); return; }
  passwordInput.value = result.password;
  passwordInput.type = 'text';
  toggle.textContent = 'Hide';
  toggle.setAttribute('aria-pressed', 'true');
  say('Password shown.');
});

async function copy(field, label) {
  const result = await api.copy(field).catch(error => ({ success: false, error: error.message }));
  if (!result?.success) { handleFailure(result, `${label} could not be copied.`); return; }
  say(`${label} copied. The clipboard clears in ${result.clearsAfterSeconds} seconds.`);
}

el('lh-copy-login').addEventListener('click', () => copy('login_id', 'Login ID'));
copyPassword.addEventListener('click', () => copy('password', 'Password'));
el('lh-retry').addEventListener('click', load);
el('lh-close').addEventListener('click', () => api.close());
document.addEventListener('keydown', event => { if (event.key === 'Escape') api.close(); });

load();
