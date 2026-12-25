import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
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
    const thread = chat().thread(threadId);
    await thread.subscribe();
    await setThreadState({ thread, patch: { respondOnThreadMessages: true } });
    return { threadId };
  },
});
