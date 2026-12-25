import { setTimeout as sleep } from 'node:timers/promises';
import type { Message, Thread } from 'chat';
import { agent as agentConfig } from '../config';
import { getMastra } from './instance';
import { notify } from './notify';
import { runChannels } from './state';

interface Waiting {
  message: Message;
  skipped: readonly Message[];
  thread: Thread;
}

const lines = new Map<string, Waiting[]>();
const turns = new Map<string, { count: number; userId: string }>();

export function hasTurn(threadId: string): boolean {
  return turns.has(threadId);
}

// Whose turn a thread is on. A turn spends seconds on history and setup before
// it has a run, and a run can go on without its turn: parked on an approval
// card, or started by a schedule.
export function activePerson(threadId: string): string | undefined {
  const turn = turns.get(threadId);
  if (turn) {
    return turn.userId;
  }
  return getMastra()
    .getAgentById(agentConfig.id)
    .listActiveThreadRuns()
    .map(({ runId }) => runChannels.get(runId))
    .find((channel) => channel?.threadId === threadId)?.userId;
}

export function waitingIds(threadId: string): Set<string> {
  return new Set(
    (lines.get(threadId) ?? []).flatMap(({ message, skipped }) =>
      [...skipped, message].map(({ id }) => id)
    )
  );
}

// Holds a message until nobody else's turn is running and everyone ahead of it
// has gone. More from the person whose turn it is goes straight in. Unless the
// message was dropped, endTurn has to follow.
export async function takeTurn(
  waiting: Waiting
): Promise<'dropped' | 'joined' | 'started'> {
  const { message, thread } = waiting;
  const { userId } = message.author;
  const line = lines.get(thread.id) ?? [];
  lines.set(thread.id, line);
  line.push(waiting);
  const canGo = () => {
    const active = activePerson(thread.id);
    return active ? active === userId : line[0] === waiting;
  };
  while (line.includes(waiting) && !canGo()) {
    // biome-ignore lint/performance/noAwaitInLoops: this polls until the thread is free
    await sleep(agentConfig.turnPollMs);
  }
  const position = line.indexOf(waiting);
  if (position === -1) {
    return 'dropped';
  }
  const joined = activePerson(thread.id) !== undefined;
  line.splice(position, 1);
  if (line.length === 0) {
    lines.delete(thread.id);
  }
  const count = turns.get(thread.id)?.count ?? 0;
  turns.set(thread.id, { count: count + 1, userId });
  return joined ? 'joined' : 'started';
}

// Returns whether that was the thread's last turn.
export function endTurn(threadId: string): boolean {
  const turn = turns.get(threadId);
  if (turn && turn.count > 1) {
    turn.count -= 1;
    return false;
  }
  turns.delete(threadId);
  return true;
}

export async function dropWaiting({
  text,
  threadId,
}: {
  text: string;
  threadId: string;
}): Promise<number> {
  const dropped = lines.get(threadId)?.splice(0) ?? [];
  lines.delete(threadId);
  await Promise.all(
    dropped.map(({ message, thread }) =>
      notify({ messageId: message.id, text, thread, user: message.author })
    )
  );
  return dropped.length;
}

export async function dropAllWaiting(text: string): Promise<void> {
  await Promise.all(
    [...lines.keys()].map((threadId) => dropWaiting({ text, threadId }))
  );
}
