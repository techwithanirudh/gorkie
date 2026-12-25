import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { getMastra } from '../chat/instance';
import { channelContext } from '../lib/context';
import { rawId } from '../lib/ids';
import { logger } from '../lib/logger';
import { input, output } from '../types/tools/index';

export const submitFeedbackTool = createTool({
  id: 'submit_feedback',
  description:
    'Record feedback about gorkie itself (a bug, praise, or a requested change) so it reaches the maintainers.',
  inputSchema: input({
    kind: z
      .enum(['bug', 'praise', 'suggestion', 'other'])
      .describe(
        'bug when something misbehaved, suggestion for a requested change or new capability, praise when something worked well, other when none fit.'
      ),
    body: z
      .string()
      .min(1)
      .describe(
        'The feedback as a self-contained report: what they were doing, what happened, and what they expected.'
      ),
  }),
  outputSchema: output({ kind: z.string() }),
  transform: {
    display: {
      input: () => ({ summary: 'saving feedback' }),
    },
  },
  execute: async ({ kind, body }, context) => {
    const ctx = channelContext(context.requestContext);
    if (!ctx.userId) {
      throw new Error('No current user to attribute this feedback to.');
    }

    const correlationContext =
      context.tracingContext?.currentSpan?.getCorrelationContext?.();
    if (!correlationContext) {
      throw new Error('No active trace to attach this feedback to.');
    }

    const { observability } = getMastra();
    if (!observability.addFeedback) {
      throw new Error('Feedback is not supported by this observability setup.');
    }

    await observability.addFeedback({
      correlationContext,
      feedback: {
        feedbackSource: 'user',
        feedbackType: kind,
        feedbackUserId: rawId(ctx.userId),
        metadata: {
          channelId: ctx.channelId ? rawId(ctx.channelId) : undefined,
          messageId: ctx.messageId,
          threadId: ctx.threadId,
        },
        value: body,
      },
    });

    logger.info('[feedback] recorded', {
      kind,
      traceId: correlationContext.traceId,
      userId: ctx.userId,
    });
    return { kind };
  },
});
