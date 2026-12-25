import type { HomeSection, MCPServerConfig } from '../../../types';
import { button, heading, note, section } from '../blocks';
import { PRESETS } from '../presets';
import { ids } from './ids';

export function mcpServersBlocks(
  servers: (MCPServerConfig & { lastError?: string })[]
): HomeSection {
  const header = {
    ...heading('MCP Servers'),
    accessory: button({ id: ids.add, label: 'Add' }),
  };

  if (servers.length === 0) {
    return {
      fixed: [
        header,
        note(
          'None yet. Add a server to give Gorkie extra tools, just for you.'
        ),
      ],
    };
  }

  return {
    fixed: [header],
    rows: servers.map((server) => [
      section(`*${server.name}*`),
      note(`${PRESETS[server.permission].status}  ·  \`${server.url}\``),
      ...(server.lastError ? [note(`:warning: ${server.lastError}`)] : []),
      {
        type: 'actions',
        elements: [
          button({ id: ids.configure, label: 'Configure', value: server.name }),
          button({
            id: ids.remove,
            label: 'Remove',
            value: server.name,
            confirm: {
              title: 'Remove server?',
              text: `This removes ${server.name} and its stored token.`,
              yes: 'Remove',
              no: 'Keep',
            },
          }),
        ],
      },
    ]),
  };
}
