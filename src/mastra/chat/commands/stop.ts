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
import { dropReports, dropWaiting, hasTurn } from '../turn-line';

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

// The kills !stop is still making, per Slack thread.
export const killing = new Map<string, Promise<unknown>>();

async function cancelBackgroundTasks(
  threadId: string
): Promise<PromiseSettledResult<unknown>[]> {
  const manager = getMastra().backgroundTaskManager;
  if (!manager) {
    return [];
  }
  const { tasks } = await manager.listTasks({
    status: ['pending', 'running', 'suspended'],
    threadId,
  });
  return Promise.allSettled(tasks.map((task) => manager.cancel(task.id)));
}

async function stopThread({
  threadId,
  userId,
}: {
  threadId: string;
  userId: string;
}): Promise<{
  aborted: boolean;
  cancelled: number;
  dropped: number;
  failed: number;
  killed: number;
}> {
  const { count: dropped, told } = dropWaiting({
    threadId,
    text: 'This thread was stopped before I got to your message. Send it again if you still want an answer.',
  });
  const reports = dropReports({ threadId, userId });
  // One still loading its history has no run to abort, and stops itself.
  const starting = hasTurn(threadId);
  const threadMemory = await memoryThread(threadId);
  let aborted = false;
  let cancels: PromiseSettledResult<unknown>[] = [];
  if (threadMemory) {
    cancels = await cancelBackgroundTasks(threadMemory.id).catch(
      (error: unknown) => {
        logger.warn('[commands] failed to stop background tasks', {
          error,
          threadId,
        });
        return [];
      }
    );
    aborted = getMastra().getAgentById(agentConfig.id).abortThreadStream({
      threadId: threadMemory.id,
      resourceId: threadMemory.resourceId,
      clearPendingSignals: true,
    });
  }
  // After the abort, because a hung sandbox takes up to a minute to answer.
  const kill = killJobs(threadId).finally(() => killing.delete(threadId));
  killing.set(threadId, kill);
  const context = runContexts.get(threadId);
  if (aborted) {
    runContexts.delete(threadId);
  }
  const [kills] = await Promise.all([
    kill,
    told,
    aborted &&
      closeActivity(context).catch((error: unknown) => {
        logger.warn('[commands] could not close the plan', { error, threadId });
      }),
  ]);
  const failures = [...cancels, ...kills].filter(
    (result) => result.status === 'rejected'
  );
  for (const { reason } of failures) {
    logger.warn('[commands] could not stop a command or background task', {
      error: reason,
      threadId,
    });
  }
  const stopped = (results: PromiseSettledResult<unknown>[]) =>
    results.filter(({ status }) => status === 'fulfilled').length;
  return {
    aborted: aborted || starting,
    cancelled: stopped(cancels) + reports,
    dropped,
    failed: failures.length,
    killed: stopped(kills),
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
  await stopThread({ threadId: event.threadId, userId: event.userId });
}

export const stop: CommandHandler = async ({ message, thread }) => {
  await setThreadState({
    thread,
    patch: { dropMessagesBefore: message.metadata.dateSent.getTime() },
  });
  const { aborted, cancelled, dropped, failed, killed } = await stopThread({
    threadId: thread.id,
    userId: message.author.userId,
  });
  const what = [
    aborted ? 'the current turn' : '',
    killed > 0 ? `${killed} running command${killed === 1 ? '' : 's'}` : '',
    cancelled > 0
      ? `${cancelled} background task${cancelled === 1 ? '' : 's'}`
      : '',
    dropped > 0 ? `${dropped} waiting message${dropped === 1 ? '' : 's'}` : '',
  ].filter(Boolean);
  const outcome = [
    what.length > 0 ? `stopped ${what.join(', ')}.` : '',
    failed > 0
      ? `couldn't stop ${failed} command${failed === 1 ? '' : 's'} or background task${failed === 1 ? '' : 's'}, so try !stop again.`
      : '',
  ].filter(Boolean);
  if (outcome.length > 0) {
    await thread.post(`_${outcome.join(' ')}_`).catch((error: unknown) => {
      logger.warn('[commands] Failed to post stop confirmation', {
        error,
        threadId: thread.id,
      });
    });
    return;
  }
  await notify({
    messageId: message.id,
    text: 'Nothing to stop right now.',
    thread,
    user: message.author,
  });
};
