import type {
  ProcessOutputResultArgs,
  ProcessToolResultArgs,
} from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import { getMastra } from '../chat/instance';
import { agent as agentConfig, sandbox as sandboxConfig } from '../config';
import { channelContext } from '../lib/context';
import { logger } from '../lib/logger';
import { memoryThread } from '../lib/memory';
import {
  getSandbox,
  pauseSandbox,
  usedSandbox,
  workspaceToolNames,
} from '../workspace';
import { restoreJobs, runningJobCount } from '../workspace/jobs';

async function hasRunningBackgroundTask(
  requestContext: RequestContext
): Promise<boolean> {
  const { threadId } = channelContext(requestContext);
  const manager = getMastra().backgroundTaskManager;
  if (!(threadId && manager)) {
    return false;
  }
  try {
    const thread = await memoryThread({
      agent: getMastra().getAgentById(agentConfig.id),
      externalThreadId: threadId,
    });
    if (!thread) {
      return false;
    }
    const { tasks } = await manager.listTasks({
      status: ['pending', 'running'],
      threadId: thread.id,
    });
    return tasks.length > 0;
  } catch (error) {
    logger.warn('[sandbox] could not check background tasks', { error });
    return true;
  }
}

// Mastra skips the `sandbox` output processor on an aborted or thrown turn, so
// `onAbort`/`onError` call this too, or the sandbox stays live until its own
// timeout.
export async function pauseIdleSandbox(
  requestContext: RequestContext
): Promise<void> {
  if (
    runningJobCount(channelContext(requestContext).threadId) === 0 &&
    !(await hasRunningBackgroundTask(requestContext))
  ) {
    await pauseSandbox(requestContext);
  }
}

export const sandbox = {
  id: 'sandbox',
  name: 'Sandbox Lifecycle',
  description:
    'Extends sandbox lifetime during active tool use, then pauses it once the turn finishes.',
  async processToolResult(args: ProcessToolResultArgs) {
    const { requestContext, toolName } = args;
    if (!requestContext) {
      return;
    }
    if (!(usedSandbox(requestContext) || workspaceToolNames.has(toolName))) {
      return;
    }
    try {
      const sandbox = await getSandbox(requestContext);
      await sandbox?.retryOnDead(() =>
        sandbox.e2b.setTimeout(sandboxConfig.timeout)
      );
    } catch (error) {
      logger.debug('[sandbox] failed to extend lifetime', { error });
    }
  },
  async processOutputResult(args: ProcessOutputResultArgs) {
    const { requestContext, messages } = args;
    const { threadId } = channelContext(requestContext);
    const live =
      requestContext && threadId && usedSandbox(requestContext)
        ? await getSandbox(requestContext).catch(() => undefined)
        : undefined;
    if (live && threadId) {
      await restoreJobs({ sandbox: live, threadId });
    }
    if (requestContext) {
      await pauseIdleSandbox(requestContext);
    }
    return messages;
  },
};
