import type { Thread } from 'chat';
import { LRUCache } from 'lru-cache';
import { z } from 'zod';
import { logger } from '../lib/logger';
import { getMastra } from './instance';

const threadStateSchema = z.looseObject({
  // toolCallId to the Slack user whose turn asked for the approval.
  approvalRequesters: z.record(z.string(), z.string()).optional(),
  dropMessagesBefore: z.number().optional(),
  lastSeenMessage: z.string().optional(),
  respondOnThreadMessages: z.boolean().optional(),
});

type ThreadState = z.infer<typeof threadStateSchema>;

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

// Per Slack thread while turns run in it; the last turn to end removes it.
// `answered` holds the message of each turn whose run answered: turn-footer
// adds it, because channels catches every run failure itself and the handler
// cannot tell a failed run from a good one. `newestMessageId` is the newest
// message handed to a running run: a message that arrives mid-turn backfills
// only what came after it, and the run that ends answered moves
// lastSeenMessage up to it.
export const threadTurns = new Map<
  string,
  { answered: Set<string>; newestMessageId?: string; running: number }
>();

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
