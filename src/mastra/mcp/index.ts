import { MCPClient } from '@mastra/mcp';
import { logger } from '../lib/logger';

const client = new MCPClient({
  id: 'mcp',
  // Mastra's server owns SIGTERM and drains running turns. exit-hook would
  // exit the process 1ms after the signal, so nothing drained.
  registerProcessHooks: false,
  servers: {
    context7: {
      url: new URL('https://mcp.context7.com/mcp'),
    },
  },
});
client.__setLogger(logger);

let listed:
  | Promise<{
      complete: boolean;
      tools: Awaited<ReturnType<MCPClient['listTools']>>;
    }>
  | undefined;

// listTools() resolves to {} when a server is down, so only a result with no
// server errors is kept and a failed one is retried on the next call. The
// caller learns which, so it does not keep what it built from a partial list.
export function mcpTools(): NonNullable<typeof listed> {
  listed ??= client
    .listToolsWithErrors()
    .then(({ errors, tools }) => {
      const complete = Object.keys(errors).length === 0;
      if (!complete) {
        logger.warn('[mcp] some servers failed to list tools', { errors });
        listed = undefined;
      }
      return { complete, tools };
    })
    .catch((error: unknown) => {
      listed = undefined;
      throw error;
    });
  return listed;
}
