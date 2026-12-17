const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Polls an upload job until it reports `done`, checking `done` before the
 * attempt limit so a job that finishes on the last allowed poll is not
 * reported as timed out. Returns null when `isCurrent()` says the run was
 * superseded (the caller then drops the result).
 */
export async function pollJob(fetchStatus, { maxAttempts, isCurrent, onProgress, timeoutMessage, intervalMs = 2000, wait = sleep }) {
  for (let attempt = 1; ; attempt += 1) {
    await wait(intervalMs);
    const poll = await fetchStatus();
    if (!isCurrent()) return null;
    onProgress(poll);
    if (poll.status === 'error') throw new Error(poll.error || 'Upload failed');
    if (poll.status === 'done') return poll;
    if (attempt >= maxAttempts) throw new Error(timeoutMessage);
  }
}
