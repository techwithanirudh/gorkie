import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { logger } from '../lib/logger';

export const skipTool = createTool({
  id: 'skip',
  description:
    'End this turn immediately and quietly: nothing more runs and nothing is posted. Use for spam, repeated gibberish, low-value messages, events that do not warrant a response, and messages addressed to another person or agent that only mention you. Never use it when someone asked you a question or expects an answer, as a placeholder, to wait for a tool, subagent or command, or when a result you can answer from is already in hand. A background task that is still running wakes the thread itself when it finishes.',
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
      output: () => ({ summary: 'turn skipped' }),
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
