import type { AgentSessionStoppedEvent } from 'chat';
import { agent as agentConfig } from '../../config';
import { logger } from '../../lib/logger';
import { memoryThread } from '../../lib/memory';
import type { CommandHandler } from '../../types';
import { killJobs } from '../../workspace/jobs';
import { getMastra } from '../instance';
import { notify } from '../notify';
import { setThreadState, threadState } from '../state';
import { closeActivity, liveRuns } from '../status';

export async function wasStoppedByUser({
  since,
  threadId,
}: {
  since: number;
  threadId: string;
}): Promise<boolean> {
  const state = await threadState({ id: threadId });
  return (state?.dropMessagesBefore ?? 0) >= since;
}

async function cancelBackgroundTasks(threadId: string): Promise<number> {
  const manager = getMastra().backgroundTaskManager;
  if (!manager) {
    return 0;
  }
  const { tasks } = await manager.listTasks({
    status: ['pending', 'running', 'suspended'],
    threadId,
  });
  const cancelled = await Promise.allSettled(
    tasks.map((task) => manager.cancel(task.id))
  );
  if (cancelled.some(({ status }) => status === 'rejected')) {
    logger.warn('[commands] some background tasks failed to stop', {
      threadId,
    });
  }
  return tasks.length;
}

async function stopThread(threadId: string): Promise<{
  aborted: boolean;
  cancelled: number;
  killed: number;
}> {
  const orchestrator = getMastra().getAgentById(agentConfig.id);
  const killed = await killJobs(threadId);
  const threadMemory = await memoryThread({
    agent: orchestrator,
    externalThreadId: threadId,
  });
  if (!threadMemory) {
    return { aborted: false, cancelled: 0, killed };
  }
  const scope = {
    threadId: threadMemory.id,
    resourceId: threadMemory.resourceId,
  };
  const cancelled = await cancelBackgroundTasks(threadMemory.id).catch(
    (error: unknown) => {
      logger.warn('[commands] failed to stop background tasks', {
        error,
        threadId,
      });
      return 0;
    }
  );
  const active = Boolean(orchestrator.getActiveThreadRunId(scope));
  // Also between turns: the open untilIdle stream starts a follow-up turn when a
  // task ends, even a cancelled one, unless it is closed too.
  const aborted = orchestrator.abortThreadStream({
    ...scope,
    clearPendingSignals: true,
  });
  // getActiveThreadRunId can miss a run that abortThreadStream still stops.
  if (!(active || aborted)) {
    return { aborted: false, cancelled, killed };
  }
  const context = liveRuns.get(threadId)?.context;
  liveRuns.delete(threadId);
  await closeActivity(context).catch((error: unknown) => {
    logger.warn('[commands] could not close the plan', { error, threadId });
  });
  return { aborted: true, cancelled, killed };
}

// Slack's own stop button on an agent session. The adapter only aborts Chat
// SDK's turn, which does not reach the Mastra run, its jobs or its subagents.
export async function onAgentSessionStopped(
  event: AgentSessionStoppedEvent
): Promise<void> {
  await setThreadState({
    thread: { id: event.threadId },
    patch: { dropMessagesBefore: Date.now() },
  });
  await stopThread(event.threadId);
}

export const stop: CommandHandler = async ({ message, thread }) => {
  await setThreadState({
    thread,
    patch: { dropMessagesBefore: message.metadata.dateSent.getTime() },
  });
  const { aborted, cancelled, killed } = await stopThread(thread.id);
  const what = [
    aborted ? 'the current turn' : '',
    killed > 0 ? `${killed} running command${killed === 1 ? '' : 's'}` : '',
    cancelled > 0
      ? `${cancelled} background task${cancelled === 1 ? '' : 's'}`
      : '',
  ].filter(Boolean);
  if (what.length === 0) {
    await notify({
      messageId: message.id,
      text: 'Nothing to stop right now.',
      thread,
      user: message.author,
    });
    return;
  }
  await thread.post(`_stopped ${what.join(', ')}._`).catch((error: unknown) => {
    logger.warn('[commands] Failed to post stop confirmation', {
      error,
      threadId: thread.id,
    });
  });
};
