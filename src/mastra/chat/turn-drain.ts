import { setTimeout as sleep } from 'node:timers/promises';
import type { Agent } from '@mastra/core/agent';
import type { Mastra } from '@mastra/core/mastra';
import { agent as agentConfig, shutdown } from '../config';
import { takeUnfinishedTurns } from '../db/queries/turns';
import { logger } from '../lib/logger';
import { isRunSuspended } from '../lib/memory';
import { tellLostTasks, unfinishedTasks } from './lost-tasks';
import { isReporting } from './report-task';
import { closeActivity, runContexts } from './status';
import { dropAllWaiting, hasTurns, isTurnDue } from './turn-line';

async function pollWhile({
  check,
  intervalMs,
  until,
}: {
  check: () => Promise<boolean>;
  intervalMs: number;
  until: number;
}): Promise<void> {
  // biome-ignore lint/performance/noAwaitInLoops: polling, each check has to wait for the last.
  while ((await check()) && Date.now() < until) {
    await sleep(intervalMs);
  }
}

async function abortRuns({
  orchestrator,
  runs,
}: {
  orchestrator: Agent;
  runs: { resourceId?: string; threadId: string }[];
}): Promise<void> {
  logger.warn('[shutdown] aborting turns still running', {
    threads: runs.map(({ threadId }) => threadId),
  });
  for (const { resourceId, threadId } of runs) {
    orchestrator.abortThreadStream({ resourceId, threadId });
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
        isRunSuspended(run.runId).catch((error: unknown) => {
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
  await pollWhile({
    // A turn has no run while it is being set up, and neither has a finished
    // subagent whose report has not started.
    check: async () => {
      const [runs, tasks] = await Promise.all([
        running(),
        unfinishedTasks(mastra),
      ]);
      return (
        runs.length > 0 || tasks.length > 0 || isReporting() || isTurnDue()
      );
    },
    intervalMs: 1000,
    until: abortAt,
  });
  // Listed before anything is dropped, because a task that ends after that has
  // nobody left to report it.
  const [pending, lost] = await Promise.all([
    running(),
    unfinishedTasks(mastra),
  ]);
  await dropAllWaiting();
  // An aborted turn posts its own notice. A subagent whose turn has ended does
  // not, and aborting it reads as a finished task.
  const aborted = new Set(pending.map(({ threadId }) => threadId));
  await tellLostTasks({
    mastra,
    tasks: lost.filter(({ threadId }) => !(threadId && aborted.has(threadId))),
  });
  if (pending.length > 0) {
    await abortRuns({ orchestrator, runs: pending });
  }
  // A turn that had no run yet is told so by its own failure, which has to
  // reach Slack before the process exits.
  await pollWhile({
    check: async () => hasTurns() || (await running()).length > 0,
    intervalMs: 250,
    until: deadline,
  });
  // Everyone still waiting has been told by now, so the next start must not
  // take these for a crash.
  await takeUnfinishedTurns(new Date()).catch((error: unknown) => {
    logger.warn('[shutdown] could not clear the unfinished turns', { error });
  });
}
