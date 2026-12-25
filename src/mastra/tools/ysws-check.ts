import { CHAT_CHANNEL_RENDER_CONTEXT_KEY } from '@mastra/core/channels';
import { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { researchAgent } from '../agents/research';
import { yswsCheck as config } from '../config';
import { logger } from '../lib/logger';
import { shareSlackBudget } from '../lib/slack-budget';
import { yswsCheckPrompt } from '../prompts/agents/research';
import { input, output } from '../types/tools/index';

// agent-research runs in the background, so a turn that delegated its check
// ended with skip or wait and the answer never came. This runs the same
// research agent inline and returns its verdict as an ordinary tool result.
export const yswsCheckTool = createTool({
  id: 'ysws_check',
  description:
    'Fact-check a YSWS answer before sending it. Required once per turn after ysws_lookup, and the turn cannot answer until it has run. Pass the question, your draft and every claim in it with its source. A research agent rechecks each claim and returns it as confirmed, wrong, conflicting or unverifiable, in this turn. Answer from its result.',
  inputSchema: input({
    question: z.string().min(1).describe('What the person asked.'),
    draft: z.string().min(1).describe('Your draft answer, exactly as written.'),
    claims: z
      .array(z.string().min(1))
      .min(1)
      .describe(
        'Each claim in the draft with the source you used: program open for new ships, deadline, item, price, hours with the sum, rate, what a grant covers, and every "none" claim with what you searched.'
      ),
  }),
  outputSchema: output({ report: z.string() }),
  transform: {
    display: {
      input: () => ({ summary: 'checking the answer' }),
    },
  },
  execute: async (
    { claims, draft, question },
    { abortSignal, requestContext }
  ) => {
    // An aborted run closes the Slack stream its context points at, so without
    // this the checker's timeout would drop the parent turn's answer.
    const checkerContext = new RequestContext(requestContext.entries());
    checkerContext.delete(CHAT_CHANNEL_RENDER_CONTEXT_KEY);
    shareSlackBudget({ from: requestContext, to: checkerContext });
    const started = Date.now();
    const timeout = AbortSignal.timeout(config.timeoutMs);
    try {
      const { finishReason, text } = await researchAgent.generate(
        yswsCheckPrompt({ claims, draft, question }),
        {
          requestContext: checkerContext,
          maxSteps: config.maxSteps,
          prepareStep: () =>
            Date.now() - started > config.reportAfterMs
              ? { toolChoice: 'none' }
              : undefined,
          abortSignal: abortSignal
            ? AbortSignal.any([abortSignal, timeout])
            : timeout,
        }
      );
      // An aborted run resolves with the text of its finished steps.
      if (finishReason === 'aborted') {
        throw new Error('The checker was stopped before it finished.');
      }
      return {
        report:
          text.trim() ||
          'The checker returned nothing. Answer from what you verified yourself and say which claims are unchecked.',
      };
    } catch (error) {
      if (abortSignal?.aborted) {
        throw error;
      }
      logger.warn('[ysws_check] checker failed', { error });
      return {
        report:
          'The checker did not finish. Answer now from what you verified yourself, and say which claims are unchecked.',
      };
    }
  },
});
