import { setTimeout as delay } from 'node:timers/promises';
import type { Message } from 'chat';
import { LRUCache } from 'lru-cache';
import { z } from 'zod';
import { slack } from '../../chat/client';
import { chat } from '../../chat/instance';
import { activity as activityConfig } from '../../config';
import { chatChannelId, parseSlackId, rawId } from '../../lib/ids';
import { logger } from '../../lib/logger';
import { slackError } from '../../lib/slack-error';
import type { ChannelContext } from '../../types';
import type { Target } from '../../types/target';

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

// A file shared only in a DM is listed under `ims`.
export function fileChannels(
  file: { channels?: string[]; groups?: string[]; ims?: string[] } | undefined
): string[] {
  return [
    ...(file?.channels ?? []),
    ...(file?.groups ?? []),
    ...(file?.ims ?? []),
  ];
}

// A canvas shared nowhere has no channel to check. The thread that made it wrote
// what is in it, so that thread alone may open it, and only for a while.
export const canvasThreads = new LRUCache<string, string>({
  max: 1000,
  ttl: 24 * 60 * 60_000,
});

export async function readableSlackFile({
  currentThreadId,
  fileId,
}: {
  currentThreadId?: string;
  fileId: string;
}) {
  const { file } = await slack.webClient.files.info({ file: fileId });
  const channelIds = fileChannels(file);
  if (!file || channelIds.length === 0) {
    if (
      file &&
      currentThreadId &&
      canvasThreads.get(fileId) === currentThreadId
    ) {
      return file;
    }
    throw new Error('This Slack resource is not associated with a channel.');
  }

  const checks = await Promise.allSettled(
    channelIds.map((channelId) =>
      assertReadableChannel({ channelId, currentThreadId })
    )
  );
  if (checks.some((check) => check.status === 'fulfilled')) {
    return file;
  }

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

export function slackDestination(target: Target): {
  channel?: string;
  label: string;
  threadTs?: string;
  userId?: string;
} {
  if (target.type === 'user') {
    const userId = rawId(target.id);
    return { userId, label: `a DM to <@${userId}>` };
  }
  if (target.type === 'channel') {
    const channel = rawId(target.id);
    return { channel, label: `<#${channel}>` };
  }
  const { channel, threadTs, ts } = parseSlackId(target.id);
  if (!(channel && ts)) {
    throw new Error(`${target.id} is not a Slack thread id.`);
  }
  return {
    channel,
    threadTs: threadTs ?? ts,
    label: `a thread in <#${channel}>`,
  };
}

export function safeFilename({
  name,
  fallback,
}: {
  name: string;
  fallback: string;
}): string {
  const sanitized = name.replace(/[^\w.-]+/g, '_');
  return sanitized === '' || sanitized === '.' || sanitized === '..'
    ? fallback
    : sanitized;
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
        'upload_file can only DM a file to the person currently asking, not to anyone else.'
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
      'upload_file can only post in the channel this conversation is already in, not in another channel.'
    );
  }
}

// Expires because nothing tells gorkie when it is removed from a channel.
const joinedChannels = new LRUCache<string, true>({
  max: 1000,
  ttl: 10 * 60_000,
});

export async function joinChannel(channelId: string): Promise<void> {
  const id = rawId(channelId);
  if (joinedChannels.has(id)) {
    return;
  }
  try {
    await slack.webClient.conversations.join({ channel: id });
    joinedChannels.set(id, true);
  } catch (error) {
    // A failure may be transient, so it is not cached and a later call retries.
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
  const { channel, threadTs, ts } = parseSlackId(threadId, {
    channel: channelId,
  });
  const root = threadTs ?? ts;
  return channel && root
    ? slack.encodeThreadId({ channel, threadTs: root })
    : threadId;
}

const threadRootSchema = z.looseObject({
  reply_count: z.number().default(0),
  latest_reply: z.string().optional(),
});

// Slack puts these on a thread's root message, never on its replies.
export function threadReplies(message: Message) {
  const { reply_count: count, latest_reply: latest } = threadRootSchema.parse(
    message.raw
  );
  return { count, latestAt: latest && slackDate(latest) };
}

export function slackDate(ts: string): string {
  return new Date(Number(ts) * 1000).toISOString();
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
            metadata.name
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
