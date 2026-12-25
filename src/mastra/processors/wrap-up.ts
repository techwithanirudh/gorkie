import type {
  ComputeStateSignalArgs,
  Processor,
} from '@mastra/core/processors';
import { wrapUpClearPrompt } from '../prompts/processors';

// A run past its timeout ends with nothing posted or returned, so it is told
// to finish before then. A state signal is appended once per stage instead of
// changing the system prompt, which would void the prompt cache. Signals stay
// in the thread's history, so each key carries the run's start, and the next
// run says the old note no longer applies.
export function wrapUp({
  timeoutMs,
  warnBeforeMs,
  stopBeforeMs,
  warn,
  stop,
}: {
  timeoutMs: number;
  warnBeforeMs: number;
  stopBeforeMs: number;
  warn: string;
  stop: string;
}) {
  return {
    id: 'wrap-up',
    stateId: 'wrap-up',
    name: 'Wrap Up',
    description: 'Tells a run to finish and report as it nears its timeout.',
    computeStateSignal({ state, tracking }: ComputeStateSignalArgs) {
      state.startedAt ??= Date.now();
      const startedAt = Number(state.startedAt);
      const left = timeoutMs - (Date.now() - startedAt);
      if (left <= stopBeforeMs) {
        return {
          mode: 'snapshot' as const,
          cacheKey: `stop-${startedAt}`,
          contents: stop,
        };
      }
      if (left <= warnBeforeMs) {
        return {
          mode: 'snapshot' as const,
          cacheKey: `warn-${startedAt}`,
          contents: warn,
        };
      }
      if (tracking?.currentCacheKey && tracking.currentCacheKey !== 'clear') {
        return {
          mode: 'snapshot' as const,
          cacheKey: 'clear',
          contents: wrapUpClearPrompt,
        };
      }
    },
  } satisfies Processor;
}
