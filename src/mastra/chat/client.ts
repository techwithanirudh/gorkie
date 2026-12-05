import { toChatLogger } from '@mastra/core/channels';
import { env } from '@/env';
import { logger } from '../lib/logger';
import { slackWebLogger } from '../lib/logger/slack';
import { SlackAgentAdapter } from './adapter';
import { slackFileTransport } from './file-transport';

// Defined before the adapter, which reads the starters at construction.
export const content = {
  starters: [
    {
      title: 'Research with sources',
      message:
        'Research what changed recently in AI agents. Compare at least three sources and give me a short briefing with links.',
    },
    {
      title: 'Build a useful file',
      message:
        'Build a weekly planner as an HTML file, check it renders in the sandbox, and upload it here.',
    },
    {
      title: 'Find Slack decisions',
      message:
        'Search Slack for decisions made in the last seven days and summarize them with links to the original messages.',
    },
    {
      title: 'Schedule a check-in',
      message:
        'Ask me for my timezone, then schedule a weekday 9 AM reminder to review my priorities.',
    },
  ],
};

export const slack = new SlackAgentAdapter({
  mode: 'socket',
  agentView: true,
  appToken: env.SLACK_APP_TOKEN,
  botToken: env.SLACK_BOT_TOKEN,
  logger: toChatLogger(logger, { component: 'chat' }),
  fileTransport: slackFileTransport,
  // Native streaming silently loses the whole reply when a long turn's
  // placeholder is expired by Slack (chat.stopStream -> message_not_found; the
  // buffered fallback posts nothing). Disabled until the adapter is patched to
  // re-post on finalize failure. See the CRITICAL item in TODO.md.
  nativeStreaming: false,
  suggestedPrompts: { prompts: content.starters },
  webClientOptions: {
    logger: slackWebLogger,
    retryConfig: { factor: 3.86, retries: 5 },
    timeout: 15_000,
  },
});
