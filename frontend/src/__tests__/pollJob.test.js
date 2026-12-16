import { describe, expect, it, vi } from 'vitest';
import { pollJob } from '../utils/pollJob';

const opts = (over = {}) => ({
  maxAttempts: 3,
  isCurrent: () => true,
  onProgress: vi.fn(),
  timeoutMessage: 'timed out',
  wait: () => Promise.resolve(),
  ...over,
});
const statuses = (...list) => {
  const fetchStatus = vi.fn();
  list.forEach(s => fetchStatus.mockResolvedValueOnce(s));
  return fetchStatus;
};

describe('pollJob', () => {
  it('returns a job that finishes on the last allowed poll instead of timing out', async () => {
    const fetchStatus = statuses({ status: 'running' }, { status: 'running' }, { status: 'done', inserted: 5 });
    await expect(pollJob(fetchStatus, opts())).resolves.toEqual({ status: 'done', inserted: 5 });
    expect(fetchStatus).toHaveBeenCalledTimes(3);
  });

  it('times out after the last allowed poll when the job is still running', async () => {
    const fetchStatus = statuses({ status: 'running' }, { status: 'running' }, { status: 'running' }, { status: 'done' });
    await expect(pollJob(fetchStatus, opts())).rejects.toThrow('timed out');
    expect(fetchStatus).toHaveBeenCalledTimes(3);
  });

  it('throws the job error, reports progress, and stops quietly when the run is superseded', async () => {
    const onProgress = vi.fn();
    await expect(pollJob(statuses({ status: 'running', pct: 10 }, { status: 'error', error: 'bad sheet' }), opts({ onProgress })))
      .rejects.toThrow('bad sheet');
    expect(onProgress).toHaveBeenCalledWith({ status: 'running', pct: 10 });
    await expect(pollJob(statuses({ status: 'error' }), opts())).rejects.toThrow('Upload failed');

    const superseded = vi.fn();
    await expect(pollJob(statuses({ status: 'done' }), opts({ isCurrent: () => false, onProgress: superseded }))).resolves.toBeNull();
    expect(superseded).not.toHaveBeenCalled();
  });
});
