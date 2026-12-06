import { cardToBlockKit } from '@chat-adapter/slack';
import { formatSlackDate } from '@chat-adapter/slack/format';
import { Card, Section } from 'chat';
import { agent as agentConfig } from '../../config';
import { listMCPServers } from '../../db/queries/mcps';
import { getInstructions } from '../../db/queries/settings';
import type { ApprovalLevel } from '../../lib/approval';
import { chatChannelId } from '../../lib/ids';
import { limitResetNote, usage, usageLine } from '../../lib/limits';
import { logger } from '../../lib/logger';
import { isAgentSchedule } from '../../tools/scheduled-tasks/queries';
import { slack } from '../client';
import { getMastra } from '../instance';
import { banNotice } from '../moderation/cards';
import { banStatus } from '../moderation/gate';
import { githubSection } from './github';

// Slack sends these back from views it already published, so they never change.
export const ids = {
  instructions: {
    clear: 'app_home_clear_instructions',
    edit: 'app_home_edit_instructions',
    modal: 'app_home_instructions_modal',
  },
  github: {
    configure: 'app_home_github_configure',
    configureModal: 'app_home_github_configure_modal',
    connect: 'app_home_connect_github',
    disconnect: 'app_home_disconnect_github',
    failedModal: 'app_home_github_failed_modal',
    modal: 'app_home_github_modal',
    permission: 'app_home_github_permission',
    scope: 'app_home_github_scope',
  },
  mcp: {
    add: 'app_home_add_mcp_server',
    configure: 'app_home_mcp_configure',
    configureModal: 'app_home_mcp_configure_modal',
    modal: 'app_home_mcp_server_modal',
    remove: 'app_home_mcp_remove',
  },
  cancelTask: 'app_home_cancel_task',
} as const;

export const PRESETS = {
  all: {
    description: 'Even reading waits.',
    label: 'Ask for everything',
    status: '`asks for everything`',
  },
  write: {
    description: 'Reading runs. Writing and deleting wait.',
    label: 'Ask before writing or deleting',
    status: '`asks before writing or deleting`',
  },
  delete: {
    description: 'Only deleting waits.',
    label: 'Ask only before deleting',
    status: '`asks before deleting`',
  },
  never: {
    description: 'Nothing waits, including writes.',
    label: 'Never ask',
    status: '`never asks`',
  },
} satisfies Record<
  ApprovalLevel,
  { description: string; label: string; status: string }
>;

export type Block = Record<string, unknown>;

// `rows` are dropped from the end, with a `more` line, once the view is full.
export interface HomeSection {
  fixed: Block[];
  rows?: { blocks: Block[][]; more: (dropped: number) => Block };
}

export const section = (text: string) => ({
  type: 'section' as const,
  text: { type: 'mrkdwn' as const, text },
});

export const heading = (title: string) => section(`*${title}*`);

export const note = (text: string) => ({
  type: 'context',
  elements: [{ type: 'mrkdwn', text }],
});

export const button = ({
  danger,
  ...fields
}: {
  action_id: string;
  confirm?: { body: string; title: string; yes: string; no: string };
  danger?: true;
  text: string;
  value?: string;
}): Block => ({
  type: 'button',
  text: { type: 'plain_text', text: fields.text },
  action_id: fields.action_id,
  ...(fields.value !== undefined && { value: fields.value }),
  ...(danger && { style: 'danger' }),
  ...(fields.confirm && {
    confirm: {
      title: { type: 'plain_text', text: fields.confirm.title },
      text: { type: 'mrkdwn', text: fields.confirm.body },
      confirm: { type: 'plain_text', text: fields.confirm.yes },
      deny: { type: 'plain_text', text: fields.confirm.no },
    },
  }),
});

export async function loaded<T>({
  label,
  userId,
  work,
}: {
  label: string;
  userId: string;
  work: Promise<T>;
}): Promise<T | undefined> {
  try {
    return await work;
  } catch (error) {
    logger.error('[app-home] section failed to load', { error, label, userId });
  }
}

function instructionsSection(instructions: string | undefined): HomeSection {
  const preview =
    instructions && instructions.length > 120
      ? `${instructions.slice(0, 120)}…`
      : instructions;
  return {
    fixed: [
      heading('Custom Instructions'),
      preview
        ? section(`>${preview.replaceAll('\n', '\n>')}`)
        : note(
            'None yet. Gorkie uses its default personality. Add instructions to shape how it replies to you.'
          ),
      {
        type: 'actions',
        elements: [
          button({
            text: instructions ? 'Edit' : 'Add',
            action_id: ids.instructions.edit,
          }),
          ...(instructions
            ? [
                button({
                  text: 'Clear',
                  action_id: ids.instructions.clear,
                  danger: true,
                  confirm: {
                    title: 'Clear instructions?',
                    body: 'This removes your custom instructions. Gorkie goes back to its default personality for you.',
                    yes: 'Clear',
                    no: 'Cancel',
                  },
                }),
              ]
            : []),
        ],
      },
    ],
  };
}

function mcpSection(
  servers: Awaited<ReturnType<typeof listMCPServers>>
): HomeSection {
  const header = {
    ...heading('MCP Servers'),
    accessory: button({ text: 'Add', action_id: ids.mcp.add }),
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
    rows: {
      blocks: servers.map((server) => [
        section(`*${server.name}*`),
        note(`${PRESETS[server.permission].status}  ·  \`${server.url}\``),
        ...(server.lastError ? [note(`:warning: ${server.lastError}`)] : []),
        {
          type: 'actions',
          elements: [
            button({
              text: 'Configure',
              action_id: ids.mcp.configure,
              value: server.name,
            }),
            {
              ...button({
                text: 'Remove',
                action_id: ids.mcp.remove,
                value: server.name,
                danger: true,
              }),
              confirm: {
                title: { type: 'plain_text', text: 'Remove server?' },
                text: {
                  type: 'plain_text',
                  text: `This removes ${server.name} and its stored token.`,
                },
                confirm: { type: 'plain_text', text: 'Remove' },
                deny: { type: 'plain_text', text: 'Keep' },
              },
            },
          ],
        },
      ]),
      more: (dropped) =>
        section(
          `_…and ${dropped} more server${dropped === 1 ? '' : 's'}, hidden because the Home tab is full._`
        ),
    },
  };
}

async function tasksSection(userId: string): Promise<HomeSection> {
  const tasks = (
    await getMastra().schedules.list({
      agentId: agentConfig.id,
      resourceId: chatChannelId(userId),
    })
  )
    .filter(isAgentSchedule)
    .filter((task) => task.metadata?.['kind'] !== 'wait');
  const header = heading('Scheduled Tasks');
  if (tasks.length === 0) {
    return {
      fixed: [
        header,
        note('None yet. Ask Gorkie to schedule one in any conversation.'),
      ],
    };
  }
  const when = (time: number) =>
    formatSlackDate(new Date(time), '{date_short_pretty} at {time}', 'soon');
  return {
    fixed: [header],
    rows: {
      blocks: tasks.map((task) => {
        const title =
          task.name ??
          (task.prompt.length > 60
            ? `${task.prompt.slice(0, 60)}…`
            : task.prompt);
        const paused = task.status === 'paused' ? ['*Paused*'] : [];
        const schedule =
          task.runAt === undefined
            ? [
                `\`${task.cron}\`${task.timezone ? ` (${task.timezone})` : ''}`,
                ...(paused.length
                  ? paused
                  : [`next run ${when(task.nextFireAt)}`]),
              ]
            : [`Once, ${when(task.runAt)}`, ...paused];
        return [
          section(`*${title}*`),
          note(schedule.join(' · ')),
          {
            type: 'actions',
            elements: [
              button({
                text: 'Cancel',
                action_id: ids.cancelTask,
                value: task.id,
                danger: true,
                confirm: {
                  title: 'Cancel this task?',
                  body: `This permanently deletes "${title}".`,
                  yes: 'Cancel task',
                  no: 'Keep it',
                },
              }),
            ],
          },
        ];
      }),
      more: (dropped) =>
        section(`_…and ${dropped} more. Cancel one above to see the rest._`),
    },
  };
}

function fitHome(sections: HomeSection[]): Block[] {
  // Slack caps an App Home view at 100 blocks. Each section ends in a divider,
  // and one with rows keeps room for its `more` line.
  let budget =
    100 -
    sections.reduce(
      (total, { fixed, rows }) =>
        total + fixed.length + 1 + (rows?.blocks.length ? 1 : 0),
      0
    );
  return sections.flatMap(({ fixed, rows }) => {
    const shown: Block[][] = [];
    for (const row of rows?.blocks ?? []) {
      if (row.length > budget) {
        break;
      }
      budget -= row.length;
      shown.push(row);
    }
    const dropped = (rows?.blocks.length ?? 0) - shown.length;
    return [
      ...fixed,
      ...shown.flat(),
      ...(rows && dropped > 0 ? [rows.more(dropped)] : []),
      { type: 'divider' },
    ];
  });
}

async function buildHomeView(userId: string): Promise<Block> {
  const ban = await banStatus(userId);
  if (ban.status === 'banned') {
    return {
      type: 'home',
      blocks: [
        heading('Banned From Gorkie'),
        note(banNotice(ban.ban.expiresAt)),
      ],
    };
  }
  const [instructions, servers, github, tasks, usageRows] = await Promise.all([
    loaded({ label: 'instructions', userId, work: getInstructions(userId) }),
    loaded({ label: 'mcp', userId, work: listMCPServers(userId) }),
    githubSection(userId),
    loaded({ label: 'scheduled', userId, work: tasksSection(userId) }),
    loaded({ label: 'usage', userId, work: usage(userId) }),
  ]);

  const sections: HomeSection[] = [
    {
      fixed: cardToBlockKit(
        Card({
          title: "I'm Gorkie",
          children: [
            Section([
              {
                type: 'text',
                content:
                  'I can search Slack and the web, read pages, write and run code, keep scheduled tasks, and work with canvases and files.',
              },
            ]),
          ],
        })
      ),
    },
    ...(usageRows
      ? [
          {
            fixed: [
              heading('Usage Limits'),
              section(usageRows.map(usageLine).join('\n')),
              note(limitResetNote),
            ],
          },
        ]
      : []),
    instructionsSection(instructions),
    github,
    mcpSection(servers ?? []),
    ...(tasks ? [tasks] : []),
  ];

  return { type: 'home', blocks: fitHome(sections) };
}

export async function publishHome(userId: string): Promise<void> {
  await slack.publishHomeView(userId, await buildHomeView(userId));
}

// Not awaited from a modal submit: Slack needs the ack within 3 s, and a
// publish that runs past it shows "trouble connecting" over a saved change.
export function refreshHome(userId: string): void {
  publishHome(userId).catch((error: unknown) => {
    logger.error('[app-home] publishHome failed', { error, userId });
  });
}
