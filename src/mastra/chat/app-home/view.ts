import { cardToBlockKit } from '@chat-adapter/slack';
import { Card, Section } from 'chat';
import { getGitHubCredential } from '../../db/queries/github';
import { listMCPServers } from '../../db/queries/mcps';
import { getGitHubSettings, getInstructions } from '../../db/queries/settings';
import { countInstallations } from '../../lib/github';
import { githubAccessToken } from '../../lib/github/token';
import { limitResetNote, usage, usageLine } from '../../lib/limits';
import { logger } from '../../lib/logger';
import type { GitHubCredential } from '../../types';
import { slack } from '../client';
import { banNotice } from '../moderation/cards';
import { banStatus } from '../moderation/gate';
import { heading, note, section } from './blocks';
import { githubBlocks } from './github';
import { customInstructionsBlocks } from './instructions/blocks';
import { fitHome, type HomeSection } from './limit';
import { mcpServersBlocks } from './mcp/blocks';
import { scheduledTasksBlocks } from './scheduled-tasks/blocks';

async function settled<T>({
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

async function buildHomeView(userId: string): Promise<Record<string, unknown>> {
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
  const credentialResult: Promise<{
    credential: GitHubCredential | undefined;
    unreadable: boolean;
  }> = getGitHubCredential(userId).then(
    (credential) => ({ credential, unreadable: false }),
    (error) => {
      logger.error('[app-home] section failed to load', {
        error,
        label: 'github',
        userId,
      });
      return { credential: undefined, unreadable: true };
    }
  );

  const [
    instructions,
    mcpServers,
    { credential, unreadable },
    github,
    scheduled,
    usageRows,
  ] = await Promise.all([
    settled({ label: 'instructions', userId, work: getInstructions(userId) }),
    settled({ label: 'mcp', userId, work: listMCPServers(userId) }),
    credentialResult,
    settled({ label: 'settings', userId, work: getGitHubSettings(userId) }),
    settled({
      label: 'scheduled',
      userId,
      work: scheduledTasksBlocks(userId),
    }),
    settled({ label: 'usage', userId, work: usage(userId) }),
  ]);
  // The stored token lasts 8 hours and only githubAccessToken refreshes it, so
  // checking with it directly fails for anyone idle that long.
  const token = credential
    ? await githubAccessToken(userId).catch((error: unknown) => {
        logger.warn('[app-home] could not refresh the GitHub token', {
          error,
          userId,
        });
      })
    : undefined;
  const installations = token ? await countInstallations(token) : undefined;

  const sections: HomeSection[] = [
    {
      fixed: [
        ...cardToBlockKit(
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
        { type: 'divider' },
      ],
    },
    ...(usageRows
      ? [
          {
            fixed: [
              heading('Usage Limits'),
              section(usageRows.map(usageLine).join('\n')),
              note(limitResetNote),
            ],
            trailing: [{ type: 'divider' as const }],
          },
        ]
      : []),
    customInstructionsBlocks(instructions),
    githubBlocks({
      credential,
      installations,
      permission: github?.permission ?? 'write',
      threads: github?.threads === true,
      unreadable,
    }),
    mcpServersBlocks(mcpServers ?? []),
    ...(scheduled ? [scheduled] : []),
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
