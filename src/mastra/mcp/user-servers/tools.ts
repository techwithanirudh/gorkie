import { userMCP } from '../../config';
import { listMCPServers, setMCPServerError } from '../../db/queries/mcps';
import { logger } from '../../lib/logger';
import { describeMCPError } from '../errors';
import { annotatedTool, coverageKey, unlabelledServers } from './approval';
import { dropClient, resolveClient } from './client';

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
      perServerTimeoutMs: userMCP.discoveryTimeoutMs,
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
        // A write per server per turn otherwise, almost always unchanged.
        if (error !== (server.lastError ?? null)) {
          await setMCPServerError({ userId, name: server.name, error });
        }
      })
    );
    return tools;
  } catch (error) {
    logger.debug('[mcp] failed to list user servers', { error, userId });
    return {};
  }
}
