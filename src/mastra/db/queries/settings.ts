import { eq, isNotNull } from 'drizzle-orm';
import { rawId } from '../../lib/ids';
import { type GitHubSettings, githubPermissionSchema } from '../../types';
import { db } from '../client';
import { userSettings } from '../schema';

export async function getInstructions(
  userId: string
): Promise<string | undefined> {
  const [row] = await db
    .select({ instructions: userSettings.instructions })
    .from(userSettings)
    .where(eq(userSettings.userId, rawId(userId)));
  return row?.instructions ?? undefined;
}

export async function setInstructions({
  userId,
  instructions,
}: {
  userId: string;
  instructions: string | undefined;
}): Promise<void> {
  const set = { instructions: instructions ?? null, updatedAt: new Date() };
  await db
    .insert(userSettings)
    .values({ ...set, userId: rawId(userId) })
    .onConflictDoUpdate({ target: userSettings.userId, set });
}

export async function getGitHubSettings(
  userId: string
): Promise<GitHubSettings> {
  const [row] = await db
    .select({
      permission: userSettings.githubPermission,
      threads: userSettings.githubThreads,
    })
    .from(userSettings)
    .where(eq(userSettings.userId, rawId(userId)));
  return {
    permission: githubPermissionSchema.parse(row?.permission),
    threads: row?.threads === true,
  };
}

export async function setGitHubSettings({
  permission,
  threads,
  userId,
}: GitHubSettings & { userId: string }): Promise<void> {
  const set = {
    githubPermission: permission,
    githubThreads: threads,
    updatedAt: new Date(),
  };
  await db
    .insert(userSettings)
    .values({ ...set, instructions: null, userId: rawId(userId) })
    .onConflictDoUpdate({ target: userSettings.userId, set });
}

export async function clearGitHubSettings(userId: string): Promise<void> {
  await db
    .update(userSettings)
    .set({
      githubPermission: null,
      githubThreads: null,
      updatedAt: new Date(),
    })
    .where(eq(userSettings.userId, rawId(userId)));
}

export async function saveOptIn(userId: string): Promise<void> {
  const set = { optedInAt: new Date(), updatedAt: new Date() };
  await db
    .insert(userSettings)
    .values({ ...set, userId: rawId(userId) })
    .onConflictDoUpdate({ target: userSettings.userId, set });
}

export async function savedOptIns(): Promise<string[]> {
  const rows = await db
    .select({ userId: userSettings.userId })
    .from(userSettings)
    .where(isNotNull(userSettings.optedInAt));
  return rows.map(({ userId }) => userId);
}
