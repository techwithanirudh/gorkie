import type {
  ComputeStateSignalArgs,
  Processor,
} from '@mastra/core/processors';
import { listMCPServers } from '../db/queries/mcps';
import { channelContext } from '../lib/context';
import { usage } from '../lib/limits';
import { logger } from '../lib/logger';
import {
  lowQuotaPrompt,
  mcpDownPrompt,
  mcpUpPrompt,
  quotaClearPrompt,
  wrapUpClearPrompt,
} from '../prompts/processors';

interface Signal {
  cacheKey: string;
  contents: string;
}

// A state signal lands in the thread only when its cacheKey changes, so a
// note appears once per change instead of on every step, and it is appended
// rather than placed in the system prompt, which keeps the cached prefix
// intact. Once the condition is gone, one `clear` note says so.
function snapshotOrClear({
  clear,
  signal,
  tracking,
}: {
  clear: Signal;
  signal: Signal | undefined;
  tracking: ComputeStateSignalArgs['tracking'];
}) {
  if (signal) {
    return { mode: 'snapshot' as const, ...signal };
  }
  if (
    tracking?.currentCacheKey &&
    tracking.currentCacheKey !== clear.cacheKey
  ) {
    return { mode: 'snapshot' as const, ...clear };
  }
}

export const lowQuota = {
  id: 'low-quota',
  stateId: 'quota',
  name: 'Low Quota',
  description: 'Tells the model when a usage limit passes 80%, 90% or 100%.',
  async computeStateSignal({
    requestContext,
    tracking,
  }: ComputeStateSignalArgs) {
    const { userId } = channelContext(requestContext);
    if (!userId) {
      return;
    }
    const lines = (
      await usage(userId).catch((error: unknown) => {
        logger.warn('[limits] could not read usage', { error, userId });
        return [];
      })
    ).flatMap(({ max, noun, used }) => {
      const share = used / max;
      if (share >= 1) {
        return [`${noun}: used up`];
      }
      const level = [0.9, 0.8].find((mark) => share >= mark);
      return level ? [`${noun}: past ${level * 100}%`] : [];
    });
    return snapshotOrClear({
      clear: { cacheKey: 'clear', contents: quotaClearPrompt },
      signal:
        lines.length > 0
          ? { cacheKey: lines.join('|'), contents: lowQuotaPrompt(lines) }
          : undefined,
      tracking,
    });
  },
} satisfies Processor;

export const mcpStatus = {
  id: 'mcp-status',
  stateId: 'mcps',
  name: 'MCP Status',
  description: "Tells the model when one of the person's MCP servers is down.",
  async computeStateSignal({
    requestContext,
    tracking,
  }: ComputeStateSignalArgs) {
    const { userId } = channelContext(requestContext);
    if (!userId) {
      return;
    }
    const failed = (
      await listMCPServers(userId).catch((error: unknown) => {
        logger.debug('[mcp-status] could not load servers', { error, userId });
        return [];
      })
    )
      .filter((server) => server.lastError)
      .map((server) => server.name);
    return snapshotOrClear({
      clear: { cacheKey: 'up', contents: mcpUpPrompt },
      signal:
        failed.length > 0
          ? { cacheKey: failed.join('|'), contents: mcpDownPrompt(failed) }
          : undefined,
      tracking,
    });
  },
} satisfies Processor;

// A run past its timeout ends with nothing posted or returned, so it is told
// to finish before then. Signals stay in the thread's history, so each key
// carries the run's start, and the next run says the old note no longer
// applies.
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
      state['startedAt'] ??= Date.now();
      const startedAt = Number(state['startedAt']);
      const left = timeoutMs - (Date.now() - startedAt);
      const stage =
        left <= stopBeforeMs
          ? { cacheKey: `stop-${startedAt}`, contents: stop }
          : { cacheKey: `warn-${startedAt}`, contents: warn };
      return snapshotOrClear({
        clear: { cacheKey: 'clear', contents: wrapUpClearPrompt },
        signal:
          left <= warnBeforeMs || left <= stopBeforeMs ? stage : undefined,
        tracking,
      });
    },
  } satisfies Processor;
}
