import { eq } from 'drizzle-orm';
import { decryptSecret, encryptSecret } from '../../lib/crypto';
import { rawId } from '../../lib/ids';
import type { ModelKey } from '../../types';
import { db } from '../client';
import { modelKeys } from '../schema';

export async function getModelKey(
  userId: string
): Promise<(ModelKey & { lastError?: string }) | undefined> {
  const [row] = await db
    .select()
    .from(modelKeys)
    .where(eq(modelKeys.userId, rawId(userId)));
  if (!row) {
    return;
  }
  return {
    apiKey: decryptSecret(row.apiKey),
    lastError: row.lastError ?? undefined,
    model: row.model,
    provider: row.provider,
  };
}

export async function hasModelKey(userId: string): Promise<boolean> {
  const [row] = await db
    .select({ userId: modelKeys.userId })
    .from(modelKeys)
    .where(eq(modelKeys.userId, rawId(userId)));
  return row !== undefined;
}

export async function setModelKey({
  key,
  userId,
}: {
  key: ModelKey;
  userId: string;
}): Promise<void> {
  const set = {
    apiKey: encryptSecret(key.apiKey),
    lastError: null,
    model: key.model,
    provider: key.provider,
    updatedAt: new Date(),
  };
  await db
    .insert(modelKeys)
    .values({ ...set, userId: rawId(userId) })
    .onConflictDoUpdate({ target: modelKeys.userId, set });
}

export async function setModelKeyError({
  error,
  userId,
}: {
  error: string | null;
  userId: string;
}): Promise<void> {
  await db
    .update(modelKeys)
    .set({ lastError: error })
    .where(eq(modelKeys.userId, rawId(userId)));
}

export async function removeModelKey(userId: string): Promise<void> {
  await db.delete(modelKeys).where(eq(modelKeys.userId, rawId(userId)));
}
