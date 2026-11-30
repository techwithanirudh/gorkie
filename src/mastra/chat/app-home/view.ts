import { cardToBlockKit } from '@chat-adapter/slack';
import { Card, Section } from 'chat';
import { getGitHubCredential } from '../../db/queries/github';
import { listMCPServers } from '../../db/queries/mcps';
import { getModelKey } from '../../db/queries/model-keys';
import { getGitHubSettings, getInstructions } from '../../db/queries/settings';
import { countInstallations } from '../../lib/github';
import { githubAccessToken } from '../../lib/github/token';
import { usage } from '../../lib/limits';
import { logger } from '../../lib/logger';
import type { GitHubCredential } from '../../types';
import { slack } from '../client';
import { banNotice } from '../moderation/cards';
import { banStatus } from '../moderation/gate';
import { heading, note } from './blocks';
import { githubBlocks } from './github';
import { customInstructionsBlocks } from './instructions';
import { fitHome, type HomeSection } from './limit';
import { mcpServersBlocks } from './mcp';
import { modelKeyBlocks } from './model-key';
import { scheduledTasksBlocks } from './scheduled-tasks';
import { usageBlocks } from './usage';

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
    modelKey,
    { credential, unreadable },
    github,
    scheduled,
    usageRows,
  ] = await Promise.all([
    settled({ label: 'instructions', userId, work: getInstructions(userId) }),
    settled({ label: 'mcp', userId, work: listMCPServers(userId) }),
    settled({ label: 'model-key', userId, work: getModelKey(userId) }),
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
    ...(usageRows ? [usageBlocks(usageRows)] : []),
    customInstructionsBlocks(instructions),
    modelKeyBlocks(modelKey),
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
