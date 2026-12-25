import ms, { type StringValue } from 'ms';
import { z } from 'zod';
import type { moderationEvents } from '../db/schema';

export type ModerationAction = 'ban' | 'unban';

// The pattern comes first: `ms('90')` reads a bare number as milliseconds.
export const banDurationSchema = z.union([
  z.literal('perm').transform(() => undefined),
  z
    .string()
    .toLowerCase()
    .regex(/^\d+(\.\d+)?[smhdw]$/)
    .transform((text) => Math.round(ms(text as StringValue)))
    // Beyond this the end date stops being one Postgres can store.
    .pipe(z.number().int().positive().max(ms('1000y'))),
]);

export type ModerationEvent = typeof moderationEvents.$inferSelect;

export type NewModerationEvent = Pick<
  typeof moderationEvents.$inferInsert,
  'action' | 'actorId' | 'createdAt' | 'expiresAt' | 'reason' | 'userId'
>;

export type BanStatus =
  | { status: 'banned'; ban: ModerationEvent }
  | { status: 'clear' | 'lookup-failed' };
