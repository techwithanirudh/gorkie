import type { moderationEvents } from '../db/schema';

export type ModerationAction = 'ban' | 'unban';

export type ModerationEvent = typeof moderationEvents.$inferSelect;

export type NewModerationEvent = Pick<
  typeof moderationEvents.$inferInsert,
  'action' | 'actorId' | 'createdAt' | 'expiresAt' | 'reason' | 'userId'
>;
