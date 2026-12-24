import { rawId } from '../../lib/ids';
import type { SharedCommand } from '../../types';
import { activeRuleNames } from '../agent-tags';
import { channelAgentTags } from '../agent-tags-policy';

const lines = (pairs: [string, string][]) =>
  pairs.map(([label, value]) => `• *${label}:* ${value}`);

export const rfc: SharedCommand = async ({ channelId: rawChannelId }) => {
  if (!rawChannelId) {
    return "I can't tell which channel this is, so I can't read its topic or description.";
  }
  const channelId = rawId(rawChannelId);
  const policy = await channelAgentTags(channelId, { refresh: true });
  const header = `*RFC 2i diagnostics for <#${channelId}>*`;
  const aside =
    'Messages whose raw text starts with `;;` or `aside ##` are ignored even when you are mentioned.';
  if (policy.status === 'unknown') {
    return `${header}\n\nI couldn't read this channel's topic or description${policy.error ? ` (${policy.error})` : ''}, so its agent tags are *unknown*. There are no rules in force I can confirm.\n${aside}`;
  }
  if (policy.isDM) {
    return `${header}\n\nThis is a DM, so no channel tags apply.\n${aside}`;
  }
  const ruleNames = activeRuleNames(policy.rules);
  const found = lines(
    policy.tags.map((tag) => [
      `!--${tag.tag}--!`,
      `from ${tag.source} (${tag.encoding})`,
    ])
  );
  const ignored = lines(
    policy.ignored.map((item) => [
      item.raw,
      `ignored from ${item.source}: ${item.reason}`,
    ])
  );
  return [
    header,
    '',
    '*Tags found:*',
    ...(found.length > 0 ? found : ['• none']),
    '',
    '*Rules in force:*',
    `• ${ruleNames.length > 0 ? ruleNames.map((n) => `!--${n}--!`).join(', ') : 'none'}`,
    ...(ignored.length > 0 ? ['', '*Ignored items:*', ...ignored] : []),
    '',
    aside,
  ].join('\n');
};
