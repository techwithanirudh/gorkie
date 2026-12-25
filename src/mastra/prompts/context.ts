import type { RequestContext } from '@mastra/core/request-context';
import { channelContext } from '../lib/context';

export function contextPrompt(requestContext: RequestContext): string {
  const ctx = channelContext(requestContext);
  // Date only, so the cached prompt changes once a day, not every turn.
  const lines: string[] = [
    `Today is ${new Date().toISOString().slice(0, 10)} (UTC).`,
  ];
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
  }
  if (ctx.threadId) {
    lines.push(`The current thread id is ${ctx.threadId}.`);
  }
  if (ctx.userId) {
    const named = ctx.userName ? ` (${ctx.userName})` : '';
    lines.push(
      `This turn is for Slack user ${ctx.userId}${named} alone: you act with their permissions, and "me", "my" and "mine" refer to them.`
    );
    if (!ctx.isDM) {
      lines.push(
        'Answer only what they asked. What anyone else asks you here gets a turn of its own, so leave it out of this answer. When more than one person has been asking you things in this thread, open with the name of the one you are answering.'
      );
    }
  }
  return `<context>\n${lines.join('\n')}\n</context>`;
}
