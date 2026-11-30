import type { ProcessOutputResultArgs } from '@mastra/core/processors';
import { addUsage } from '../db/queries/usage';
import { channelContext } from '../lib/context';
import { logger } from '../lib/logger';
import { modelKeyFor, servedByKey } from '../lib/model-key';

export const tokenUsage = {
  id: 'token-usage',
  name: 'Token Usage',
  description:
    'Counts the tokens the shared models used against the requester.',
  async processOutputResult({
    messages,
    requestContext,
    result,
  }: ProcessOutputResultArgs) {
    const { userId } = channelContext(requestContext);
    if (!userId) {
      return messages;
    }
    const key = await modelKeyFor(requestContext);
    const counted = key
      ? result.steps
          .filter((step) => !servedByKey({ key, response: step.response }))
          .map((step) => step.usage)
      : [result.usage];
    const amount = counted.reduce(
      (sum, { cachedInputTokens, inputTokens, outputTokens }) =>
        sum +
        Math.max(0, (inputTokens ?? 0) - (cachedInputTokens ?? 0)) +
        (outputTokens ?? 0),
      0
    );
    await addUsage({ amount, kind: 'tokens', userId }).catch(
      (error: unknown) => {
        logger.warn('[limits] could not count tokens', { error, userId });
      }
    );
    return messages;
  },
};
