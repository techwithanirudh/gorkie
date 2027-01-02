import type { SlackAdapter } from '@chat-adapter/slack';
import { LRUCache } from 'lru-cache';
import { agentRules as config } from '../config';
import { rawId } from '../lib/ids';
import { logger } from '../lib/logger';
import type { ChannelDetails, ChannelRules } from '../types';
import {
  AgentRuleError,
  parseAgentRules,
  unknownRules,
  unrestricted,
} from './agent-rules';

type SlackClient = SlackAdapter['webClient'];

interface Entry {
  readAt: number;
  rules: ChannelRules;
}

// What each channel's topic and description allow gorkie to do there. Times are
// performance.now(), so a read that began before a change never outlives it.
export class ChannelPolicy {
  private readonly client: () => SlackClient;
  private readonly entries = new LRUCache<string, Entry>({
    max: config.maxChannels,
  });
  private readonly changedAt = new LRUCache<string, number>({
    max: config.maxChannels,
  });
  private readonly lookups = new Map<string, Promise<ChannelRules>>();
  // Expires because nothing tells gorkie when it is removed from a channel.
  private readonly joined = new LRUCache<string, true>({
    max: 1000,
    ttl: config.joinedMs,
  });

  constructor(client: () => SlackClient) {
    this.client = client;
  }

  async rules(channelId: string): Promise<ChannelRules> {
    const id = rawId(channelId);
    if (id.startsWith('D')) {
      return unrestricted;
    }
    const entry = this.entries.get(id);
    if (entry && this.isFresh({ entry, id })) {
      return entry.rules;
    }
    return await (this.lookups.get(id) ?? this.refresh(id));
  }

  // The last rules read, for callers that cannot wait.
  lastKnown(channelId: string): ChannelRules {
    const id = rawId(channelId);
    return id.startsWith('D')
      ? unrestricted
      : (this.entries.get(id)?.rules ?? unknownRules);
  }

  refresh(channelId: string): Promise<ChannelRules> {
    const id = rawId(channelId);
    const lookup = this.lookUp(id).finally(() => {
      if (this.lookups.get(id) === lookup) {
        this.lookups.delete(id);
      }
    });
    this.lookups.set(id, lookup);
    return lookup;
  }

  changed(channelId: string): Promise<ChannelRules> {
    const id = rawId(channelId);
    this.changedAt.set(id, performance.now());
    return this.refresh(id);
  }

  async learn({
    channelId,
    details,
    readAt,
  }: {
    channelId: string;
    details: ChannelDetails;
    readAt: number;
  }): Promise<ChannelRules> {
    const id = rawId(channelId);
    if (details.isMember === false) {
      this.joined.delete(id);
    }
    // Before the entry is trusted, since the change may have outdated it too.
    if (readAt < (this.changedAt.get(id) ?? 0)) {
      return await this.rules(id);
    }
    let entry = this.entries.get(id);
    if (!entry || entry.readAt <= readAt) {
      entry = { readAt, rules: parseAgentRules(details) };
      this.entries.set(id, entry);
    }
    // Even when a newer read won, because not every read knows about membership.
    if (
      details.isMember &&
      entry.rules.restrictions.has('no-agents-as-members')
    ) {
      await this.leave(id);
    }
    return entry.rules;
  }

  async join(channelId: string): Promise<void> {
    const id = rawId(channelId);
    if (this.joined.has(id)) {
      return;
    }
    // Slack sends no change events for a channel gorkie is not in, so what is
    // cached can be out of date, and a failed refresh answers with just that.
    const startedAt = performance.now();
    const rules = await this.refresh(id);
    const isCurrent = (this.entries.get(id)?.readAt ?? 0) >= startedAt;
    if (!isCurrent || rules.restrictions.has('no-agents-as-members')) {
      throw new AgentRuleError({
        action: 'join it, and I have to be a member to read or post there',
        restriction: 'no-agents-as-members',
        rules,
      });
    }
    await this.client().conversations.join({ channel: id });
    this.joined.set(id, true);
  }

  // Slack lists every joined channel with its topic and description, which
  // keeps the rules warm and finds tags added while gorkie was offline.
  async sweep(): Promise<void> {
    let cursor: string | undefined;
    do {
      const readAt = performance.now();
      // biome-ignore lint/performance/noAwaitInLoops: each page needs the cursor of the one before
      const page = await this.client().users.conversations({
        cursor,
        exclude_archived: true,
        limit: 999,
        types: 'public_channel,private_channel',
      });
      await Promise.all(
        (page.channels ?? []).map(({ id, purpose, topic }) =>
          id
            ? this.learn({
                channelId: id,
                details: {
                  description: purpose?.value,
                  isDM: false,
                  isMember: true,
                  topic: topic?.value,
                },
                readAt,
              })
            : undefined
        )
      );
      cursor = page.response_metadata?.next_cursor || undefined;
    } while (cursor);
  }

  start(): void {
    const sweep = () => {
      this.sweep().catch((error: unknown) => {
        logger.warn('[agent-rules] could not check the joined channels', {
          error,
        });
      });
    };
    sweep();
    setInterval(sweep, config.sweepMs).unref();
  }

  private isFresh({ entry, id }: { entry: Entry; id: string }): boolean {
    return (
      performance.now() - entry.readAt < config.maxAgeMs &&
      entry.readAt >= (this.changedAt.get(id) ?? 0)
    );
  }

  private async lookUp(id: string): Promise<ChannelRules> {
    const readAt = performance.now();
    try {
      const { channel } = await this.client().conversations.info({
        channel: id,
      });
      if (!channel) {
        throw new Error('Slack returned no channel.');
      }
      return await this.learn({
        channelId: id,
        details: {
          description: channel.purpose?.value,
          isDM: Boolean(channel.is_im || channel.is_mpim),
          isMember: channel.is_member,
          topic: channel.topic?.value,
        },
        readAt,
      });
    } catch (error) {
      logger.warn('[agent-rules] could not read a channel', {
        channelId: id,
        error,
      });
      return this.entries.get(id)?.rules ?? unknownRules;
    }
  }

  private async leave(id: string): Promise<void> {
    this.joined.delete(id);
    try {
      await this.client().conversations.leave({ channel: id });
      logger.info('[agent-rules] left a channel that keeps agents out', {
        channelId: id,
      });
    } catch (error) {
      logger.warn('[agent-rules] could not leave, staying silent there', {
        channelId: id,
        error,
      });
    }
  }
}
