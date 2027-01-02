import type { RequestContext } from '@mastra/core/request-context';
import { invokedReadScope, mayFollowThreads } from '../chat/agent-rules';
import { slack } from '../chat/client';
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
    const rules = slack.policy.lastKnown(ctx.channelId);
    if (rules.restrictions.has('no-agent-reads')) {
      const why =
        rules.status === 'known'
          ? "This channel's topic or description tells AI agents not to read it."
          : "This channel's topic and description could not be read, so whether AI agents may read it is unknown.";
      const readable =
        invokedReadScope(rules) === 'mentions'
          ? 'In the current thread you can read only the messages that mention you.'
          : 'You can read the current thread, because someone called you into it.';
      lines.push(
        `${why} ${readable} Do not look for any other messages or files from this channel, and never repeat them elsewhere.`
      );
    }
    if (!mayFollowThreads(rules)) {
      lines.push(
        `You cannot follow threads in this channel, so people have to mention you each time. If someone asks you to follow along, say ${
          rules.status === 'known'
            ? "the channel's topic or description blocks it"
            : "you can't until the channel's topic and description can be read"
        }.`
      );
    }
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
