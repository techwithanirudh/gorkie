import type { ProcessOutputResultArgs } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import { z } from 'zod';
import { addUsage } from '../db/queries/usage';
import { channelContext } from '../lib/context';
import { logger } from '../lib/logger';

const stepUsageSchema = z.looseObject({
  usage: z
    .looseObject({
      cachedInputTokens: z.number().nullish(),
      inputTokens: z.number().nullish(),
      outputTokens: z.number().nullish(),
    })
    .nullish(),
});

export async function chargeSteps({
  requestContext,
  steps,
}: {
  requestContext: RequestContext | undefined;
  steps: readonly unknown[];
}): Promise<void> {
  const { userId } = channelContext(requestContext);
  // Summed per step: Mastra's running total turns a count undefined for good
  // once one step lacks it, so a turn ending in a model error was charged 0.
  const amount = steps.reduce<number>((sum, step) => {
    const { cachedInputTokens, inputTokens, outputTokens } =
      stepUsageSchema.safeParse(step).data?.usage ?? {};
    return (
      sum +
      Math.max(0, (inputTokens ?? 0) - (cachedInputTokens ?? 0)) +
      (outputTokens ?? 0)
    );
  }, 0);
  if (!userId || amount === 0) {
    return;
  }
  await addUsage({ amount, kind: 'tokens', userId }).catch((error: unknown) => {
    logger.warn('[limits] could not count tokens', { error, userId });
  });
}

export const tokenUsage = {
  id: 'token-usage',
  name: 'Token Usage',
  description: 'Counts the tokens a run used against its requester.',
  async processOutputResult({
    messages,
    requestContext,
    result,
  }: ProcessOutputResultArgs) {
    // Every abort in Mastra's loop calls onAbort with the finished steps, and
    // the orchestrator charges them there, so an aborted result is not
    // charged twice when the output processors still run.
    if (result.finishReason !== 'aborted') {
      await chargeSteps({ requestContext, steps: result.steps });
    }
    return messages;
  },
};
