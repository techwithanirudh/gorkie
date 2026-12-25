import { createHash, randomUUID } from 'node:crypto';
import { MCPClient } from '@mastra/mcp';
import { logger } from '../../lib/logger';
import type { MCPServerConfig } from '../../types';
import { findMCPUrlError } from '../security';
import { approvalFor } from './approval';

export function serverConnection(server: MCPServerConfig) {
  const url = new URL(server.url);
  return {
    url,
    allowedHosts: [url.host],
    ...(server.token
      ? {
          requestInit: {
            headers: { Authorization: `Bearer ${server.token}` },
          },
        }
      : {}),
  };
}

const clients = new Map<
  string,
  { built: ReturnType<typeof buildClient>; key: string }
>();

async function buildClient({
  userId,
  servers,
}: {
  userId: string;
  servers: MCPServerConfig[];
}): Promise<{ blocked: Map<string, string>; client: MCPClient }> {
  // Re-run the SSRF URL check at connect, not just when the server was added:
  // a hostname that resolved to a public address at add time can be re-pointed
  // to an internal one (DNS rebinding), so re-resolve here and drop any that
  // now fail. The caller surfaces the reason in App Home via lastError.
  const blocked = new Map<string, string>();
  await Promise.all(
    servers.map(async ({ name, url }) => {
      const error = await findMCPUrlError(url);
      if (error) {
        blocked.set(name, error);
        logger.warn('[mcp] server failed url revalidation at connect', {
          error,
          name,
          userId,
        });
      }
    })
  );

  const client = new MCPClient({
    // Unique, because MCPClient disconnects an earlier client with the same id.
    id: `user-mcp-${userId}-${randomUUID()}`,
    // See src/mastra/mcp/index.ts: exit-hook would cut the shutdown drain short.
    registerProcessHooks: false,
    servers: Object.fromEntries(
      servers
        .filter(({ name }) => !blocked.has(name))
        .map((server) => [
          server.name,
          {
            ...serverConnection(server),
            requireToolApproval: approvalFor(server.permission),
          },
        ])
    ),
  });
  client.__setLogger(logger);
  return { blocked, client };
}

// The person's other threads may still be waiting on a call through this
// client, and MCPClient gives up on a call after 60 seconds.
export function dropClient(userId: string): void {
  const cached = clients.get(userId);
  if (!cached) {
    return;
  }
  clients.delete(userId);
  setTimeout(() => {
    cached.built
      .then(({ client }) => client.disconnect())
      .catch((error: unknown) => {
        logger.debug('[mcp] failed to disconnect client', { error, userId });
      });
  }, 60_000).unref();
}

export function resolveClient({
  userId,
  servers,
}: {
  userId: string;
  servers: MCPServerConfig[];
}): ReturnType<typeof buildClient> {
  const key = servers
    .map((server) =>
      [
        server.name,
        server.url,
        server.permission,
        server.token
          ? createHash('sha256').update(server.token).digest('hex').slice(0, 16)
          : '',
      ].join(' ')
    )
    .sort((a, b) => a.localeCompare(b))
    .join('\n');
  const cached = clients.get(userId);
  if (cached?.key === key) {
    return cached.built;
  }
  dropClient(userId);
  const entry = { built: buildClient({ servers, userId }), key };
  clients.set(userId, entry);
  entry.built.then(
    ({ blocked }) => {
      // A blocked server may only have had a DNS hiccup, so a client that
      // lacks one is not kept for long.
      if (blocked.size > 0) {
        setTimeout(() => {
          entry.key = '';
        }, 5 * 60_000).unref();
      }
    },
    () => {
      entry.key = '';
    }
  );
  return entry.built;
}
