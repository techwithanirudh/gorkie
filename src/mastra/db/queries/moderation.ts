import { desc, eq } from 'drizzle-orm';
import type {
  ModerationEvent,
  NewModerationEvent,
} from '../../types/moderation';
import { db } from '..';
import { moderationEvents } from '../schema';

function isLive(row: ModerationEvent): boolean {
  return (
    row.action === 'ban' && !(row.expiresAt && row.expiresAt <= new Date())
  );
}

export async function activeBan(
  userId: string
): Promise<ModerationEvent | undefined> {
  const [row] = await db
    .select()
    .from(moderationEvents)
    .where(eq(moderationEvents.userId, userId))
    .orderBy(desc(moderationEvents.createdAt))
    .limit(1);
  return row && isLive(row) ? row : undefined;
}

export async function activeBans(): Promise<ModerationEvent[]> {
  const rows = await db
    .selectDistinctOn([moderationEvents.userId])
    .from(moderationEvents)
    .orderBy(moderationEvents.userId, desc(moderationEvents.createdAt));
  return rows.filter(isLive);
}

export async function recordDecision(
  row: NewModerationEvent
): Promise<ModerationEvent> {
  const [event] = await db.insert(moderationEvents).values(row).returning();
  if (!event) {
    throw new Error(`Could not record the ${row.action}.`);
  }
  return event;
}

export async function getModerationEvent(
  id: string
): Promise<ModerationEvent | undefined> {
  const [row] = await db
    .select()
    .from(moderationEvents)
    .where(eq(moderationEvents.id, id));
  return row;
}
