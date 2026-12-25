import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { logger } from '../lib/logger';

export const skipTool = createTool({
  id: 'skip',
  description:
    'End this turn immediately and quietly: nothing more runs and nothing is posted. Use for spam, repeated gibberish, low-value messages, events that do not warrant a response, and messages addressed to another person or agent that only mention you. Never use it when someone asked you a question or expects an answer, as a placeholder, to wait for a tool or command, or when a result you can answer from is already in hand. There are two exceptions: a subagent you just launched in the background whose result has not arrived, since its result wakes the thread, and files you just uploaded with a comment that already says everything.',
  inputSchema: z.strictObject({
    reason: z
      .string()
      .optional()
      .describe('Why this message does not need a reply.'),
  }),
  outputSchema: z.strictObject({ skipped: z.boolean() }),
  transform: {
    display: {
      input: () => ({ summary: null }),
    },
  },
  execute: ({ reason }, context) => {
    logger.info('[orchestrator] skipped turn', {
      reason,
      threadId: context.agent?.threadId,
    });
    return Promise.resolve({ skipped: true });
  },
});
