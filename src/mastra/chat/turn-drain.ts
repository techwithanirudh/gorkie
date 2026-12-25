import { setTimeout as sleep } from 'node:timers/promises';
import type { Mastra } from '@mastra/core/mastra';
import { agent as agentConfig, shutdown } from '../config';
import { logger } from '../lib/logger';
import { tellLostTasks, unfinishedTasks } from './lost-tasks';
import { closeActivity, runContexts } from './status';
import { dropAllWaiting } from './turn-line';

async function pollWhile<T>({
  check,
  intervalMs,
  until,
}: {
  check: () => Promise<T[]>;
  intervalMs: number;
  until: number;
}): Promise<T[]> {
  let pending = await check();
  while (pending.length > 0 && Date.now() < until) {
    // biome-ignore lint/performance/noAwaitInLoops: polling, each check has to wait for the last.
    await sleep(intervalMs);
    pending = await check();
  }
  return pending;
}

// Mastra's shutdown aborts in-process agent streams before it drains anything
// else, so this has to run ahead of it.
export async function drainTurns({
  drainTimeout,
  mastra,
}: {
  drainTimeout: number;
  mastra: Mastra;
}): Promise<void> {
  const deadline = Date.now() + drainTimeout;
  const abortAt = deadline - Math.min(shutdown.abortLeadMs, drainTimeout / 2);
  const orchestrator = mastra.getAgentById(agentConfig.id);
  const running = async () => {
    const active = orchestrator.listActiveThreadRuns();
    const parked = await Promise.all(
      active.map((run) =>
        orchestrator
          .listSuspendedRuns({ threadId: run.threadId })
          .then(({ runs }) => runs.some(({ runId }) => runId === run.runId))
          .catch((error: unknown) => {
            logger.debug('[shutdown] could not check a run for suspension', {
              error,
              threadId: run.threadId,
            });
            return false;
          })
      )
    );
    return active.filter((_, index) => !parked[index]);
  };

  logger.info('[shutdown] waiting for turns to finish', {
    timeoutMs: drainTimeout,
  });
  const pending = await pollWhile({
    check: running,
    intervalMs: 1000,
    until: abortAt,
  });
  await dropAllWaiting(
    "I'm restarting before I got to your message, so please send it again in a minute."
  );
  if (pending.length === 0) {
    return;
  }

  logger.warn('[shutdown] aborting turns still running', {
    threads: pending.map(({ threadId }) => threadId),
  });
  // An aborted turn posts its own notice. A subagent whose turn has ended does
  // not, and aborting it reads as a finished task.
  const aborted = new Set(pending.map(({ threadId }) => threadId));
  await tellLostTasks({
    mastra,
    tasks: (await unfinishedTasks(mastra)).filter(
      ({ threadId }) => !(threadId && aborted.has(threadId))
    ),
  });
  for (const run of pending) {
    orchestrator.abortThreadStream({
      resourceId: run.resourceId,
      threadId: run.threadId,
    });
  }
  // The process can exit before an aborted stream's last plan edit lands,
  // leaving the plan on "Working" for good, so close it as !stop does.
  await Promise.all(
    [...runContexts].map(([threadId, context]) => {
      runContexts.delete(threadId);
      return closeActivity(context).catch((error: unknown) => {
        logger.warn('[shutdown] could not close a plan', {
          error,
          threadId,
        });
      });
    })
  );
  await pollWhile({ check: running, intervalMs: 250, until: deadline });
}
