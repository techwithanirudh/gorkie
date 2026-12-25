import {
  ProviderHistoryCompat,
  TokenLimiterProcessor,
} from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { Memory } from '@mastra/memory';
import {
  backgroundTasks,
  agent as config,
  subagent,
  wrapUp as wrapUpConfig,
} from '../config';
import { defaultErrorProcessors } from '../lib/error-handling';
import { lowQuota } from '../processors/low-quota';
import { sandbox } from '../processors/sandbox';
import { chargeSteps, tokenUsage } from '../processors/token-usage';
import { moveToolImages } from '../processors/tool-media';
import { wrapUp } from '../processors/wrap-up';
import { nearLimitPrompt, runLimitPrompt } from '../prompts/processors';
import { agentModel } from '../providers';

export function subagentOptions() {
  return {
    model: agentModel,
    errorProcessors: defaultErrorProcessors(),
    maxProcessorRetries: config.maxProcessorRetries,
    // Each delegation is a new thread that nothing reads again, so a shared
    // store would keep every transcript until a restart.
    memory: () => new Memory({ storage: new InMemoryStore() }),
    inputProcessors: [
      wrapUp({
        ...wrapUpConfig.subagent,
        timeoutMs: backgroundTasks.timeoutMs,
        warn: nearLimitPrompt,
        stop: runLimitPrompt,
      }),
      lowQuota,
      new TokenLimiterProcessor({
        limit: config.maxTokens.input,
        trimMode: 'contiguous',
      }),
      new ProviderHistoryCompat({ additionalRules: [moveToolImages] }),
    ],
    outputProcessors: [tokenUsage, sandbox],
    defaultOptions: ({
      requestContext,
    }: {
      requestContext: RequestContext;
    }) => ({
      modelSettings: {
        maxOutputTokens: 16_384,
        reasoning: 'medium' as const,
        timeout: config.modelTimeout,
      },
      maxSteps: subagent.maxSteps,
      // tokenUsage leaves an aborted run to this.
      onAbort: ({ steps }: { steps: unknown[] }) =>
        chargeSteps({ requestContext, steps }),
    }),
  };
}
