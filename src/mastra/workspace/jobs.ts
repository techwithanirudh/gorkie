import { RequestContext } from '@mastra/core/request-context';
import type { ProcessHandle } from '@mastra/core/workspace';
import type { E2BSandbox } from '@mastra/e2b';
import { Sandbox } from 'e2b';
import { env } from '@/env';
import { sandbox as config } from '../config';
import { logger } from '../lib/logger';
import type { Job, JobEnd } from '../types/jobs';
import { getSandbox } from './index';

const jobs = new Map<string, Map<string, Job>>();
const restored = new Set<string>();

export function trackJob({
  description,
  handle,
  threadId,
  timeoutMs = config.executionTimeout,
}: {
  description: string;
  handle: ProcessHandle;
  threadId: string;
  timeoutMs?: number;
}): void {
  const running = jobs.get(threadId) ?? new Map<string, Job>();
  const startedAt = Date.now();
  // A kill and the timeout both end the command with a failure exit, so the
  // job remembers a stop itself. startedAt is taken after the spawn, so a
  // command killed at its timeout looks a few seconds younger than it is.
  const ended = (success: boolean): JobEnd => {
    if (success) {
      return 'complete';
    }
    return job.stopped || Date.now() - startedAt >= timeoutMs - 5000
      ? 'stopped'
      : 'failed';
  };
  const job: Job = {
    description,
    done: handle.wait().then(
      (result) => ended(result.success),
      () => ended(false)
    ),
    handle,
    startedAt,
    stopped: false,
  };
  running.set(handle.pid, job);
  jobs.set(threadId, running);
  const forget = () => {
    running.delete(handle.pid);
    if (running.size === 0 && jobs.get(threadId) === running) {
      jobs.delete(threadId);
    }
  };
  job.done.then(forget, forget);
}

// The map does not survive a restart, but the commands keep running in the
// sandbox, so the first lookup for a thread re-attaches to them from the VM's
// own process list. Commands from before the restart have no description.
export async function restoreJobs({
  sandbox,
  threadId,
}: {
  sandbox: E2BSandbox;
  threadId: string;
}): Promise<void> {
  if (restored.has(threadId)) {
    return;
  }
  restored.add(threadId);
  try {
    const listed = await sandbox.processes.list();
    for (const { command, pid, running } of listed) {
      if (!running || jobs.get(threadId)?.has(pid)) {
        continue;
      }
      // biome-ignore lint/performance/noAwaitInLoops: a handful of processes, attached one by one
      const handle = await sandbox.processes.get(pid);
      if (handle) {
        trackJob({
          description: command ? `Running ${command}` : 'Running a command',
          handle,
          threadId,
        });
      } else {
        // Either it just ended or the attach failed, so the next lookup tries
        // again.
        restored.delete(threadId);
        logger.warn('[sandbox] could not re-attach to a command', {
          pid,
          threadId,
        });
      }
    }
  } catch (error) {
    restored.delete(threadId);
    logger.warn('[sandbox] could not list running commands', {
      error,
      threadId,
    });
  }
}

export function threadJobs(threadId: string): Job[] {
  return [...(jobs.get(threadId)?.values() ?? [])];
}

export function runningJobCount(threadId: string | undefined): number {
  return threadId ? (jobs.get(threadId)?.size ?? 0) : 0;
}

// Only a sandbox that is already running is attached to: listing processes
// would resume a paused one, or create one for a thread that never had it.
async function restoreLiveJobs(threadId: string): Promise<void> {
  if (restored.has(threadId)) {
    return;
  }
  const live = await Sandbox.list({
    apiKey: env.E2B_API_KEY,
    query: { metadata: { 'thread-id': threadId }, state: ['running'] },
  }).nextItems();
  if (live.length === 0) {
    return;
  }
  const sandbox = await getSandbox(
    new RequestContext([['channel', { threadId }]])
  );
  await restoreJobs({ sandbox, threadId });
  if (!restored.has(threadId)) {
    throw new Error('Could not re-attach to every running command.');
  }
}

export async function killJobs(
  threadId: string
): Promise<PromiseSettledResult<unknown>[]> {
  const [restore] = await Promise.allSettled([restoreLiveJobs(threadId)]);
  const kills = await Promise.allSettled(
    threadJobs(threadId).map((job) => {
      job.stopped = true;
      return job.handle.kill();
    })
  );
  return restore.status === 'rejected' ? [restore, ...kills] : kills;
}

export function forgetJobs(threadId: string): void {
  jobs.delete(threadId);
}
