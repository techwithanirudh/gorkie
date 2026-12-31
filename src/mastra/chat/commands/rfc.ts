import { rawId } from '../../lib/ids';
import type {
  AgentRestriction,
  IgnoredAgentTag,
  SharedCommand,
} from '../../types';
import { slack } from '../client';
import { neutralizeBroadcasts } from '../message';

const effects: Record<AgentRestriction, string> = {
  'no-agent-reads':
    "I don't read messages here, and leave them out of search. If you mention me, I read that thread only.",
  'no-agent-thread-subscriptions':
    "I don't follow threads here, so mention me each time.",
  'no-agents-as-members': "I don't join, and I leave if I'm added.",
};

const quote = (text: string) =>
  `\`${neutralizeBroadcasts(text).replaceAll('`', "'").replace(/\s+/g, ' ').slice(0, 80)}\``;

const ignoredLine = ({ field, reason, text }: IgnoredAgentTag) =>
  `• ${quote(text)} in the ${field}: ${reason}`;

const prefixes =
  'Everywhere, I ignore messages that start with `##`, `;;` or `aside ##`, even if they mention me.';

export const rfc: SharedCommand = async ({ channelId, isDM }) => {
  if (isDM) {
    return `*AI agent tags don't apply in DMs.*\n${prefixes}`;
  }
  const rules = await slack.policy.refresh(channelId);
  const where = `<#${rawId(channelId)}>`;
  if (rules.status === 'unknown') {
    return `*I can't read the topic and description of ${where}, so its AI agent tags are unknown.* Until I can, I don't join it or follow threads in it, and I read only messages that mention me.\n${prefixes}`;
  }
  const inForce = [...rules.restrictions].map((name) =>
    name === 'no-agent-reads' &&
    rules.restrictions.has('no-agent-thread-subscriptions')
      ? "• `no-agent-reads`: I don't read messages here, and leave them out of search. I read only messages that mention me."
      : `• \`${name}\`: ${effects[name]}`
  );
  return [
    `*AI agent tags in ${where}*`,
    ...(rules.tags.length > 0
      ? rules.tags.map(
          ({ field, hidden, name }) =>
            `• \`!--${name}--!\` in the ${field}${hidden ? ', in invisible characters' : ''}`
        )
      : ['• none']),
    '',
    '*Rules in force*',
    ...(inForce.length > 0 ? inForce : ['• none']),
    ...(rules.ignored.length > 0
      ? ['', '*Ignored*', ...rules.ignored.map(ignoredLine)]
      : []),
    '',
    prefixes,
  ].join('\n');
};
