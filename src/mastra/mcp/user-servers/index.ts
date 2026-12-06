import { createHash } from 'node:crypto';
import { MCPClient, type MCPDiscoveryErrorDetails } from '@mastra/mcp';
import { z } from 'zod';
import { listMCPServers, updateMCPServer } from '../../db/queries/mcps';
import { asksBefore, type ToolKind } from '../../lib/approval';
import { logger } from '../../lib/logger';
import type { MCPServerConfig, ToolPermission } from '../../types/mcp';
import { describeMCPError } from '../errors';
import { findMCPUrlError } from '../security';

// Servers whose tools carry no readOnlyHint, keyed by coverageKey. App Home
// warns about these, since every tool then counts as a write.
export const unlabelledServers = new Set<string>();

export const coverageKey = ({
  serverName,
  userId,
}: {
  serverName: string;
  userId: string;
}): string => `${userId}:${serverName}`;

const approvalFor =
  (permission: ToolPermission) =>
  ({
    annotations,
    toolName,
  }: {
    annotations?: { destructiveHint?: boolean; readOnlyHint?: boolean };
    toolName: string;
  }): boolean => {
    let kind: ToolKind = 'write';
    if (
      annotations?.destructiveHint === true ||
      toolName.startsWith('delete_') ||
      toolName.startsWith('remove_')
    ) {
      kind = 'delete';
    } else if (annotations?.readOnlyHint === true) {
      kind = 'read';
    }
    return asksBefore({ kind, level: permission });
  };

function serverConnection(server: MCPServerConfig) {
  const url = new URL(server.url);
  return {
    url,
    allowedHosts: [url.host],
    ...(server.token && {
      requestInit: { headers: { Authorization: `Bearer ${server.token}` } },
    }),
  };
}

const clients = new Map<string, { key: string; promise: Promise<MCPClient> }>();

async function buildClient({
  userId,
  servers,
  stale,
}: {
  userId: string;
  servers: MCPServerConfig[];
  stale: Promise<MCPClient> | undefined;
}): Promise<MCPClient> {
  await (await stale?.catch(() => undefined))
    ?.disconnect()
    .catch((error: unknown) => {
      logger.debug('[mcp] failed to disconnect stale client', {
        error,
        userId,
      });
    });
  // Re-run the SSRF URL check at connect, not just when the server was added:
  // a hostname that resolved to a public address at add time can be re-pointed
  // to an internal one (DNS rebinding), so re-resolve here and drop any that
  // now fail, surfacing the reason in App Home via lastError.
  const valid = await Promise.all(
    servers.map(async (server) => {
      const error = await findMCPUrlError(server.url);
      if (!error) {
        return [server];
      }
      logger.warn('[mcp] server failed url revalidation at connect', {
        error,
        name: server.name,
        userId,
      });
      await updateMCPServer({
        userId,
        name: server.name,
        set: { lastError: error },
      }).catch((writeError: unknown) => {
        logger.debug('[mcp] failed to record revalidation error', {
          error: writeError,
          name: server.name,
          userId,
        });
      });
      return [];
    })
  );

  const client = new MCPClient({
    id: `user-mcp-${userId}`,
    // See src/mastra/mcp/index.ts: exit-hook would cut the shutdown drain short.
    registerProcessHooks: false,
    servers: Object.fromEntries(
      valid.flat().map((server) => [
        server.name,
        {
          ...serverConnection(server),
          requireToolApproval: approvalFor(server.permission),
        },
      ])
    ),
  });
  client.__setLogger(logger);
  return client;
}

async function dropClient(userId: string): Promise<void> {
  const cached = clients.get(userId);
  if (!cached) {
    return;
  }
  clients.delete(userId);
  try {
    await (await cached.promise).disconnect();
  } catch (error) {
    logger.debug('[mcp] failed to disconnect client on removal', {
      error,
      userId,
    });
  }
}

function resolveClient({
  userId,
  servers,
}: {
  userId: string;
  servers: MCPServerConfig[];
}): Promise<MCPClient> {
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
    return cached.promise;
  }
  const promise = buildClient({ servers, stale: cached?.promise, userId });
  const entry = { key, promise };
  clients.set(userId, entry);
  promise.catch(() => {
    if (clients.get(userId) === entry) {
      clients.delete(userId);
    }
  });
  return promise;
}

const annotatedTool = z.object({
  mcp: z
    .object({
      annotations: z
        .object({ readOnlyHint: z.boolean().optional() })
        .optional(),
    })
    .optional(),
});

export async function userMCPTools({
  userId,
}: {
  userId: string;
}): Promise<Record<string, unknown>> {
  try {
    const servers = await listMCPServers(userId);
    if (servers.length === 0) {
      await dropClient(userId);
      return {};
    }
    const client = await resolveClient({ servers, userId });
    const { tools, errorDetails } = await client.listToolsWithErrors({
      perServerTimeoutMs: 10_000,
    });

    for (const server of servers) {
      const own = Object.keys(tools).filter((id) =>
        id.startsWith(`${server.name}_`)
      );
      const labelled = own.some(
        (id) =>
          annotatedTool.safeParse(tools[id]).data?.mcp?.annotations
            ?.readOnlyHint !== undefined
      );
      const key = coverageKey({ serverName: server.name, userId });
      if (own.length > 0 && !labelled) {
        unlabelledServers.add(key);
      } else {
        unlabelledServers.delete(key);
      }
    }

    await Promise.all(
      servers.map(async (server) => {
        const details = errorDetails[server.name];
        const error = details
          ? await describeMCPError({ server, details })
          : null;
        if (error !== (server.lastError ?? null)) {
          await updateMCPServer({
            userId,
            name: server.name,
            set: { lastError: error },
          });
        }
      })
    );
    return tools;
  } catch (error) {
    logger.warn('[mcp] failed to list user servers', { error, userId });
    return {};
  }
}

export async function findMCPConnectionError({
  userId,
  server,
}: {
  userId: string;
  server: MCPServerConfig;
}): Promise<string | undefined> {
  const probe = new MCPClient({
    id: `mcp-probe-${userId}-${server.name}`,
    registerProcessHooks: false,
    servers: {
      [server.name]: { connectTimeout: 2000, ...serverConnection(server) },
    },
  });
  probe.__setLogger(logger);
  let details: MCPDiscoveryErrorDetails | undefined;
  try {
    details = (await probe.listToolsWithErrors()).errorDetails[server.name];
  } catch (error) {
    details = {
      message: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await probe
      .disconnect()
      .catch((error: unknown) =>
        logger.debug('[mcp] probe disconnect failed', { error })
      );
  }
  if (!details) {
    return;
  }
  logger.debug('[mcp] connection check failed', {
    error: details,
    name: server.name,
    userId,
  });
  return await describeMCPError({ server, details });
}
