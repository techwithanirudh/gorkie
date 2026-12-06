import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { join } from 'node:path';
import type { MemoryStorage } from '@mastra/core/storage';
import { PostgresStore } from '@mastra/pg';
import { and, eq, isNotNull, notLike } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { z } from 'zod';
import { env } from '@/env';
import { encryptSecret } from '../lib/crypto';
import { mcpServers } from './schema';

// Node gives each resolved address 250 ms before trying the next, and Neon's
// us-east-2 addresses can take over 300 ms to accept from here, so every IPv4
// attempt is cut off and the connection fails with ETIMEDOUT.
setDefaultAutoSelectFamilyAttemptTimeout(2000);

export const postgresStore = new PostgresStore({
  id: 'main-storage',
  connectionString: env.DATABASE_URL,
});

const viewedImage = z.object({
  path: z.string(),
  mediaType: z.string(),
});

// A rejected or aborted call also lands in state `result`, without those fields
// or any image bytes, so it passes through as it is.
function withoutBytes(result: unknown) {
  const viewed = viewedImage.safeParse(result).data;
  return (
    viewed && {
      ...viewed,
      note: 'Image bytes were excluded from saved history; call view_image again to inspect it.',
    }
  );
}

function excludeImageData({
  messages,
}: Parameters<MemoryStorage['saveMessages']>[0]) {
  return messages.map((message) => ({
    ...message,
    content: {
      ...message.content,
      parts: message.content.parts.map((part) => {
        if (
          part.type !== 'tool-invocation' ||
          part.toolInvocation.toolName !== 'view_image' ||
          part.toolInvocation.state !== 'result'
        ) {
          return part;
        }
        const result = withoutBytes(part.toolInvocation.result);
        if (!result) {
          return part;
        }
        const { modelOutput: _modelOutput, ...mastra } =
          part.providerMetadata?.['mastra'] ?? {};
        return {
          ...part,
          toolInvocation: { ...part.toolInvocation, result },
          providerMetadata: { ...part.providerMetadata, mastra },
        };
      }),
      toolInvocations: message.content.toolInvocations?.map((call) =>
        call.toolName === 'view_image' && call.state === 'result'
          ? { ...call, result: withoutBytes(call.result) ?? call.result }
          : call
      ),
    },
  }));
}

const { memory } = postgresStore.stores;
if (!memory) {
  throw new Error('Postgres memory storage is required.');
}
const saveMessages = memory.saveMessages.bind(memory);
memory.saveMessages = (args) =>
  saveMessages({ ...args, messages: excludeImageData(args) });

export const db = drizzle({ client: postgresStore.pool });

// Applies the checked-in drizzle migrations for gorkie's own tables. Mastra's
// PostgresStore creates its own tables on init, so those are not covered here.
export async function runMigrations(): Promise<void> {
  await migrate(db, {
    migrationsFolder: join(env.PROJECT_ROOT, 'drizzle'),
  });

  // MCP tokens saved before encryption at rest are still plaintext. SQL cannot
  // encrypt them because the key lives only in the host env, so do it here.
  const plaintext = await db
    .select({
      name: mcpServers.name,
      token: mcpServers.token,
      userId: mcpServers.userId,
    })
    .from(mcpServers)
    .where(and(isNotNull(mcpServers.token), notLike(mcpServers.token, 'v1.%')));
  await Promise.all(
    plaintext.map(({ name, token, userId }) =>
      token
        ? db
            .update(mcpServers)
            .set({ token: encryptSecret(token) })
            .where(
              and(eq(mcpServers.userId, userId), eq(mcpServers.name, name))
            )
        : undefined
    )
  );
}
