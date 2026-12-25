import { MCPClient } from '@mastra/mcp';
import { logger } from '../../lib/logger';
import type { MCPServerConfig } from '../../types';
import { describeMCPError } from '../errors';
import { serverConnection } from './client';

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
      [server.name]: {
        connectTimeout: 2000,
        ...serverConnection(server),
      },
    },
  });
  probe.__setLogger(logger);
  try {
    const { errorDetails } = await probe.listToolsWithErrors();
    const details = errorDetails[server.name];
    if (details) {
      logger.debug('[mcp] connection check failed', {
        error: details,
        name: server.name,
        userId,
      });
      return await describeMCPError({ server, details });
    }
  } finally {
    await probe
      .disconnect()
      .catch((error: unknown) =>
        logger.debug('[mcp] probe disconnect failed', { error })
      );
  }
}
