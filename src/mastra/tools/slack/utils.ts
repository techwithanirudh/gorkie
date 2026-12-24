import { setTimeout as delay } from 'node:timers/promises';
import type { Message } from 'chat';
import type { ChannelAgentTags } from '../../chat/agent-tag-cache';
import {
  channelAgentTags,
  leaveNoAgentsChannel,
} from '../../chat/agent-tags-policy';
import { slack } from '../../chat/client';
import { chat } from '../../chat/instance';
import type { Target } from '../../chat/target';
import { activity as activityConfig } from '../../config';
import { chatChannelId, parseSlackId, rawId, threadIdOf } from '../../lib/ids';
import { logger } from '../../lib/logger';
import { slackError } from '../../lib/slack-error';
import type { ChannelContext } from '../../types';

const notReadable =
  'Reading DMs, private channels, or external conversations is not allowed.';

export async function assertReadableChannel({
  channelId,
  currentThreadId,
}: {
  channelId: string;
  currentThreadId?: string;
}) {
  const id = chatChannelId(channelId);
  const metadata = await chat().channel(id).fetchMetadata();
  if (currentThreadId && id === chatChannelId(currentThreadId)) {
    return metadata;
  }

  if (metadata.channelVisibility === 'workspace') {
    return metadata;
  }

  throw new Error(notReadable);
}

// RFC 2i: no-agent-reads only allows reading the invoking message and its
// thread after a direct invocation; any other message read is refused.
export async function assertAgentCanReadMessages({
  channelId,
  threadId,
  currentThreadId,
}: {
  channelId: string;
  threadId?: string;
  currentThreadId?: string;
}): Promise<ChannelAgentTags> {
  const policy = await channelAgentTags(rawId(channelId));
  if (policy.rules.noAgentsAsMembers) {
    await leaveNoAgentsChannel(channelId);
    throw new Error(
      "This channel's topic or description sets !--no-agents-as-members--!, so gorkie can't read messages there."
    );
  }
  if (!policy.rules.noAgentReads) {
    return policy;
  }
  const sameThread = Boolean(
    threadId &&
      currentThreadId &&
      slackThreadId({ threadId }) ===
        slackThreadId({ channelId, threadId: currentThreadId })
  );
  if (!sameThread) {
    throw new Error(
      "This channel's topic or description sets !--no-agent-reads--!, so gorkie can only read the message that directly mentioned it and that message's thread."
    );
  }
  return policy;
}

export async function assertReadableResource({
  channelIds,
  currentThreadId,
}: {
  channelIds: string[];
  currentThreadId?: string;
}): Promise<void> {
  if (channelIds.length === 0) {
    throw new Error('This Slack resource is not associated with a channel.');
  }

  const checks = await Promise.allSettled(
    channelIds.map((channelId) =>
      assertReadableChannel({ channelId, currentThreadId })
    )
  );
  if (checks.some((check) => check.status === 'fulfilled')) {
    return;
  }

  // A rate limit or timeout must not read as "this conversation is private".
  const failed = checks.find(
    (check) =>
      check.status === 'rejected' &&
      check.reason?.message !== notReadable &&
      slackError(check.reason) !== 'channel_not_found'
  );
  if (failed?.status === 'rejected') {
    throw new Error(
      'Could not check whether this Slack resource is readable, so it was not opened. This says nothing about whether it is private. Retry before concluding anything.',
      { cause: failed.reason }
    );
  }

  throw new Error(
    'Reading or editing Slack resources from another private conversation is not allowed.'
  );
}

export function assertCanPostTo({
  target,
  ctx,
}: {
  target: Target;
  ctx: ChannelContext;
}): void {
  if (target.type === 'user') {
    if (!ctx.userId || rawId(target.id) !== rawId(ctx.userId)) {
      throw new Error(
        'gorkie can only DM the person currently asking, not a third party on their behalf. Ask that person to message gorkie directly instead.'
      );
    }
    return;
  }

  if (!ctx.channelId) {
    throw new Error('No current Slack channel to compare against.');
  }

  const destination =
    target.type === 'thread' ? parseSlackId(target.id).channel : target.id;
  if (!destination) {
    throw new Error(`${target.id} is not a Slack thread id.`);
  }
  if (rawId(destination) !== rawId(ctx.channelId)) {
    throw new Error(
      'gorkie can only post into the channel this conversation is already in, not another channel. Ask someone in that channel to post there instead.'
    );
  }
}

const joinedChannels = new Set<string>();

export async function joinChannel(channelId: string): Promise<void> {
  const id = rawId(channelId);
  if (joinedChannels.has(id)) {
    return;
  }
  const policy = await channelAgentTags(id);
  if (policy.rules.noAgentsAsMembers) {
    throw new Error(
      "This channel's topic or description sets !--no-agents-as-members--!, so gorkie will not join it."
    );
  }
  if (policy.status === 'unknown') {
    // RFC 2i: never join a channel just to find out whether joining is allowed.
    throw new Error(
      "Could not read this channel's description, so gorkie will not join it to find out whether its tags allow that."
    );
  }
  try {
    await slack.webClient.conversations.join({ channel: id });
    joinedChannels.add(id);
  } catch (error) {
    // already_in_channel means the bot is already a member, the state we want,
    // so remember it and stop re-calling join. Other failures may be transient,
    // so do not cache and let a later call retry.
    if (slackError(error) === 'already_in_channel') {
      joinedChannels.add(id);
      return;
    }
    logger.debug('[slack] could not join the channel', { channelId, error });
  }
}

export function slackThreadId({
  channelId,
  threadId,
}: {
  channelId?: string;
  threadId: string;
}): string {
  return threadIdOf(parseSlackId(threadId, { channel: channelId })) ?? threadId;
}

export function formatMessage(message: Message) {
  return {
    id: message.id,
    threadId: message.threadId,
    text: message.text,
    author: {
      userId: message.author.userId,
      userName: message.author.userName,
      fullName: message.author.fullName,
      isBot: message.author.isBot,
      isMe: message.author.isMe,
    },
    dateSent: message.metadata.dateSent.toISOString(),
    edited: message.metadata.edited,
    isMention: message.isMention,
    attachments: message.attachments.map((a) => ({
      type: a.type,
      name: a.name,
      mimeType: a.mimeType,
      url: a.url,
    })),
  };
}

// A remote file's url_private can be any host, and must never get a Slack token.
export function assertSlackFileHost(url: string): void {
  const { hostname, protocol } = new URL(url);
  if (
    protocol !== 'https:' ||
    !(hostname === 'slack.com' || hostname.endsWith('.slack.com'))
  ) {
    throw new Error('That file is hosted outside Slack, so it cannot be read.');
  }
}

const channelNames = new Map<string, string>();

// For a progress label. The plan is plain text anyone in the thread can read,
// so a private channel's name stays out of it, and `<#id>` would print
// literally because plan rows are text elements.
export async function channelLabel(
  reference: string | undefined
): Promise<string | undefined> {
  const id = reference?.match(/\b[CG][A-Z0-9]{8,}\b/)?.[0];
  if (!id) {
    return;
  }
  const cached = channelNames.get(id);
  if (cached) {
    return cached;
  }
  const lookup = chat()
    .channel(`slack:${id}`)
    .fetchMetadata()
    .then((metadata) => {
      const name =
        metadata.channelVisibility === 'workspace'
          ? // The Slack adapter already names a channel "#gorkie".
            metadata.name && `#${metadata.name.replace(/^#/, '')}`
          : 'a private channel';
      if (name) {
        channelNames.set(id, name);
      }
      return name;
    })
    .catch((error: unknown): undefined => {
      logger.debug('[activity] could not name a channel', { error, id });
    });
  return await Promise.race([
    lookup,
    delay(activityConfig.channelLookupMs).then(() => undefined),
  ]);
}
