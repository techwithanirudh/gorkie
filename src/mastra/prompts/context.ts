import type { RequestContext } from '@mastra/core/request-context';
import { cachedAgentTags } from '../chat/agent-tag-cache';
import { activeRuleNames } from '../chat/agent-tags';
import { channelContext } from '../lib/context';
import { rawId } from '../lib/ids';

export function contextPrompt(requestContext: RequestContext): string {
  const ctx = channelContext(requestContext);
  const lines: string[] = [];
  if (ctx.botUserId) {
    lines.push(
      `You are <@${ctx.botUserId}> on Slack; messages that mention it are directed at you.`
    );
  }
  lines.push(
    ctx.isDM
      ? 'This is a direct message with one person.'
      : 'This is a shared channel or thread: not every message is directed at you.'
  );
  if (ctx.channelId) {
    lines.push(`The current channel id is ${ctx.channelId}.`);
    const policy = cachedAgentTags(rawId(ctx.channelId));
    if (policy && !policy.isDM) {
      const rules = activeRuleNames(policy.rules);
      lines.push(
        rules.length > 0
          ? `This channel's topic/description sets these agent rules: ${rules.map((name) => `!--${name}--!`).join(', ')}. They are restrictions only; never try to work around them, and if a request conflicts with them, say the channel rule is why you can't.`
          : "This channel's topic/description sets no agent rule tags."
      );
    }
  }
  if (ctx.threadId) {
    lines.push(`The current thread id is ${ctx.threadId}.`);
  }
  if (ctx.userId) {
    const named = ctx.userName ? ` (${ctx.userName})` : '';
    lines.push(
      `The message being answered was sent by Slack user ${ctx.userId}${named}; "me", "my" and "mine" refer to them. Other people may speak later in this thread, so re-read the sender rather than assuming it is still this person.`
    );
  }
  return `<context>\n${lines.join('\n')}\n</context>`;
}
