import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { AgentRuleError, mayFollowThreads } from '../../chat/agent-rules';
import { slack } from '../../chat/client';
import { chat } from '../../chat/instance';
import { setThreadState } from '../../chat/state';
import { channelContext } from '../../lib/context';
import { input, output } from '../../types/tools/index';

export const joinThreadTool = createTool({
  id: 'join_thread',
  description:
    'Rejoin the current thread: start auto-responding to its messages again after leaving it. Use this when someone asks you to come back, follow along, or start listening again. Without it, a thread you left only wakes you when someone @mentions you, and a mention in a reply does not start auto-responding again.',
  inputSchema: input({}),
  outputSchema: output({ threadId: z.string() }),
  transform: {
    display: {
      input: () => ({ summary: null }),
    },
  },
  execute: async (_input, context) => {
    const { threadId } = channelContext(context.requestContext);
    if (!threadId) {
      throw new Error('No current thread.');
    }
    const rules = await slack.policy.rules(
      slack.decodeThreadId(threadId).channel
    );
    if (!mayFollowThreads(rules)) {
      throw new AgentRuleError({
        action: 'follow this thread. People can still mention me each time',
        restriction: rules.restrictions.has('no-agent-thread-subscriptions')
          ? 'no-agent-thread-subscriptions'
          : 'no-agent-reads',
        rules,
      });
    }
    const thread = chat().thread(threadId);
    await thread.subscribe();
    await setThreadState({ thread, patch: { respondOnThreadMessages: true } });
    return { threadId };
  },
});
