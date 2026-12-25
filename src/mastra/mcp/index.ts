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

// A server that is down gives an empty list, not an error, so callers need
// `complete` to avoid keeping what they built from a partial list.
export async function mcpTools() {
  const { errors, tools } = await client.listToolsWithErrors();
  const complete = Object.keys(errors).length === 0;
  if (!complete) {
    logger.warn('[mcp] some servers failed to list tools', { errors });
  }
  return { complete, tools };
}
