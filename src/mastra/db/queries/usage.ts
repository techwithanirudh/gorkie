import { and, eq, gt, sql } from 'drizzle-orm';
import { limitWindowHours } from '../../config';
import { rawId } from '../../lib/ids';
import type { LimitKind } from '../../types';
import { db } from '../client';
import { usage } from '../schema';

const windowOpensAfter = sql`now() - make_interval(hours => ${limitWindowHours})`;

export function readUsage(userId: string) {
  return db
    .select()
    .from(usage)
    .where(
      and(
        eq(usage.userId, rawId(userId)),
        gt(usage.windowStart, windowOpensAfter)
      )
    );
}

export async function addUsage({
  amount,
  ceiling,
  kind,
  userId,
}: {
  amount: number;
  ceiling?: number;
  kind: LimitKind;
  userId: string;
}): Promise<boolean> {
  const expired = sql`${usage.windowStart} <= ${windowOpensAfter}`;
  const rows = await db
    .insert(usage)
    .values({ kind, used: amount, userId: rawId(userId) })
    .onConflictDoUpdate({
      target: [usage.userId, usage.kind],
      set: {
        used: sql`case when ${expired} then excluded.used else ${usage.used} + excluded.used end`,
        windowStart: sql`case when ${expired} then now() else ${usage.windowStart} end`,
      },
      ...(ceiling === undefined
        ? {}
        : { setWhere: sql`${expired} or ${usage.used} < ${ceiling}` }),
    })
    .returning({ used: usage.used });
  return rows.length > 0;
}

// Hands back one unit of a counted action that did not happen.
export async function refundUsage({
  kind,
  userId,
}: {
  kind: LimitKind;
  userId: string;
}): Promise<void> {
  await db
    .update(usage)
    .set({ used: sql`greatest(${usage.used} - 1, 0)` })
    .where(and(eq(usage.userId, rawId(userId)), eq(usage.kind, kind)));
}
