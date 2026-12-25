import type { AgentSessionStoppedEvent } from 'chat';
import { agent as agentConfig } from '../../config';
import { logger } from '../../lib/logger';
import { memoryThread } from '../../lib/memory';
import type { CommandHandler } from '../../types';
import { killJobs } from '../../workspace/jobs';
import { getMastra } from '../instance';
import { notify } from '../notify';
import { setThreadState, threadState } from '../state';
import { closeActivity, runContexts } from '../status';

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
  return cancelled.filter(({ status }) => status === 'fulfilled').length;
}

async function stopThread(threadId: string): Promise<{
  outcome: 'aborted' | 'cancelled' | 'idle';
  killed: number;
  cancelled: number;
  failed: boolean;
}> {
  const orchestrator = getMastra().getAgentById(agentConfig.id);
  const { failed, killed } = await killJobs(threadId);
  const threadMemory = await memoryThread({
    agent: orchestrator,
    externalThreadId: threadId,
  });
  if (!threadMemory) {
    return {
      outcome: killed > 0 ? 'cancelled' : 'idle',
      killed,
      cancelled: 0,
      failed,
    };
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
  if (active || aborted) {
    const context = runContexts.get(threadId);
    runContexts.delete(threadId);
    await closeActivity(context).catch((error: unknown) => {
      logger.warn('[commands] could not close the plan', { error, threadId });
    });
    return { outcome: 'aborted', killed, cancelled, failed };
  }
  return {
    outcome: cancelled > 0 || killed > 0 ? 'cancelled' : 'idle',
    killed,
    cancelled,
    failed,
  };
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
  const { outcome, killed, cancelled, failed } = await stopThread(thread.id);
  if (outcome !== 'idle') {
    const what = [
      outcome === 'aborted' ? 'the current turn' : '',
      killed > 0 ? `${killed} running command${killed === 1 ? '' : 's'}` : '',
      cancelled > 0
        ? `${cancelled} background task${cancelled === 1 ? '' : 's'}`
        : '',
    ].filter(Boolean);
    await thread
      .post(
        `_stopped ${what.join(', ')}.${failed ? ' some commands may still be running, so try again.' : ''}_`
      )
      .catch((error: unknown) => {
        logger.warn('[commands] Failed to post stop confirmation', {
          error,
          threadId: thread.id,
        });
      });
    return;
  }
  await notify({
    messageId: message.id,
    text: failed
      ? "I couldn't stop everything, so some commands may still be running. Try again."
      : 'Nothing to stop right now.',
    thread,
    user: message.author,
  });
};
