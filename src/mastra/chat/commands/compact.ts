import { Memory } from '@mastra/memory';
import { agent as agentConfig } from '../../config';
import { logger } from '../../lib/logger';
import { memoryThread } from '../../lib/memory';
import type { CommandHandler } from '../../types';
import { getMastra } from '../instance';
import { notify } from '../notify';

async function compactThread(slackThreadId: string): Promise<string> {
  const agent = getMastra().getAgentById(agentConfig.id);
  const memory = await agent.getMemory();
  const om = memory instanceof Memory ? await memory.omEngine : null;
  if (!(memory && om)) {
    return 'nothing to compact in this thread yet.';
  }
  const thread = await memoryThread({ agent, externalThreadId: slackThreadId });
  if (!thread?.resourceId) {
    return 'nothing to compact in this thread yet.';
  }
  const { id: threadId, resourceId } = thread;
  if (agent.listActiveThreadRuns().some((run) => run.threadId === threadId)) {
    return "i'm still replying here. wait for me to finish, or `!stop` me, then compact.";
  }
  const before = (await om.getRecord(threadId, resourceId))
    ?.observationTokenCount;
  // Without force, observe() skips a thread under the observation threshold,
  // which is most of them; reflect() then condenses what the log holds.
  const observed = await om.observe({ force: true, threadId, resourceId });
  const reflected = observed.reflected
    ? observed
    : await om.reflect(threadId, resourceId);
  if (!(observed.observed || reflected.reflected)) {
    return 'nothing to compact in this thread yet.';
  }
  const after = reflected.record.observationTokenCount;
  return before
    ? `compacted this thread's memory from about ${before.toLocaleString()} to ${after.toLocaleString()} tokens.`
    : `compacted this thread's memory to about ${after.toLocaleString()} tokens.`;
}

// Runs detached because compaction makes slow model calls, and awaiting here
// would hold the thread lock and queue !stop behind it.
export const compact: CommandHandler = ({ message, thread }) => {
  compactThread(thread.id)
    .catch((error: unknown) => {
      logger.error('[commands] compact failed', { error, threadId: thread.id });
      return "i couldn't compact this thread just now. try again in a minute.";
    })
    .then((text) =>
      notify({ messageId: message.id, text, thread, user: message.author })
    )
    // notify logs its own failures.
    .catch(() => undefined);
  return Promise.resolve();
};
