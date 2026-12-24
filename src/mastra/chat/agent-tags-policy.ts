import { chatChannelId, rawId } from '../lib/ids';
import { logger } from '../lib/logger';
import {
  AGENT_TAG_POLL_MS,
  AGENT_TAG_TTL_MS,
  type ChannelAgentTags,
  cachedAgentTagEntries,
  cachedAgentTags,
  invalidateAgentTags,
  setCachedAgentTags,
} from './agent-tag-cache';
import { NO_AGENT_RULES, parseChannelTags } from './agent-tags';
import { slack } from './client';
import { chat } from './instance';

function textField(
  metadata: Record<string, unknown>,
  key: string
): string | undefined {
  const value = metadata[key];
  return typeof value === 'string' ? value : undefined;
}

function unknownEntry(channelId: string, error: unknown): ChannelAgentTags {
  return {
    channelId,
    status: 'unknown',
    isDM: false,
    tags: [],
    rules: NO_AGENT_RULES,
    ignored: [],
    fetchedAt: Date.now(),
    error: error instanceof Error ? error.message : String(error),
  };
}

// Reads the channel's topic and description (purpose) through conversations.info
// (never through messages) and caches the parsed RFC 2i tags. A channel whose
// metadata cannot be read is cached as "unknown": tags cannot be confirmed
// there, so gorkie will not join it based on that metadata.
export async function channelAgentTags(
  channelId: string,
  { refresh = false }: { refresh?: boolean } = {}
): Promise<ChannelAgentTags> {
  const id = rawId(channelId);
  const cached = cachedAgentTags(id);
  const now = Date.now();
  if (cached && !refresh && now - cached.fetchedAt < AGENT_TAG_TTL_MS) {
    return cached;
  }

  try {
    const metadata = await chat().channel(chatChannelId(id)).fetchMetadata();
    const isDM = Boolean(metadata.isDM);
    const parsed = isDM
      ? { tags: [], rules: NO_AGENT_RULES, ignored: [] }
      : parseChannelTags({
          topic: textField(metadata.metadata, 'topic'),
          purpose: textField(metadata.metadata, 'purpose'),
        });
    const entry: ChannelAgentTags = {
      channelId: id,
      status: 'known',
      isDM,
      tags: parsed.tags,
      rules: parsed.rules,
      ignored: parsed.ignored,
      fetchedAt: now,
    };
    setCachedAgentTags(entry);
    return entry;
  } catch (error) {
    logger.warn('[agent-tags] could not read channel metadata', {
      channel: id,
      error: error instanceof Error ? error.message : String(error),
    });
    const entry = unknownEntry(id, error);
    setCachedAgentTags(entry);
    return entry;
  }
}

export function refreshChannelAgentTags(
  channelId: string
): Promise<ChannelAgentTags> {
  invalidateAgentTags(rawId(channelId));
  return channelAgentTags(channelId, { refresh: true });
}

// True when gorkie is allowed to join the channel: the tags must be known and
// must not include no-agents-as-members. Unknown metadata blocks the join,
// because joining to discover whether joining is allowed is forbidden.
export async function canJoinAgentChannel(channelId: string): Promise<boolean> {
  const policy = await channelAgentTags(channelId);
  return policy.status === 'known' && !policy.rules.noAgentsAsMembers;
}

export function canJoinCachedAgentChannel(channelId: string): boolean {
  const policy = cachedAgentTags(rawId(channelId));
  return Boolean(
    policy && policy.status === 'known' && !policy.rules.noAgentsAsMembers
  );
}

// Leaves a channel whose topic/description carries no-agents-as-members,
// without reading its messages. Safe to call when not a member.
export async function leaveNoAgentsChannel(channelId: string): Promise<void> {
  try {
    await slack.webClient.conversations.leave({ channel: rawId(channelId) });
  } catch {
    // not_in_channel or already gone: nothing to do.
  }
}

let poller: ReturnType<typeof setInterval> | undefined;

// Slack sends channel_topic / channel_purpose message subtypes only to
// channels gorkie is in, and the adapter ignores them normally; tracked
// channels are also polled here so tags never go stale for long.
export async function refreshStaleAgentTags(): Promise<void> {
  const now = Date.now();
  const stale = cachedAgentTagEntries().filter(
    (entry) =>
      !(entry.status === 'known' && entry.isDM) &&
      now - entry.fetchedAt >= Math.min(AGENT_TAG_TTL_MS, AGENT_TAG_POLL_MS)
  );
  await Promise.all(
    stale.map((entry) =>
      channelAgentTags(entry.channelId, { refresh: true }).catch(
        () => undefined
      )
    )
  );
}

export function startAgentTagPoller(): void {
  if (poller) {
    return;
  }
  poller = setInterval(() => {
    refreshStaleAgentTags().catch(() => undefined);
  }, AGENT_TAG_POLL_MS);
  poller.unref?.();
}
