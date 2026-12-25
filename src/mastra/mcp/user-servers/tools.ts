import { userMCP } from '../../config';
import { listMCPServers, setMCPServerError } from '../../db/queries/mcps';
import { logger } from '../../lib/logger';
import { annotatedTool } from '../../types';
import { describeMCPError } from '../errors';
import { coverageKey, unlabelledServers } from './approval';
import { dropClient, resolveClient } from './client';

export async function userMCPTools({
  userId,
}: {
  userId: string;
}): Promise<Record<string, unknown>> {
  try {
    const servers = (await listMCPServers(userId)).filter(
      ({ tokenUnreadable }) => !tokenUnreadable
    );
    if (servers.length === 0) {
      dropClient(userId);
      return {};
    }
    const { blocked, client } = await resolveClient({ servers, userId });
    const { tools, errorDetails } = await client.listToolsWithErrors({
      perServerTimeoutMs: userMCP.discoveryTimeoutMs,
    });

    const listed = Object.values(tools).map(
      (tool) => annotatedTool.safeParse(tool).data
    );
    for (const server of servers) {
      const own = listed.filter(
        (tool) => tool?.mcpMetadata?.serverName === server.name
      );
      const labelled = own.some(
        (tool) => tool?.mcp?.annotations?.readOnlyHint !== undefined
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
        const error =
          blocked.get(server.name) ??
          (details ? await describeMCPError({ server, details }) : null);
        if (error !== (server.lastError ?? null)) {
          await setMCPServerError({ userId, name: server.name, error }).catch(
            (writeError: unknown) =>
              logger.warn('[mcp] failed to record a server error', {
                error: writeError,
                name: server.name,
                userId,
              })
          );
        }
      })
    );
    return tools;
  } catch (error) {
    logger.warn('[mcp] failed to list user servers', { error, userId });
    return {};
  }
}
