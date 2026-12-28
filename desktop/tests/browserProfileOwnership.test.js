import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import properLockfile from 'proper-lockfile';
import { acquireBrowserProfileOwnership, getBrowserProfileLockTarget, registerBrowserProfileProcess, withBrowserProfileOwnership } from '../browserProfileOwnership.js';
import { closeOwnedBrowserProcess } from '../browserProcessLifecycle.js';
import { createExternalBrowserSession } from '../externalBrowserSession.js';
import { createBrowserRecoveryRegistry } from '../browserRecoveryRegistry.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DESKTOP_DIR = path.resolve(__dirname, '..');

function makeTempProfile() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rcw-profile-ownership-'));
  return { root, profileDir: path.join(root, 'browser-profiles', 'flipkart_shopsy') };
}

function startLockHolder(profileDir) {
  const moduleUrl = pathToFileURL(path.join(DESKTOP_DIR, 'browserProfileOwnership.js')).href;
  const script = `
    import { acquireBrowserProfileOwnership } from ${JSON.stringify(moduleUrl)};
    const release = await acquireBrowserProfileOwnership(${JSON.stringify(profileDir)});
    process.stdout.write('PROFILE_LOCKED\\n');
    process.stdin.resume();
    process.stdin.once('data', async () => {
      await release();
      process.stdout.write('PROFILE_RELEASED\\n');
      process.exit(0);
    });
  `;
  return spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['pipe', 'pipe', 'pipe']
  });
}

test('browser profile ownership excludes a second process and lets reset proceed after release', async () => {
  const { root, profileDir } = makeTempProfile();
  const child = startLockHolder(profileDir);
  let stdout = '';
  let stderr = '';
  let readyResolve;
  let readyReject;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const childExit = new Promise(resolve => child.once('exit', code => resolve(code)));
  const timeout = setTimeout(() => readyReject(new Error(`Profile lock holder did not start: ${stderr}`)), 10000);

  child.stdout.on('data', chunk => {
    stdout += chunk.toString();
    if (stdout.includes('PROFILE_LOCKED')) {
      clearTimeout(timeout);
      readyResolve();
    }
  });
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  child.once('error', error => {
    clearTimeout(timeout);
    readyReject(error);
  });

  try {
    await ready;
    const lockDirectory = `${getBrowserProfileLockTarget(profileDir)}.lock`;
    const staleTime = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(lockDirectory, staleTime, staleTime);
    let resetStarted = false;
    await assert.rejects(
      withBrowserProfileOwnership(profileDir, async () => { resetStarted = true; }),
      error => error?.code === 'BROWSER_PROFILE_IN_USE'
    );
    assert.equal(resetStarted, false, 'reset must not begin while another process owns the live profile');

    child.stdin.write('release\n');
    assert.equal(await childExit, 0, stderr);
    assert(stdout.includes('PROFILE_RELEASED'));

    let resetCompleted = false;
    await withBrowserProfileOwnership(profileDir, async () => { resetCompleted = true; });
    assert.equal(resetCompleted, true, 'reset may proceed once Chromium ownership has ended');
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null) {
      child.kill();
      await childExit;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a stale owner heartbeat cannot release a profile while the recorded Chromium PID is alive', async () => {
  const { root, profileDir } = makeTempProfile();
  const release = await acquireBrowserProfileOwnership(profileDir);
  const target = getBrowserProfileLockTarget(profileDir);

  try {
    const ownerPath = `${target}.owner.json`;
    const metadata = JSON.parse(fs.readFileSync(ownerPath, 'utf8'));
    metadata.pid = -1; // Simulate a crashed desktop process with an orphaned Chrome child.
    metadata.browserPids = [process.pid];
    fs.writeFileSync(ownerPath, JSON.stringify(metadata), { mode: 0o600 });
    const staleTime = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(`${target}.lock`, staleTime, staleTime);

    await assert.rejects(
      acquireBrowserProfileOwnership(profileDir),
      error => error?.code === 'BROWSER_PROFILE_IN_USE'
    );
  } finally {
    await release();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('retained external Seller Hub browser holds profile ownership until it disconnects', async () => {
  const { root, profileDir } = makeTempProfile();
  let disconnected;
  const page = {
    browser: () => browser,
    isClosed: () => false,
    url: () => 'https://seller.flipkart.com/'
  };
  const browser = {
    connected: true,
    isConnected() { return this.connected; },
    on(event, callback) { if (event === 'disconnected') disconnected = callback; },
    async pages() { return this.connected ? [page] : []; },
    async close() {
      this.connected = false;
      disconnected?.();
    }
  };
  const runtime = { launch: async () => browser };
  const session = createExternalBrowserSession();

  try {
    await session.acquire(runtime, { headless: false, userDataDir: profileDir }, {
      profileKey: profileDir,
      keepOpen: true
    });
    await assert.rejects(acquireBrowserProfileOwnership(profileDir), error => error?.code === 'BROWSER_PROFILE_IN_USE');

    await session.close({ profileKey: profileDir, reason: 'cookie-reset' });
    const release = await acquireBrowserProfileOwnership(profileDir);
    await release();
  } finally {
    await session.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a Puppeteer disconnect does not release the profile while its Chromium child is alive', async () => {
  const { root, profileDir } = makeTempProfile();
  const child = new EventEmitter();
  Object.assign(child, { pid: process.pid, exitCode: null, signalCode: null });
  let disconnected;
  let connected = true;
  const page = {
    browser: () => browser,
    isClosed: () => false,
    url: () => 'https://seller.flipkart.com/'
  };
  const browser = {
    process: () => child,
    isConnected: () => connected,
    on(event, callback) { if (event === 'disconnected') disconnected = callback; },
    async pages() { return connected ? [page] : []; },
    async close() { connected = false; disconnected?.(); }
  };
  const session = createExternalBrowserSession();

  try {
    await session.acquire({ launch: async () => browser }, { headless: false, userDataDir: profileDir }, {
      profileKey: profileDir,
      keepOpen: true
    });
    const metadataPath = `${getBrowserProfileLockTarget(profileDir)}.owner.json`;
    const ownerMetadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
    assert(ownerMetadata.browserPids.includes(process.pid), 'the owner record should include the Chromium process ID');

    connected = false;
    disconnected?.();
    await new Promise(resolve => setImmediate(resolve));
    await assert.rejects(acquireBrowserProfileOwnership(profileDir), error => error?.code === 'BROWSER_PROFILE_IN_USE');

    child.exitCode = 0;
    child.emit('exit', 0, null);
    await new Promise(resolve => setImmediate(resolve));
    const release = await acquireBrowserProfileOwnership(profileDir);
    await release();
  } finally {
    await session.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('closing an owned Chromium process waits for exit and terminates a child left after CDP disconnect', async () => {
  const child = new EventEmitter();
  Object.assign(child, { pid: process.pid, exitCode: null, signalCode: null });
  child.kill = () => {
    child.signalCode = 'SIGTERM';
    child.emit('exit', null, 'SIGTERM');
    return true;
  };
  let connected = true;
  const browser = {
    process: () => child,
    isConnected: () => connected,
    async close() { connected = false; }
  };

  await closeOwnedBrowserProcess(browser, { exitTimeoutMs: 1, terminateTimeoutMs: 10 });
  assert.equal(child.signalCode, 'SIGTERM');
  assert.equal(connected, false);
});

test('browser recovery releases profile ownership only after a confirmed close', async () => {
  const registry = createBrowserRecoveryRegistry();
  let releaseCount = 0;
  let disconnected;
  let connected = true;
  const browser = {
    isConnected: () => connected,
    on: (event, callback) => { if (event === 'disconnected') disconnected = callback; },
    async close() {
      connected = false;
      disconnected?.();
    }
  };
  const lease = registry.track(browser, 'shared-profile', {
    releaseProfileOwnership: async () => { releaseCount += 1; }
  });

  await lease.close();
  assert.equal(releaseCount, 1);
  assert.equal(registry.hasProfile('shared-profile'), false);
});

async function waitForCmdline(pid, fragment) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      if (fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(fragment)) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`process ${pid} did not expose ${fragment}`);
}

async function spawnExitedProcess() {
  const child = spawn(process.execPath, ['-e', '']);
  await once(child, 'exit');
  return child.pid;
}

test('a Chromium left running on this profile by a dead desktop process is stopped and no longer blocks it', { skip: process.platform !== 'linux' }, async () => {
  const { root, profileDir } = makeTempProfile();
  const target = getBrowserProfileLockTarget(profileDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const deadOwnerPid = await spawnExitedProcess();
  // Chromium rewrites its process title: the command line it leaves is space-separated, so the child does the same.
  const orphan = spawn(process.execPath, ['-e', `process.title = ${JSON.stringify(`chrome --user-data-dir=${profileDir} --headless=new`)}; setInterval(() => {}, 1000)`], { stdio: 'ignore' });
  const orphanExit = once(orphan, 'exit');
  try {
    await waitForCmdline(orphan.pid, `--user-data-dir=${profileDir}`);
    fs.writeFileSync(`${target}.owner.json`, JSON.stringify({ pid: deadOwnerPid, browserPids: [orphan.pid], started_at: Date.now() }), { mode: 0o600 });
    fs.mkdirSync(`${target}.lock`);
    const staleTime = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(`${target}.lock`, staleTime, staleTime);
    const release = await acquireBrowserProfileOwnership(profileDir);
    let timer;
    const stopped = await Promise.race([
      orphanExit.then(() => true),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), 15000); })
    ]);
    clearTimeout(timer);
    assert.equal(stopped, true, 'the orphaned Chromium must be stopped before the profile is taken over');
    await release();
  } finally {
    if (orphan.exitCode === null && orphan.signalCode === null) orphan.kill('SIGKILL');
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an unreleased lock and owner record written by this desktop process do not block a fresh acquisition', async () => {
  const { root, profileDir } = makeTempProfile();
  const target = getBrowserProfileLockTarget(profileDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(`${target}.owner.json`, JSON.stringify({ pid: process.pid, browserPids: [], started_at: Date.now() }), { mode: 0o600 });
  fs.mkdirSync(`${target}.lock`);
  const staleTime = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(`${target}.lock`, staleTime, staleTime);
  try {
    const release = await acquireBrowserProfileOwnership(profileDir);
    await release();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a Chromium on a longer profile path that only shares this prefix is not stopped and blocks the profile', { skip: process.platform !== 'linux' }, async () => {
  const { root, profileDir } = makeTempProfile();
  const target = getBrowserProfileLockTarget(profileDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const deadOwnerPid = await spawnExitedProcess();
  const otherProfile = `${profileDir}-other`;
  const sibling = spawn(process.execPath, ['-e', `process.title = ${JSON.stringify(`chrome --user-data-dir=${otherProfile} --headless=new`)}; setInterval(() => {}, 1000)`], { stdio: 'ignore' });
  try {
    await waitForCmdline(sibling.pid, `--user-data-dir=${otherProfile}`);
    fs.writeFileSync(`${target}.owner.json`, JSON.stringify({ pid: deadOwnerPid, browserPids: [sibling.pid], started_at: Date.now() }), { mode: 0o600 });
    fs.mkdirSync(`${target}.lock`);
    const staleTime = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(`${target}.lock`, staleTime, staleTime);
    await assert.rejects(acquireBrowserProfileOwnership(profileDir), error => error?.code === 'BROWSER_PROFILE_IN_USE');
    assert.equal(sibling.exitCode, null, 'a Chromium on another profile must not be stopped');
  } finally {
    if (sibling.exitCode === null && sibling.signalCode === null) {
      sibling.kill('SIGKILL');
      await once(sibling, 'exit');
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a live process that is not Chromium for this profile blocks it and is never stopped', { skip: process.platform !== 'linux' }, async () => {
  const { root, profileDir } = makeTempProfile();
  const target = getBrowserProfileLockTarget(profileDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const deadOwnerPid = await spawnExitedProcess();
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', '--user-data-dir=/tmp/rcw-other-profile'], { stdio: 'ignore' });
  try {
    await waitForCmdline(unrelated.pid, '--user-data-dir=/tmp/rcw-other-profile');
    fs.writeFileSync(`${target}.owner.json`, JSON.stringify({ pid: deadOwnerPid, browserPids: [unrelated.pid], started_at: Date.now() }), { mode: 0o600 });
    fs.mkdirSync(`${target}.lock`);
    const staleTime = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(`${target}.lock`, staleTime, staleTime);
    await assert.rejects(acquireBrowserProfileOwnership(profileDir), error => error?.code === 'BROWSER_PROFILE_IN_USE');
    assert.equal(unrelated.exitCode, null, 'an unrelated process must not be stopped');
    assert.equal(unrelated.signalCode, null, 'an unrelated process must not be signalled');
  } finally {
    if (unrelated.exitCode === null && unrelated.signalCode === null) {
      unrelated.kill('SIGKILL');
      await once(unrelated, 'exit');
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a fresh lock whose owner and browsers are proven dead is reclaimed immediately', { skip: process.platform !== 'linux' }, async () => {
  const { root, profileDir } = makeTempProfile();
  const target = getBrowserProfileLockTarget(profileDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const deadOwnerPid = await spawnExitedProcess();
  const deadBrowserPid = await spawnExitedProcess();
  fs.writeFileSync(`${target}.owner.json`, JSON.stringify({ pid: deadOwnerPid, browserPids: [deadBrowserPid], started_at: Date.now() }), { mode: 0o600 });
  fs.mkdirSync(`${target}.lock`); // fresh mtime: inside proper-lockfile's 120s stale window
  try {
    const release = await acquireBrowserProfileOwnership(profileDir);
    await release();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a fresh lock with a live owner still blocks and is never stolen', { skip: process.platform !== 'linux' }, async () => {
  const { root, profileDir } = makeTempProfile();
  const target = getBrowserProfileLockTarget(profileDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    await once(owner, 'spawn').catch(() => {});
    fs.writeFileSync(`${target}.owner.json`, JSON.stringify({ pid: owner.pid, browserPids: [], started_at: Date.now() }), { mode: 0o600 });
    fs.mkdirSync(`${target}.lock`);
    await assert.rejects(acquireBrowserProfileOwnership(profileDir), error => error?.code === 'BROWSER_PROFILE_IN_USE');
    assert.equal(owner.exitCode, null, 'a live owner process must not be stopped');
  } finally {
    if (owner.exitCode === null && owner.signalCode === null) {
      owner.kill('SIGKILL');
      await once(owner, 'exit');
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Fails the first `failures` attempts to take the profile lock with `code`, as seen on `platform`.
async function withFailingProfileLock(t, { platform, code, failures }, run) {
  const { root, profileDir } = makeTempProfile();
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const realLock = properLockfile.lock;
  let attempts = 0;
  const mocked = t.mock.method(properLockfile, 'lock', async (...args) => {
    attempts += 1;
    if (attempts <= failures) throw Object.assign(new Error(`${code}: simulated lock failure`), { code });
    return realLock(...args);
  });
  try {
    Object.defineProperty(process, 'platform', { ...realPlatform, value: platform });
    await run(profileDir, () => attempts);
  } finally {
    Object.defineProperty(process, 'platform', realPlatform);
    mocked.mock.restore();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('a Windows profile lock folder that is still being deleted is waited for', async t => {
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    await withFailingProfileLock(t, { platform: 'win32', code, failures: 1 }, async (profileDir, attempts) => {
      const release = await acquireBrowserProfileOwnership(profileDir);
      await release();
      assert.equal(attempts(), 2, code);
    });
  }
});

test('a lasting permission error on the profile lock is reported as itself and frees the profile', async t => {
  await withFailingProfileLock(t, { platform: 'win32', code: 'EPERM', failures: 2 }, async (profileDir, attempts) => {
    let now = Date.now();
    const clock = t.mock.method(Date, 'now', () => (now += 1000)); // reach the wait limit without waiting for it
    try {
      await assert.rejects(acquireBrowserProfileOwnership(profileDir), { code: 'EPERM' });
    } finally {
      clock.mock.restore();
    }
    assert.equal(attempts(), 2, 'must retry before giving up');
    await (await acquireBrowserProfileOwnership(profileDir))();
  });
  await withFailingProfileLock(t, { platform: 'linux', code: 'EPERM', failures: 1 }, async (profileDir, attempts) => {
    await assert.rejects(acquireBrowserProfileOwnership(profileDir), { code: 'EPERM' });
    assert.equal(attempts(), 1, 'only Windows waits');
    await (await acquireBrowserProfileOwnership(profileDir))();
  });
});

test('a profile that is in use on Windows is refused at once', async t => {
  await withFailingProfileLock(t, { platform: 'win32', code: 'ELOCKED', failures: 1 }, async (profileDir, attempts) => {
    await assert.rejects(acquireBrowserProfileOwnership(profileDir), { code: 'BROWSER_PROFILE_IN_USE' });
    assert.equal(attempts(), 1);
  });
});

// The owner record names this process, which holds no lease, so its lock counts as left behind by a crash.
function leaveCrashedLock(profileDir) {
  const target = getBrowserProfileLockTarget(profileDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(`${target}.owner.json`, JSON.stringify({ pid: process.pid, browserPids: [], started_at: Date.now() }), { mode: 0o600 });
  fs.mkdirSync(`${target}.lock`);
  return `${target}.lock`;
}

test('after a crash on Windows the old lock folder is removed once and its deletion is waited for', async t => {
  await withFailingProfileLock(t, { platform: 'win32', code: 'EPERM', failures: 1 }, async (profileDir, attempts) => {
    leaveCrashedLock(profileDir);
    const realRmSync = fs.rmSync;
    const removal = t.mock.method(fs, 'rmSync', (...args) => {
      realRmSync(...args);
      throw Object.assign(new Error('EPERM: simulated pending deletion'), { code: 'EPERM' });
    });
    try {
      const release = await acquireBrowserProfileOwnership(profileDir);
      await release();
    } finally {
      removal.mock.restore();
    }
    assert.equal(attempts(), 2);
    assert.equal(removal.mock.callCount(), 1);
  });
});

test('an old Windows lock folder that cannot be removed is left alone and reported as itself', async t => {
  await withFailingProfileLock(t, { platform: 'win32', code: 'EPERM', failures: 0 }, async profileDir => {
    const lockDirectory = leaveCrashedLock(profileDir);
    const removal = t.mock.method(fs, 'rmSync', () => {
      throw Object.assign(new Error('EBUSY: simulated open handle'), { code: 'EBUSY' });
    });
    try {
      await assert.rejects(acquireBrowserProfileOwnership(profileDir), { code: 'EBUSY' });
    } finally {
      removal.mock.restore();
    }
    assert.equal(removal.mock.callCount(), 1);
    assert.equal(fs.existsSync(lockDirectory), true);
  });
});
