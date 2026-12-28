import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import properLockfile from 'proper-lockfile';
import { isLockFolderBeingDeleted } from './cookieVault.js';

const PROFILE_LOCK_OPTIONS = {
  realpath: false,
  stale: 120000,
  update: 30000,
  retries: 0
};
const PROFILE_LOCK_DELETE_WAIT_MS = 2000;

function createProfileInUseError() {
  const error = new Error('Seller Hub browser profile is already open in another ReconCentral process. Close that browser before continuing.');
  error.code = 'BROWSER_PROFILE_IN_USE';
  return error;
}

const activeProfileLeases = new Set();

function readOwnerRecord(target) {
  try {
    const metadata = JSON.parse(fs.readFileSync(`${target}.owner.json`, 'utf8'));
    return {
      pid: Number.isSafeInteger(metadata?.pid) && metadata.pid > 0 ? metadata.pid : null,
      browserPids: (Array.isArray(metadata?.browserPids) ? metadata.browserPids : [])
        .filter(pid => Number.isSafeInteger(pid) && pid > 0)
    };
  } catch {
    return null;
  }
}

/** Only a Chromium started on this exact profile directory may be stopped; anything unproven blocks. */
function isChromiumForProfile(pid, profileDir) {
  if (process.platform !== 'linux') return false;
  try {
    // Chromium rewrites its process title, so the command line can be space-separated, not NUL-separated.
    const commandLine = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    const flag = `--user-data-dir=${path.resolve(profileDir)}`;
    for (let at = commandLine.indexOf(flag); at !== -1; at = commandLine.indexOf(flag, at + 1)) {
      const before = commandLine[at - 1];
      const after = commandLine[at + flag.length];
      if ((at === 0 || before === ' ' || before === '\0') && (after === undefined || after === ' ' || after === '\0')) return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function stopOrphanedChromium(pid) {
  const waitForExit = async timeoutMs => {
    for (let waited = 0; waited < timeoutMs; waited += 200) {
      if (!processIdIsAlive(pid)) return true;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    return !processIdIsAlive(pid);
  };
  try { process.kill(pid, 'SIGTERM'); } catch (error) { return error?.code === 'ESRCH'; }
  if (await waitForExit(10000)) return true;
  try { process.kill(pid, 'SIGKILL'); } catch (error) { return error?.code === 'ESRCH'; }
  return waitForExit(3000);
}

/**
 * A desktop process that died (or restarted) can leave its Chromium running on the profile.
 * That Chromium is stopped when it is provably ours; a live owner process or an unprovable
 * Chromium still blocks, so the scheduled run reports the conflict instead of stealing it.
 * Returns the error when Windows may still be deleting the old lock folder.
 */
async function clearStaleProfileOwnership(target, profileDir) {
  if (!fs.existsSync(`${target}.lock`)) return;
  const record = readOwnerRecord(target);
  if (!record) return;
  if (record.pid && record.pid !== process.pid && processIdIsAlive(record.pid)) throw createProfileInUseError();
  // Without a recorded owner pid nothing is proven gone (a missing/invalid
  // pid normalizes to null): leave the lock to proper-lockfile's stale
  // window instead of reclaiming a possibly live owner's lock.
  if (!record.pid) return;
  for (const pid of record.browserPids) {
    if (!processIdIsAlive(pid)) continue;
    if (!isChromiumForProfile(pid, profileDir) || !(await stopOrphanedChromium(pid))) throw createProfileInUseError();
  }
  // The owner is proven gone above (dead pid, and every recorded browser
  // pid dead or stopped): release its lock now instead of waiting out
  // proper-lockfile's stale window, which blocked relaunch for 2 minutes
  // after every app restart during acceptance.
  await properLockfile.unlock(target, { realpath: false }).catch(() => {});
  // unlock no-ops when the lock dir lacks proper-lockfile metadata; the
  // pid proofs above make removing it safe.
  if (!fs.existsSync(`${target}.lock`)) return;
  try {
    fs.rmSync(`${target}.lock`, { recursive: true, force: true });
  } catch (error) {
    if (!isLockFolderBeingDeleted(error)) throw error;
    // Never removed a second time: by then the folder can be another process's new lock.
    return error;
  }
}

function processIdIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but cannot be signalled by this user.
    // Unknown OS errors fail closed; only ESRCH proves the process is gone.
    return error?.code !== 'ESRCH';
  }
}

/** Waits only for a lock folder that is being deleted; a profile that is in use is refused at once. */
async function lockProfile(target) {
  const deadline = Date.now() + PROFILE_LOCK_DELETE_WAIT_MS;
  while (true) {
    try {
      return await properLockfile.lock(target, PROFILE_LOCK_OPTIONS);
    } catch (error) {
      if (!isLockFolderBeingDeleted(error) || Date.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
}

function writeOwnerMetadata(ownerPath, metadata) {
  const tempPath = `${ownerPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(metadata), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(tempPath, ownerPath);
    try { fs.chmodSync(ownerPath, 0o600); } catch {}
  } finally {
    try { fs.unlinkSync(tempPath); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  }
}

export function getBrowserProfileLockTarget(profileDir) {
  if (typeof profileDir !== 'string' || !profileDir.trim() || !path.isAbsolute(profileDir)) {
    throw new TypeError('An absolute marketplace browser profile path is required.');
  }
  const resolved = path.resolve(profileDir);
  const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const digest = crypto.createHash('sha256').update(key).digest('hex').slice(0, 24);
  return path.join(path.dirname(resolved), `.reconcentral-profile-owner-${digest}`);
}

/**
 * Acquires cross-process ownership before Chromium opens a persistent profile.
 * The lease must be held until Chromium's child process has exited, including
 * recovery paths where the DevTools connection closes before the process.
 */
export async function acquireBrowserProfileOwnership(profileDir) {
  const target = getBrowserProfileLockTarget(profileDir);
  const profileParent = path.dirname(target);
  fs.mkdirSync(profileParent, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(profileParent, 0o700); } catch {}

  // A lease this process still holds is live until released, whatever the recorded PIDs say.
  if (activeProfileLeases.has(target)) throw createProfileInUseError();
  activeProfileLeases.add(target);

  // proper-lockfile uses heartbeat age to recover locks after a crash. A live
  // app can have a stale heartbeat while the machine sleeps, so the recorded
  // PIDs are checked first and a live owner is never stolen from.
  let unlock;
  let removalError;
  try {
    removalError = await clearStaleProfileOwnership(target, profileDir);
    unlock = await lockProfile(target);
  } catch (error) {
    activeProfileLeases.delete(target);
    throw error?.code === 'ELOCKED' ? removalError ?? createProfileInUseError() : error;
  }

  const ownerPath = `${target}.owner.json`;
  const ownerMetadata = { pid: process.pid, browserPids: [], started_at: Date.now() };
  try {
    try { fs.unlinkSync(ownerPath); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    writeOwnerMetadata(ownerPath, ownerMetadata);
  } catch (error) {
    await unlock();
    activeProfileLeases.delete(target);
    throw error;
  }

  const registerBrowserProcess = browser => {
    let browserProcess;
    try { browserProcess = browser?.process?.(); } catch {}
    const pid = browserProcess?.pid;
    if (!Number.isSafeInteger(pid) || pid < 1) return false;
    if (!ownerMetadata.browserPids.includes(pid)) ownerMetadata.browserPids.push(pid);
    writeOwnerMetadata(ownerPath, ownerMetadata);
    return true;
  };

  let released = false;
  let releasing = null;
  const release = async () => {
    if (released) return false;
    if (releasing) return releasing;
    releasing = Promise.resolve().then(() => {
      try { fs.unlinkSync(ownerPath); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
      activeProfileLeases.delete(target);
      return unlock();
    }).then(() => {
      released = true;
      return true;
    }).finally(() => {
      releasing = null;
    });
    return releasing;
  };
  release.registerBrowserProcess = registerBrowserProcess;
  return release;
}

export function registerBrowserProfileProcess(releaseOwnership, browser) {
  if (typeof releaseOwnership?.registerBrowserProcess !== 'function') return false;
  return releaseOwnership.registerBrowserProcess(browser);
}

export async function withBrowserProfileOwnership(profileDir, action) {
  if (typeof action !== 'function') throw new TypeError('A browser profile ownership action is required.');
  const release = await acquireBrowserProfileOwnership(profileDir);
  try {
    return await action();
  } finally {
    await release();
  }
}
