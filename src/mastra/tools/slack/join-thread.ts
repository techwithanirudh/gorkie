import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { channelAgentTags } from '../../chat/agent-tags-policy';
import { chat } from '../../chat/instance';
import { setThreadState } from '../../chat/state';
import { channelContext } from '../../lib/context';
import { rawId } from '../../lib/ids';
import { input, output } from '../../types/tools/index';

export const joinThreadTool = createTool({
  id: 'join_thread',
  description:
    'Rejoin the current thread: start auto-responding to its messages again after leaving it. Use this when someone asks you to come back, follow along, or start listening again. Without it a thread you left only wakes on a direct @mention of its very first message.',
  inputSchema: input({}),
  outputSchema: output({ threadId: z.string() }),
  transform: {
    display: {
      input: () => ({ summary: null }),
      output: ({ output }) => ({
        summary: `rejoined thread ${output?.threadId ?? ''}`,
      }),
    },
  },
  execute: async (_input, context) => {
    const { threadId } = channelContext(context?.requestContext);
    if (!threadId) {
      throw new Error('No current thread.');
    }
    const policy = await channelAgentTags(rawId(threadId));
    if (policy.rules.noAgentThreadSubscriptions) {
      throw new Error(
        "This channel's topic or description sets !--no-agent-thread-subscriptions--!, so gorkie can't follow threads here. It can still reply when someone mentions it directly."
      );
    }
    if (policy.rules.noAgentReads) {
      throw new Error(
        "This channel's topic or description sets !--no-agent-reads--!, so gorkie can't subscribe to read messages here."
      );
    }
    const thread = chat().thread(threadId);
    await thread.subscribe();
    await setThreadState({ thread, patch: { respondOnThreadMessages: true } });
    return { threadId };
  },
});
