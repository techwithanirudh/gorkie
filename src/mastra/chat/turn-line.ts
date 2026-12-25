import { setTimeout as sleep } from 'node:timers/promises';
import type { Message, Thread } from 'chat';
import { agent as agentConfig } from '../config';
import { logger } from '../lib/logger';
import type { ChannelContext } from '../types';
import { slack } from './client';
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

// Empties a thread's line. `told` settles once everyone in it has been told.
export function dropWaiting({
  text,
  threadId,
}: {
  text: string;
  threadId: string;
}): { count: number; told: Promise<unknown> } {
  const dropped = lines.get(threadId)?.splice(0) ?? [];
  lines.delete(threadId);
  return {
    count: dropped.length,
    told: Promise.all(
      dropped.map(({ message, thread }) =>
        notify({ messageId: message.id, text, thread, user: message.author })
      )
    ),
  };
}

// Schedule fires and subagent reports waiting for someone else's run to end.
export const heldSignals = new Set<ChannelContext>();

export async function tellLostSignal({
  channel: { threadId, userId },
  reason,
}: {
  channel: ChannelContext;
  reason: string;
}): Promise<void> {
  if (!threadId) {
    return;
  }
  await slack
    .postMessage(
      threadId,
      `${userId ? `<@${userId}> ` : ''}_${reason} before I could get to something you were waiting for here. ask me again if you still want it._`
    )
    .catch((error: unknown) => {
      logger.warn('[chat] could not report a lost signal', { error, threadId });
    });
}

// Whether a turn is being set up, or about to be, that has no run to show for
// it yet. What waits behind an approval card is not.
export function isTurnDue(): boolean {
  const waiting = [...lines.keys()];
  for (const { threadId } of heldSignals) {
    if (threadId) {
      waiting.push(threadId);
    }
  }
  return turns.size > 0 || waiting.some((id) => !activePerson(id));
}

export async function dropAllWaiting(): Promise<void> {
  const text =
    "I'm restarting before I got to your message, so please send it again in a minute.";
  await Promise.all([
    ...[...lines.keys()].map(
      (threadId) => dropWaiting({ text, threadId }).told
    ),
    ...[...heldSignals].map((channel) =>
      tellLostSignal({ channel, reason: 'I restarted' })
    ),
  ]);
}
