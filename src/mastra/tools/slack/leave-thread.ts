import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { chat } from '../../chat/instance';
import { setThreadState } from '../../chat/state';
import { display, slackTurn } from '../../lib/tool';

export const leaveThreadTool = createTool({
  id: 'leave_thread',
  description:
    'Leave the current thread: stop auto-responding to its messages. Use this when asked to stop following a thread, be quiet, or let people talk without you. You can still be pinged back with a direct @mention.',
  inputSchema: z.strictObject({}),
  transform: display(null),
  execute: async (_input, context) => {
    const { threadId } = slackTurn(context?.requestContext);
    const thread = chat().thread(threadId);
    await setThreadState({
      thread,
      patch: {
        dropMessagesBefore: Date.now(),
        respondOnThreadMessages: false,
      },
    });
    await thread.unsubscribe();
    return { threadId };
  },
});
