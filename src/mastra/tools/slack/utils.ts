import { setTimeout as delay } from 'node:timers/promises';
import type { Message } from 'chat';
import { z } from 'zod';
import { slack } from '../../chat/client';
import { chat } from '../../chat/instance';
import { chatChannelId, parseSlackId, rawId } from '../../lib/ids';
import { logger } from '../../lib/logger';
import { slackError } from '../../lib/slack-error';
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
  const current = currentThreadId && id === chatChannelId(currentThreadId);
  if (current || metadata.channelVisibility === 'workspace') {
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

export async function readableSlackFile({
  currentThreadId,
  fileId,
}: {
  currentThreadId?: string;
  fileId: string;
}) {
  const { file } = await slack.webClient.files.info({ file: fileId });
  const channelIds = fileChannels(file);
  if (channelIds.length === 0) {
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

// A remote file's url_private can be any host, and must never get a Slack token.
export function slackFileUrl({
  file,
  missing,
}: {
  file: { url_private?: string; url_private_download?: string } | undefined;
  missing: string;
}): string {
  const url = file?.url_private_download ?? file?.url_private;
  if (!url) {
    throw new Error(missing);
  }
  const { hostname, protocol } = new URL(url);
  if (
    protocol !== 'https:' ||
    !(hostname === 'slack.com' || hostname.endsWith('.slack.com'))
  ) {
    throw new Error('That file is hosted outside Slack, so it cannot be read.');
  }
  return url;
}

export type SlackDestination =
  | { kind: 'user'; userId: string; label: string }
  | { kind: 'channel'; channel: string; label: string }
  | { kind: 'thread'; channel: string; threadTs: string; label: string };

export function slackDestination(target: Target): SlackDestination {
  if (target.type === 'user') {
    const userId = rawId(target.id);
    return { kind: 'user', userId, label: `a DM to <@${userId}>` };
  }
  if (target.type === 'channel') {
    const channel = rawId(target.id);
    return { kind: 'channel', channel, label: `<#${channel}>` };
  }
  const { channel, threadTs, ts } = parseSlackId(target.id);
  if (!(channel && ts)) {
    throw new Error(`${target.id} is not a Slack thread id.`);
  }
  return {
    kind: 'thread',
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
  return ['', '.', '..'].includes(sanitized) ? fallback : sanitized;
}

// Counts the bytes that pass through, for a truncation check after the copy.
export function countBytes(signal?: AbortSignal) {
  const counter = { bytes: 0 };
  const stream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      signal?.throwIfAborted();
      counter.bytes += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
  return { counter, stream };
}

const joinedChannels = new Set<string>();

export async function joinChannel(channelId: string): Promise<void> {
  const id = rawId(channelId);
  if (joinedChannels.has(id)) {
    return;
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
  const { channel, threadTs, ts } = parseSlackId(threadId, {
    channel: channelId,
  });
  const root = threadTs ?? ts;
  return channel && root
    ? slack.encodeThreadId({ channel, threadTs: root })
    : threadId;
}

export const slackMessageSchema = z.strictObject({
  id: z.string(),
  threadId: z.string().optional(),
  text: z.string(),
  author: z.strictObject({
    userId: z.string(),
    userName: z.string().optional(),
    fullName: z.string().optional(),
    isBot: z.union([z.boolean(), z.literal('unknown')]),
    isMe: z.boolean(),
  }),
  dateSent: z.string(),
  edited: z.boolean(),
  isMention: z.boolean().optional(),
  attachments: z.array(
    z.strictObject({
      type: z.string(),
      name: z.string().optional(),
      mimeType: z.string().optional(),
      url: z.string().optional(),
    })
  ),
});

export function formatMessage({
  attachments,
  author,
  id,
  isMention,
  metadata,
  text,
  threadId,
}: Message): z.infer<typeof slackMessageSchema> {
  return {
    id,
    threadId,
    text,
    author: {
      userId: author.userId,
      userName: author.userName,
      fullName: author.fullName,
      isBot: author.isBot,
      isMe: author.isMe,
    },
    dateSent: metadata.dateSent.toISOString(),
    edited: metadata.edited,
    isMention,
    attachments: attachments.map(({ type, name, mimeType, url }) => ({
      type,
      name,
      mimeType,
      url,
    })),
  };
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
  // A slow lookup must not hold up the plan row.
  return await Promise.race([lookup, delay(1000).then(() => undefined)]);
}
