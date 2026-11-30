import { parseMemoryRequestContext } from '@mastra/core/memory';
import type { ProcessOutputResultArgs } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import { LRUCache } from 'lru-cache';
import { addUsage } from '../db/queries/usage';
import { channelContext } from '../lib/context';
import { logger } from '../lib/logger';
import { stepUsageSchema } from '../types';

// Observational Memory's observer and reflector are separate model calls that
// no run's usage includes, and their hooks name only the memory thread. So each
// memory thread remembers its latest requester, set when a run ends; an
// observation inside a thread's first turn has no one to charge yet. 5,000
// covers the threads active in a day.
const requesters = new LRUCache<string, string>({ max: 5000 });

export async function chargeMemoryUsage({
  threadId,
  usage,
}: {
  threadId?: string;
  usage?: { inputTokens?: number; outputTokens?: number };
}): Promise<void> {
  const userId = threadId && requesters.get(threadId);
  const amount = (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
  if (!userId || amount === 0) {
    return;
  }
  await addUsage({ amount, kind: 'tokens', userId }).catch((error: unknown) => {
    logger.warn('[limits] could not count memory tokens', { error, userId });
  });
}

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
    const { userId } = channelContext(requestContext);
    const memoryThreadId =
      parseMemoryRequestContext(requestContext)?.thread?.id;
    if (userId && memoryThreadId) {
      requesters.set(memoryThreadId, userId);
    }
    // Every abort in Mastra's loop calls onAbort with the finished steps, and
    // the orchestrator charges them there, so an aborted result is not
    // charged twice when the output processors still run.
    if (result.finishReason !== 'aborted') {
      await chargeSteps({ requestContext, steps: result.steps });
    }
    return messages;
  },
};
