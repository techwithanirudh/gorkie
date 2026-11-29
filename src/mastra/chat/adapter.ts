import { SlackAdapter } from '@chat-adapter/slack';
import type { PlanModel } from 'chat';
import { LRUCache } from 'lru-cache';
import pLimit from 'p-limit';
import pThrottle from 'p-throttle';
import { z } from 'zod';
import { activity } from '../config';
import { activityPlanMarkerSchema } from '../types/progress';
import { withoutLeadingMentions } from './message';

// Every chat.update the bot makes (plan edits, card and fallback stream edits,
// the footer) shares Slack's per-minute limit, so they share one queue.
const slackEdit = pThrottle(activity.slackEdits)(
  <T>(work: () => Promise<T>): Promise<T> => work()
);

const mentionPattern = /<@([A-Z0-9_]+)(?:\|([^<>]+))?>/g;

export class SlackAgentAdapter extends SlackAdapter {
  protected override handleMessageEvent(
    ...args: Parameters<SlackAdapter['handleMessageEvent']>
  ): ReturnType<SlackAdapter['handleMessageEvent']> {
    const [event] = args;
    const text = event.text ?? '';
    const mentionsBot = [...text.matchAll(mentionPattern)].some(
      ([, id]) => id === this.botUserId
    );
    // Slack escapes a typed <> in event text. Side comments go too, since a batch
    // reaches the model without the handler seeing each of its messages.
    if (
      !mentionsBot &&
      (/^\s*(?:<>|&lt;&gt;)/.test(text) ||
        (event.channel_type !== 'im' &&
          /^\s*##/.test(withoutLeadingMentions(text))))
    ) {
      return;
    }
    return super.handleMessageEvent(...args);
  }

  private readonly userLookups = new Map<
    string,
    ReturnType<SlackAdapter['lookupUser']>
  >();
  // Ids that resolved to nobody, skipped for a minute. Mentions of bots and
  // deleted users are few, so 1,000 is ample and stops a flood of fake ids
  // from growing it.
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
        if (user) {
          this.unresolved.delete(userId);
        } else {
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
    if (!text || text.length > 12_000) {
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
