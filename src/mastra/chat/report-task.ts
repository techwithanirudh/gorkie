import type { BackgroundTask } from '@mastra/core/background-tasks';
import { RequestContext } from '@mastra/core/request-context';
import { LRUCache } from 'lru-cache';
import { agent as agentConfig } from '../config';
import { logger } from '../lib/logger';
import { getMastra } from './instance';
import { runChannels } from './state';

// Tasks that ended while others from the same run were still going, by run id.
const finished = new LRUCache<string, BackgroundTask[]>({ max: 1000 });

// Wakes the thread with what a run's background tasks found, once the last of
// them ends, as the person who launched them.
export async function reportTask(task: BackgroundTask): Promise<void> {
  const { resourceId, runId, threadId } = task;
  if (!(resourceId && threadId)) {
    return;
  }
  finished.set(runId, [...(finished.get(runId) ?? []), task]);
  const running = await getMastra().backgroundTaskManager?.listTasks({
    runId,
    status: ['pending', 'running', 'suspended'],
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
    tagName: 'background-task',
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
