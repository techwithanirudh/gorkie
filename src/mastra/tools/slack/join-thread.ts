import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { chat } from '../../chat/instance';
import { setThreadState } from '../../chat/state';
import { display, slackTurn } from '../../lib/tool';

export const joinThreadTool = createTool({
  id: 'join_thread',
  description:
    'Rejoin the current thread: start auto-responding to its messages again after leaving it. Use this when someone asks you to come back, follow along, or start listening again. Without it a thread you left only wakes on a direct @mention of its very first message.',
  inputSchema: z.strictObject({}),
  transform: display(null),
  execute: async (_input, context) => {
    const { threadId } = slackTurn(context?.requestContext);
    const thread = chat().thread(threadId);
    await thread.subscribe();
    await setThreadState({ thread, patch: { respondOnThreadMessages: true } });
    return { threadId };
  },
});
