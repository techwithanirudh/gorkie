import { listMCPServers } from '../../db/queries/mcps';
import { githubAccess } from '../../lib/github';
import { logger } from '../../lib/logger';
import type { SharedCommand } from '../../types';

export const connections: SharedCommand = async ({ isDM, userId }) => {
  const items = ['• context7 (built in)'];

  const github = await githubAccess({ isDM, userId });
  const status = {
    connected: `connected as ${github.state === 'connected' ? github.credential.login : ''}`,
    disconnected: 'not connected',
    unreadable: 'could not read it right now',
  }[github.state];
  items.push(`• github: ${status}`);

  try {
    for (const server of await listMCPServers(userId)) {
      items.push(
        `• ${server.name}: ${server.lastError ? `failed (${server.lastError})` : 'connected'}`
      );
    }
  } catch (error) {
    logger.warn('[commands] failed to list mcp servers', { error, userId });
    items.push('• mcp servers: could not read them right now');
  }

  return [
    '*your connections*',
    ...items,
    '',
    'manage these from the *home* tab.',
  ].join('\n');
};
