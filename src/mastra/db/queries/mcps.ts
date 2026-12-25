import { and, asc, eq, sql } from 'drizzle-orm';
import { decryptSecret, encryptSecret } from '../../lib/crypto';
import { rawId } from '../../lib/ids';
import { logger } from '../../lib/logger';
import {
  type MCPServerConfig,
  type StoredMCPServer,
  type ToolPermission,
  toolPermissionSchema,
} from '../../types';
import { db } from '../client';
import { mcpServers } from '../schema';

export async function listMCPServers(
  userId: string
): Promise<StoredMCPServer[]> {
  const rows = await db
    .select()
    .from(mcpServers)
    .where(eq(mcpServers.userId, rawId(userId)))
    .orderBy(asc(mcpServers.createdAt));
  return rows.map((row) => {
    const server = {
      name: row.name,
      permission: toolPermissionSchema.parse(row.permission),
      url: row.url,
    };
    try {
      return {
        ...server,
        token: row.token ? decryptSecret(row.token) : undefined,
        lastError: row.lastError ?? undefined,
        tokenUnreadable: false,
      };
    } catch (error) {
      logger.warn('[mcp] could not decrypt a server token', {
        error,
        name: row.name,
        userId,
      });
      return {
        ...server,
        lastError:
          "Gorkie can't read its saved token. Add it again with the same name, or remove it.",
        tokenUnreadable: true,
      };
    }
  });
}

export async function setMCPServerError({
  userId,
  name,
  error,
}: {
  userId: string;
  name: string;
  error: string | null;
}): Promise<void> {
  await db
    .update(mcpServers)
    .set({ lastError: error })
    .where(
      and(eq(mcpServers.userId, rawId(userId)), eq(mcpServers.name, name))
    );
}

export async function upsertMCPServer({
  userId,
  server,
  maxServers,
}: {
  userId: string;
  server: MCPServerConfig;
  maxServers: number;
}): Promise<'ok' | 'limit-reached'> {
  const id = rawId(userId);
  return await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${id}))`);
    const existing = await tx
      .select({
        name: mcpServers.name,
        permission: mcpServers.permission,
        url: mcpServers.url,
      })
      .from(mcpServers)
      .where(eq(mcpServers.userId, id));
    const previous = existing.find((row) => row.name === server.name);
    if (!previous && existing.length >= maxServers) {
      return 'limit-reached';
    }
    const token = server.token ? encryptSecret(server.token) : null;
    await tx
      .insert(mcpServers)
      .values({
        name: server.name,
        permission: server.permission,
        token,
        url: server.url,
        userId: id,
      })
      .onConflictDoUpdate({
        target: [mcpServers.userId, mcpServers.name],
        set: {
          lastError: null,
          // A relaxed approval level was chosen for the old address only.
          permission:
            previous?.url === server.url || previous?.permission === 'all'
              ? previous.permission
              : server.permission,
          token,
          url: server.url,
        },
      });
    return 'ok';
  });
}

export async function removeMCPServer({
  userId,
  name,
}: {
  userId: string;
  name: string;
}): Promise<void> {
  await db
    .delete(mcpServers)
    .where(
      and(eq(mcpServers.userId, rawId(userId)), eq(mcpServers.name, name))
    );
}

export async function setMCPServerPermission({
  name,
  permission,
  userId,
}: {
  name: string;
  permission: ToolPermission;
  userId: string;
}): Promise<void> {
  await db
    .update(mcpServers)
    .set({ permission })
    .where(
      and(eq(mcpServers.userId, rawId(userId)), eq(mcpServers.name, name))
    );
}
