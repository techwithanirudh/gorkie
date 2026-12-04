import type { Thread } from 'chat';
import { LRUCache } from 'lru-cache';
import { channelContext } from '../lib/context';
import { logger } from '../lib/logger';
import { type ThreadState, threadStateSchema } from '../types/thread';
import { getMastra } from './instance';

// Mastra's threadState domain, because Chat SDK's thread.state is an in-process
// Map under channels' MastraStateAdapter and a restart empties it. The domain's
// types only name 'task' and 'goal', but it stores any type.
async function stateStore() {
  const store = await getMastra().getStorage()?.getStore('threadState');
  if (!store) {
    throw new Error('The threadState storage domain is not configured.');
  }
  return store;
}

// Keyed by turnKey. A turn adds itself before the run and turn-footer flips it
// once the run answered, because channels catches every run failure itself and
// the handler cannot tell a failed run from a good one.
export const answeredTurns = new Map<string, boolean>();

// The newest message handed to a run that is still going, per thread. A message
// that arrives mid-turn backfills only what came after it, and the run that
// ends answered moves lastSeenMessage up to it.
export const inFlightMessages = new Map<string, string>();

export function turnKey({
  messageId,
  threadId,
}: {
  messageId: string | undefined;
  threadId: string | undefined;
}): string {
  return `${threadId}:${messageId}`;
}

export const stoppedBeforeAnswering =
  'Something went wrong and I stopped before answering. Mention me again to retry.';

const cache = new LRUCache<string, ThreadState>({ max: 5000 });
const pendingWrites = new Map<string, Promise<void>>();

async function loadState(threadId: string): Promise<ThreadState> {
  const cached = cache.get(threadId);
  if (cached) {
    return cached;
  }
  const store = await stateStore();
  const stored = await store.getState({ threadId, type: 'gorkie:chat' });
  const state = threadStateSchema.safeParse(stored ?? {}).data ?? {};
  cache.set(threadId, state);
  return state;
}

export async function threadState(
  thread: Pick<Thread, 'id'>
): Promise<ThreadState | null> {
  try {
    return await loadState(thread.id);
  } catch (error) {
    logger.error('[chat] failed to read thread state', {
      error,
      threadId: thread.id,
    });
    return null;
  }
}

export async function setThreadState({
  patch,
  thread,
}: {
  patch: ThreadState;
  thread: Pick<Thread, 'id'>;
}): Promise<void> {
  const previous = pendingWrites.get(thread.id);
  const write = (async () => {
    await previous;
    try {
      const value = { ...(await loadState(thread.id)), ...patch };
      const store = await stateStore();
      await store.setState({ threadId: thread.id, type: 'gorkie:chat', value });
      cache.set(thread.id, value);
    } catch (error) {
      logger.error('[chat] failed to save thread state', {
        error,
        threadId: thread.id,
      });
    }
  })();
  pendingWrites.set(thread.id, write);
  await write;
  if (pendingWrites.get(thread.id) === write) {
    pendingWrites.delete(thread.id);
  }
}

// Threads with a person present right now: their message started the run, or
// their approval click is resuming it. Scheduled fires, wait wakes and
// background-task wakes run outside both, so no grant applies to them.
const liveRuns = new Map<string, number>();

export async function whileLive({
  run,
  threadId,
}: {
  run: () => Promise<void>;
  threadId: string;
}): Promise<void> {
  liveRuns.set(threadId, (liveRuns.get(threadId) ?? 0) + 1);
  try {
    await run();
  } finally {
    const left = (liveRuns.get(threadId) ?? 1) - 1;
    if (left > 0) {
      liveRuns.set(threadId, left);
    } else {
      liveRuns.delete(threadId);
    }
  }
}

export const everyTool = '*';

export function liveGrants({
  state,
  userId,
}: {
  state: ThreadState | null;
  userId: string;
}): Record<string, number> {
  const now = Date.now();
  return Object.fromEntries(
    Object.entries(state?.approvalGrants?.[userId] ?? {}).filter(
      ([, until]) => until > now
    )
  );
}

export async function grantApproval({
  thread,
  tool,
  userId,
}: {
  thread: Pick<Thread, 'id'>;
  tool: string;
  userId: string;
}): Promise<void> {
  const state = await threadState(thread);
  await setThreadState({
    thread,
    patch: {
      approvalGrants: {
        ...state?.approvalGrants,
        [userId]: {
          ...liveGrants({ state, userId }),
          [tool]: Date.now() + 24 * 60 * 60 * 1000,
        },
      },
    },
  });
}

// `everything` says whether a '*' grant may cover this call; a grant naming
// the tool covers it either way, because the person picked that tool.
export async function grantAllows({
  everything,
  requestContext,
  toolName,
}: {
  everything: boolean;
  requestContext: Parameters<typeof channelContext>[0];
  toolName: string;
}): Promise<boolean> {
  const { botUserId, messageId, threadId, userId } =
    channelContext(requestContext);
  if (!(threadId && userId && messageId && liveRuns.has(threadId))) {
    return false;
  }
  if (userId === botUserId || userId === 'USLACKBOT') {
    return false;
  }
  const grants = liveGrants({
    state: await threadState({ id: threadId }),
    userId,
  });
  return toolName in grants || (everything && everyTool in grants);
}
