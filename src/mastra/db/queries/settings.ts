import { eq } from 'drizzle-orm';
import { rawId } from '../../lib/ids';
import {
  type GitHubSettings,
  githubPermissionSchema,
} from '../../types/github';
import { db } from '..';
import { userSettings } from '../schema';

async function upsertSettings({
  set,
  userId,
}: {
  set: Omit<typeof userSettings.$inferInsert, 'updatedAt' | 'userId'>;
  userId: string;
}): Promise<void> {
  const values = { ...set, updatedAt: new Date() };
  await db
    .insert(userSettings)
    .values({ ...values, userId: rawId(userId) })
    .onConflictDoUpdate({ target: userSettings.userId, set: values });
}

async function readSettings(userId: string) {
  const [row] = await db
    .select()
    .from(userSettings)
    .where(eq(userSettings.userId, rawId(userId)));
  return row;
}

export async function getInstructions(
  userId: string
): Promise<string | undefined> {
  return (await readSettings(userId))?.instructions ?? undefined;
}

export async function setInstructions({
  userId,
  instructions,
}: {
  userId: string;
  instructions: string | undefined;
}): Promise<void> {
  await upsertSettings({
    set: { instructions: instructions ?? null },
    userId,
  });
}

export async function getGitHubSettings(
  userId: string
): Promise<GitHubSettings> {
  const row = await readSettings(userId);
  return {
    permission: githubPermissionSchema.parse(row?.githubPermission),
    threads: row?.githubThreads === true,
  };
}

export async function setGitHubSettings({
  permission,
  threads,
  userId,
}: GitHubSettings & { userId: string }): Promise<void> {
  await upsertSettings({
    set: { githubPermission: permission, githubThreads: threads },
    userId,
  });
}

export async function clearGitHubSettings(userId: string): Promise<void> {
  await db
    .update(userSettings)
    .set({ githubPermission: null, githubThreads: null, updatedAt: new Date() })
    .where(eq(userSettings.userId, rawId(userId)));
}
