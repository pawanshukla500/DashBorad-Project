// Progress of the background uploads, copied to Redis so it survives the restart of a deploy. PostgreSQL stays the
// record of what was imported; without Redis the progress lives in this process only, as before.
import { redisCall, redisConfig } from './redisClient.js';
import { runInBackground } from '../utils/backgroundJobs.js';

export const JOB_HEARTBEAT_MS = 2_000;
export const JOB_STALE_MS = 30_000;
const RUNNING_TTL_MS = 60 * 60_000;
const FINISHED_TTL_MS = 10 * 60_000;

const jobKey = id => `${redisConfig().namespace}:job:${id}`;

function writeJob(id, job) {
  const value = JSON.stringify({ ...job, heartbeatAt: Date.now() });
  const PX = job.status === 'processing' ? RUNNING_TTL_MS : FINISHED_TTL_MS;
  return redisCall(redis => redis.set(jobKey(id), value, { PX }), null);
}

/**
 * runInBackground for a job whose status object `task` updates in place. The last write is part of the tracked job,
 * so a graceful shutdown waits for it too.
 */
export function runTrackedJob(label, id, job, task) {
  return runInBackground(label, async () => {
    void writeJob(id, job);
    const timer = setInterval(() => void writeJob(id, job), JOB_HEARTBEAT_MS);
    try {
      await task();
    } finally {
      clearInterval(timer);
      await writeJob(id, job);
    }
  });
}

/** A job this process does not hold: null when unknown, an error when the process that ran it stopped. */
export async function sharedJob(id) {
  const raw = await redisCall(redis => redis.get(jobKey(id)), null);
  if (!raw) return null;
  const { heartbeatAt, ...job } = JSON.parse(raw);
  if (job.status !== 'processing' || Date.now() - heartbeatAt <= JOB_STALE_MS) return job;
  return {
    ...job,
    status: 'error',
    error: 'The server restarted while this file was importing. Check the upload history before uploading it again.',
  };
}
