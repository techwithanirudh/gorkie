import type { KnownBlock } from '@slack/web-api';
import { env } from '@/env';
import { send as config } from '../config';
import { logger } from '../lib/logger';
import { slackError } from '../lib/slack-error';
import { membersPageSchema } from '../types';
import { AgentRuleError } from './agent-rules';
import { slack } from './client';
import { chat } from './instance';
import { moderationIds } from './moderation/cards';

const refusals: Record<string, string> = {
  channel_not_found:
    "I can't see that channel. Invite me first, then ask again.",
  is_archived: 'That channel is archived.',
  restricted_action: "I'm not allowed to post in that channel.",
  restricted_action_read_only_channel:
    "I'm not allowed to post in that channel.",
  ekm_access_denied: "I'm not allowed to post in that channel.",
};

function sendRefusalError(error: unknown): Error {
  const text = refusals[slackError(error) ?? ''];
  return new Error(text ?? 'Slack refused the message, so nothing was sent.', {
    cause: error,
  });
}

export async function isChannelMember({
  channel,
  userId,
}: {
  channel: string;
  userId: string;
}): Promise<boolean> {
  let pages = 0;
  for await (const page of slack.webClient.paginate('conversations.members', {
    channel,
    limit: 1000,
  })) {
    if (membersPageSchema.safeParse(page).data?.members?.includes(userId)) {
      return true;
    }
    pages += 1;
    if (pages >= config.maxMemberPages) {
      break;
    }
  }
  return false;
}

export async function assertCanSendTo({
  channel,
  currentChannelId,
  requesterId,
}: {
  channel: string;
  currentChannelId?: string;
  requesterId: string;
}): Promise<void> {
  const readAt = performance.now();
  const info = await slack.webClient.conversations
    .info({ channel })
    .catch((error: unknown) => {
      throw sendRefusalError(error);
    });
  const details = info.channel;
  if (details?.is_archived) {
    throw new Error('That channel is archived.');
  }
  if (details?.is_ext_shared) {
    throw new Error(
      "That channel is shared with another organization, so I won't post there for someone."
    );
  }
  if (details?.is_im || details?.is_mpim) {
    if (channel === currentChannelId) {
      return;
    }
    throw new Error('To message someone directly, use their user id.');
  }
  const rules = await slack.policy.learn({
    channelId: channel,
    details: {
      description: details?.purpose?.value,
      isDM: false,
      isMember: details?.is_member,
      topic: details?.topic?.value,
    },
    readAt,
  });
  if (rules.restrictions.has('no-agents-as-members')) {
    throw new AgentRuleError({
      action: 'post there',
      restriction: 'no-agents-as-members',
      rules,
    });
  }
  if (details?.is_private) {
    if (!details.is_member) {
      throw new Error(
        "I'm not in that private channel. Someone has to invite me first."
      );
    }
    if (!(await isChannelMember({ channel, userId: requesterId }))) {
      throw new Error(
        "That person isn't a member of that private channel, so I can't post there for them."
      );
    }
  }
}

// Slack can't post as a person, so the message shows under their name and
// avatar marked [gorkie].
export async function postAsPerson({
  blocks,
  channel,
  fallbackName,
  text,
  threadTs,
  userId,
}: {
  blocks?: KnownBlock[];
  channel: string;
  fallbackName: string;
  text: string;
  threadTs?: string;
  userId: string;
}) {
  const user = await chat()
    .getUser(userId)
    .catch(() => null);
  return slack.webClient.chat.postMessage({
    channel,
    ...(threadTs ? { thread_ts: threadTs } : {}),
    text,
    ...(blocks ? { blocks } : {}),
    username: `${user?.userName || fallbackName} [gorkie]`.slice(0, 80),
    unfurl_links: false,
    ...(user?.avatarUrl ? { icon_url: user.avatarUrl } : {}),
  });
}

export async function deliver({
  channel,
  fallbackName,
  message,
  requesterId,
  scheduled = false,
  threadTs,
}: {
  channel: string;
  fallbackName: string;
  message: string;
  requesterId: string;
  scheduled?: boolean;
  threadTs?: string;
}): Promise<string | undefined> {
  const blocks: KnownBlock[] = [
    { type: 'markdown', text: message },
    {
      type: 'context',
      elements: [
        // Plain text, so a repeating task doesn't ping its creator each run.
        scheduled
          ? {
              type: 'plain_text',
              text: `Scheduled task by ${fallbackName}`,
            }
          : { type: 'mrkdwn', text: `Sent by <@${requesterId}> via gorkie` },
      ],
    },
  ];
  if (env.LOGS_CHANNEL) {
    blocks.push({
      type: 'actions',
      elements: [
        {
          type: 'button',
          action_id: moderationIds.report,
          text: { type: 'plain_text', text: 'Report' },
          value: requesterId,
        },
      ],
    });
  }
  const post = () =>
    scheduled
      ? slack.webClient.chat.postMessage({
          blocks,
          channel,
          text: message,
          unfurl_links: false,
          ...(threadTs ? { thread_ts: threadTs } : {}),
        })
      : postAsPerson({
          blocks,
          channel,
          fallbackName,
          text: message,
          threadTs,
          userId: requesterId,
        });
  const sent = await post()
    .catch(async (error: unknown) => {
      if (slackError(error) !== 'not_in_channel') {
        throw error;
      }
      await slack.policy.join(channel);
      return post();
    })
    .catch((error: unknown) => {
      logger.warn('[send] delivery failed', { error, channel });
      if (error instanceof AgentRuleError) {
        throw error;
      }
      throw slackError(error)
        ? sendRefusalError(error)
        : new Error(
            'Slack never confirmed the message, so it may or may not have been posted. Check there before sending it again.',
            { cause: error }
          );
    });
  if (!sent.ts) {
    return;
  }
  const link = await slack.webClient.chat
    .getPermalink({ channel, message_ts: sent.ts })
    .catch((error: unknown) => {
      logger.warn('[send] could not link the sent message', { error, channel });
    });
  return link?.permalink;
}
