import { and, eq, lt } from 'drizzle-orm';
import { db } from '../client';
import { unfinishedTurns } from '../schema';

export async function saveUnfinishedTurn(turn: {
  messageId: string;
  threadId: string;
  userId: string;
}): Promise<void> {
  // This process's clock, because takeUnfinishedTurns compares it with one.
  await db
    .insert(unfinishedTurns)
    .values({ ...turn, startedAt: new Date() })
    .onConflictDoNothing();
}

export async function deleteUnfinishedTurn({
  messageId,
  threadId,
}: {
  messageId: string;
  threadId: string;
}): Promise<void> {
  await db
    .delete(unfinishedTurns)
    .where(
      and(
        eq(unfinishedTurns.threadId, threadId),
        eq(unfinishedTurns.messageId, messageId)
      )
    );
}

// Deletes what it returns, so another restart does not report it again.
export async function takeUnfinishedTurns(
  before: Date
): Promise<{ threadId: string; userId: string }[]> {
  return await db
    .delete(unfinishedTurns)
    .where(lt(unfinishedTurns.startedAt, before))
    .returning({
      threadId: unfinishedTurns.threadId,
      userId: unfinishedTurns.userId,
    });
}
