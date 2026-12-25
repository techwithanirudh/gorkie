import { setTimeout as sleep } from 'node:timers/promises';
import type { BackgroundTask } from '@mastra/core/background-tasks';
import { RequestContext } from '@mastra/core/request-context';
import { LRUCache } from 'lru-cache';
import { agent as agentConfig } from '../config';
import { logger } from '../lib/logger';
import { getMastra } from './instance';
import { runChannels } from './state';
import { reportTagName } from './turn-line';

// Tasks that ended while others from the same run were still going, by run id.
const finished = new LRUCache<string, BackgroundTask[]>({ max: 1000 });

const reporting = new Set<string>();

// Whether a finished task has yet to reach its thread.
export function isReporting(): boolean {
  return reporting.size > 0;
}

export async function reportTask(task: BackgroundTask): Promise<void> {
  reporting.add(task.id);
  try {
    await report(task);
  } finally {
    reporting.delete(task.id);
  }
}

// Wakes the thread with what a run's background tasks found, once the last of
// them ends, as the person who launched them.
async function report(task: BackgroundTask): Promise<void> {
  const { resourceId, runId, threadId } = task;
  if (!(resourceId && threadId)) {
    return;
  }
  finished.set(runId, [...(finished.get(runId) ?? []), task]);
  const listRunning = () =>
    getMastra().backgroundTaskManager?.listTasks({
      runId,
      status: ['pending', 'running', 'suspended'],
    });
  // Nothing calls this again for these tasks, so a failed query must not lose
  // them. Reporting early only means a second report for the ones still going.
  const running = await listRunning()
    ?.catch(async () => {
      await sleep(1000);
      return listRunning();
    })
    .catch((error: unknown) => {
      logger.warn('[tasks] could not check for tasks still running', {
        error,
        runId,
      });
    });
  const tasks = finished.get(runId);
  // Two that end together both see none running, and the first reports both.
  if (running?.tasks.length || !tasks) {
    return;
  }
  finished.delete(runId);
  const channel = runChannels.get(runId);
  if (!channel) {
    logger.warn('[tasks] lost track of who launched a task', { runId });
    return;
  }
  const agent = getMastra().getAgentById(agentConfig.id);
  const target = {
    resourceId,
    threadId,
    ifIdle: {
      streamOptions: {
        requestContext: new RequestContext([['channel', channel]]),
      },
    },
  };
  const signal = {
    type: 'notification' as const,
    tagName: reportTagName,
    contents: tasks
      .map(
        ({ status, toolCallId, toolName }) =>
          `The ${toolName} call ${toolCallId} has ${status}. Its result has replaced the placeholder on that call.`
      )
      .join('\n'),
  };
  // Only the run that launched a task has its result in the messages it already
  // loaded. Any other run would still read the placeholder.
  const joins = agent.getActiveThreadRunId({ resourceId, threadId }) === runId;
  await (joins
    ? agent.sendSignal(signal, target)
    : agent.queueSignal(signal, target)
  ).accepted;
}
