import type {
  BackgroundTask,
  BackgroundTaskStatus,
} from '@mastra/core/background-tasks';
import type { Mastra } from '@mastra/core/mastra';
import { agent as agentConfig } from '../config';
import { logger } from '../lib/logger';
import { slack } from './client';

const unfinished: BackgroundTaskStatus[] = ['pending', 'running'];

export async function unfinishedTasks(
  mastra: Mastra
): Promise<BackgroundTask[]> {
  const listed = await mastra.backgroundTaskManager
    ?.listTasks({ status: unfinished })
    .catch((error: unknown) => {
      logger.warn('[tasks] could not list background tasks', { error });
    });
  return listed?.tasks ?? [];
}

// A subagent dies with the process, and Mastra only marks its row: the thread
// that is waiting for the result hears nothing.
export async function tellLostTasks({
  mastra,
  tasks,
}: {
  mastra: Mastra;
  tasks: BackgroundTask[];
}): Promise<void> {
  const memory = await mastra.getAgentById(agentConfig.id).getMemory();
  await Promise.all(
    [...new Set(tasks.map(({ threadId }) => threadId))].map(async (id) => {
      try {
        const thread = id
          ? await memory?.getThreadById({ threadId: id })
          : undefined;
        const slackThreadId = thread?.metadata?.channel_externalThreadId;
        if (typeof slackThreadId !== 'string') {
          return;
        }
        await slack.postMessage(
          slackThreadId,
          '_I restarted before the work I handed off here was finished, so its result is lost. ask again to pick it back up._'
        );
      } catch (error) {
        logger.warn('[tasks] could not report a lost background task', {
          error,
          threadId: id,
        });
      }
    })
  );
}

// After a crash nothing ran at shutdown, so the next start reports instead.
export async function tellCrashedTasks({
  mastra,
  startedAt,
}: {
  mastra: Mastra;
  startedAt: Date;
}): Promise<void> {
  const manager = mastra.backgroundTaskManager;
  try {
    const listed = await manager?.listTasks({
      status: [...unfinished, 'failed'],
      toDate: startedAt,
    });
    // Mastra fails the ones whose lease ran out as it starts, maybe already.
    const lost = (listed?.tasks ?? []).filter(
      ({ completedAt }) => !completedAt || completedAt >= startedAt
    );
    await tellLostTasks({ mastra, tasks: lost });
    // Closed here, so another restart does not report them again.
    await Promise.all(lost.map(({ id }) => manager?.cancel(id)));
  } catch (error) {
    logger.warn('[tasks] could not look for lost background tasks', { error });
  }
}
