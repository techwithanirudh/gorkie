import { replaceBareMentions } from '@chat-adapter/shared';
import { SlackAdapter } from '@chat-adapter/slack';
import {
  codeBlock,
  isTableNode,
  type PlanModel,
  parseMarkdown,
  stringifyMarkdown,
  tableToAscii,
} from 'chat';
import { LRUCache } from 'lru-cache';
import pLimit from 'p-limit';
import pThrottle from 'p-throttle';
import { z } from 'zod';
import { activity } from '../config';
import { logger } from '../lib/logger';
import { activityPlanMarkerSchema } from '../types/progress';
import { admitsMessage } from './agent-rules';
import { ChannelPolicy } from './channel-policy';
import {
  isCommentText,
  isIgnoredText,
  withoutLeadingMentions,
} from './message';
import { watchSocket, withSocketTimeout } from './socket';

// Every chat.update the bot makes (plan edits, card and fallback stream edits,
// the footer) shares Slack's per-minute limit, so they share one queue.
const slackEdit = pThrottle(activity.slackEdits)(
  <T>(work: () => Promise<T>): Promise<T> => work()
);

const mentionPattern = /<@([A-Z0-9_]+)(?:\|([^<>]+))?>/g;

// [ \t] and not \s, which crosses lines and takes seconds on a run of blank ones.
const tableSeparator =
  /^[ \t]*(?:\|[ \t]*)?:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)+(?:\|[ \t]*)?$/m;

const ruleChanges = new Set([
  'channel_purpose',
  'channel_topic',
  'group_purpose',
  'group_topic',
]);

export class SlackAgentAdapter extends SlackAdapter {
  readonly policy = new ChannelPolicy(() => this.webClient);

  // The adapter keeps both members private and has no option for either.
  protected override startSocketMode(): ReturnType<
    SlackAdapter['startSocketMode']
  > {
    const transport: () => unknown = Reflect.get(
      SlackAdapter.prototype,
      'socketTransportOptions'
    );
    Reflect.set(this, 'socketTransportOptions', () =>
      withSocketTimeout(Reflect.apply(transport, this, []))
    );
    const started = super.startSocketMode();
    // The client exists once the call above returns, before it has connected.
    watchSocket(Reflect.get(this, 'socketClient'));
    return started;
  }

  protected override handleMessageEvent(
    ...args: Parameters<SlackAdapter['handleMessageEvent']>
  ): ReturnType<SlackAdapter['handleMessageEvent']> {
    const [event] = args;
    const { channel } = event;
    if (channel && event.subtype && ruleChanges.has(event.subtype)) {
      this.policy.changed(channel).catch((error: unknown) => {
        logger.warn('[agent-rules] could not apply a change', {
          channelId: channel,
          error,
        });
      });
      return;
    }
    const text = event.text ?? '';
    if (isIgnoredText(text)) {
      return;
    }
    const mentionsBot = [...text.matchAll(mentionPattern)].some(
      ([, id]) => id === this.botUserId
    );
    // Slack escapes a typed <> in event text. Side comments go too, since a batch
    // reaches the model without the handler seeing each of its messages.
    if (
      !mentionsBot &&
      (/^\s*(?:<>|&lt;&gt;)/.test(text) ||
        (event.channel_type !== 'im' &&
          (isCommentText(text) || text.includes('<!subteam^'))))
    ) {
      return;
    }
    // Nothing follows a channel's top level, so only a mention or a reply can
    // start a turn. Checking here keeps a barred message out of the batch that
    // a later mention starts.
    if (
      !channel ||
      event.channel_type === 'im' ||
      !(mentionsBot || event.thread_ts) ||
      // No tag overrides it, and it must not wait for a lookup.
      /^!stop\b/i.test(withoutLeadingMentions(text).trim())
    ) {
      return super.handleMessageEvent(...args);
    }
    this.policy
      .rules(channel)
      .then((rules) => {
        if (admitsMessage({ mentionsBot, rules })) {
          super.handleMessageEvent(...args);
        }
      })
      .catch((error: unknown) => {
        logger.error('[chat] could not handle a message', {
          channelId: channel,
          error,
        });
      });
  }

  private readonly userLookups = new Map<
    string,
    ReturnType<SlackAdapter['lookupUser']>
  >();
  private readonly unresolved = new LRUCache<string, true>({
    max: 1000,
    ttl: 60_000,
  });
  private readonly lookupLimit = pLimit(4);

  override editMessage(
    ...args: Parameters<SlackAdapter['editMessage']>
  ): ReturnType<SlackAdapter['editMessage']> {
    return slackEdit(() => super.editMessage(...args));
  }

  // A non-plan object is edited through editMessage, already throttled.
  override editObject(
    ...args: Parameters<SlackAdapter['editObject']>
  ): ReturnType<SlackAdapter['editObject']> {
    return args[2] === 'plan'
      ? slackEdit(() => super.editObject(...args))
      : super.editObject(...args);
  }

  protected override planToBlockKit(plan: PlanModel): unknown[] {
    if (!activityPlanMarkerSchema.safeParse(plan).success) {
      return super.planToBlockKit(plan);
    }
    return super.planToBlockKit(plan).map((block, index) => ({
      ...z.looseObject({ type: z.string() }).parse(block),
      block_id: `gorkie_plan_${index}`,
    }));
  }

  protected override lookupUser(
    ...args: Parameters<SlackAdapter['lookupUser']>
  ): ReturnType<SlackAdapter['lookupUser']> {
    const [userId] = args;
    if (this.unresolved.has(userId)) {
      return Promise.resolve(null);
    }
    const inFlight = this.userLookups.get(userId);
    if (inFlight) {
      return inFlight;
    }

    const lookup = this.lookupLimit(async () => {
      try {
        const user = await super.lookupUser(userId);
        if (!user) {
          this.unresolved.set(userId, true);
        }
        return user;
      } finally {
        this.userLookups.delete(userId);
      }
    });

    this.userLookups.set(userId, lookup);
    return lookup;
  }

  // chat.update replaces the whole message, so the answer text is resent as a
  // markdown block, finalized the same way the original markdown_text post was.
  async appendBlocks({
    blocks,
    markdown,
    messageId,
    threadId,
  }: {
    blocks: unknown[];
    markdown: string;
    messageId: string;
    threadId: string;
  }): Promise<void> {
    const payload = this.formatConverter.toSlackPayload(
      await this.resolveMessageMentions({ markdown }, threadId)
    );
    const text = 'markdown_text' in payload ? payload.markdown_text : undefined;
    if (!text || text.length > activity.maxMarkdownChars) {
      throw new Error('The answer does not fit in one markdown block.');
    }
    await slackEdit(async () =>
      this.webClient.chat.update(
        await this.withToken({
          channel: this.decodeThreadId(threadId).channel,
          ts: messageId,
          text,
          blocks: [{ type: 'markdown', text }, ...blocks],
        })
      )
    );
  }

  // Slack's markdown_text shows a markdown table as raw pipes, so a table is
  // sent the way the adapter's own mrkdwn path renders one: aligned text in a
  // code block. Messages without a table separator row pass through untouched.
  protected override async resolveMessageMentions(
    ...args: Parameters<SlackAdapter['resolveMessageMentions']>
  ): ReturnType<SlackAdapter['resolveMessageMentions']> {
    const message = await super.resolveMessageMentions(...args);
    if (
      typeof message !== 'object' ||
      !('markdown' in message) ||
      !tableSeparator.test(message.markdown)
    ) {
      return message;
    }
    const tree = parseMarkdown(message.markdown);
    tree.children = tree.children.map((node) =>
      isTableNode(node) ? codeBlock(tableToAscii(node)) : node
    );
    const markdown = stringifyMarkdown(tree);
    // Aligning pads every row to the widest cell, which can push an answer past
    // the length Slack accepts. Raw pipes read better than a rejected message.
    return markdown.length > activity.maxMarkdownChars
      ? message
      : { ...message, markdown };
  }

  // The base adapter turns any bare @name in a reply into a real <@USER_ID>
  // mention, so naming someone ("(@Amu)", "@twisters") pinged them. A word
  // joiner after the @ keeps the text readable and stops both that lookup and
  // the mrkdwn renderer's @name linking. Explicit <@U...> mentions, which the
  // model writes only when asked to ping, pass through untouched.
  protected override resolveOutgoingMentions(text: string): Promise<string> {
    return Promise.resolve(
      replaceBareMentions(text, (mention) => `@\u2060${mention.slice(1)}`)
    );
  }

  protected override async resolveInlineMentions(text: string) {
    const mentionNames = new Map<string, string>();
    const missingIds = new Set<string>();

    for (const mention of text.matchAll(mentionPattern)) {
      const [, userId, label] = mention;
      if (!userId || mentionNames.has(userId)) {
        continue;
      }
      if (label) {
        mentionNames.set(userId, label);
        continue;
      }
      missingIds.add(userId);
    }

    await Promise.all(
      [...missingIds].map(async (userId) => {
        const user = await this.lookupUser(userId);
        mentionNames.set(userId, user?.displayName ?? userId);
      })
    );

    if (mentionNames.size === 0) {
      return text;
    }

    return text.replace(mentionPattern, (token, userId: string) => {
      const name = mentionNames.get(userId);
      return name ? `@${name} (${userId})` : token;
    });
  }
}
