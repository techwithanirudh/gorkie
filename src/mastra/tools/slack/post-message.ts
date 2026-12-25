import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { slack } from '../../chat/client';
import { chat } from '../../chat/instance';
import { neutralizeBroadcasts } from '../../chat/message';
import { assertCanSendTo, deliver } from '../../chat/send';
import { refundUsage } from '../../db/queries/usage';
import { channelContext } from '../../lib/context';
import { parseSlackId, rawId } from '../../lib/ids';
import { assertWithinLimit, limitRefusal } from '../../lib/limits';
import { logger } from '../../lib/logger';
import { slackError } from '../../lib/slack-error';
import type { ChannelContext } from '../../types';
import { type Target, targetSchema } from '../../types/target';
import { input, output } from '../../types/tools/index';
import { slackDestination } from './utils';

function isDmToRequester({
  ctx,
  target,
}: {
  ctx: ChannelContext;
  target: Target;
}): boolean {
  return (
    target.type === 'user' &&
    ctx.userId !== undefined &&
    rawId(target.id) === rawId(ctx.userId)
  );
}

// Nobody is around to approve a scheduled run, and upload_file already posts in
// this channel without asking, so only leaving the channel needs a person.
function isScheduledPostHere({
  ctx,
  target,
}: {
  ctx: ChannelContext;
  target: Target;
}): boolean {
  if (ctx.messageId || ctx.waitedMessageId || target.type === 'user') {
    return false;
  }
  const channel =
    target.type === 'thread' ? parseSlackId(target.id).channel : target.id;
  return Boolean(
    channel && ctx.channelId && rawId(channel) === rawId(ctx.channelId)
  );
}

async function checkDestination({
  ctx,
  target,
}: {
  ctx: ChannelContext;
  target: Target;
}) {
  if (!(ctx.userId && ctx.channelId)) {
    throw new Error('Sending on behalf needs a person here to approve it.');
  }
  const destination = slackDestination(target);
  if (destination.userId) {
    const { user } = await slack.webClient.users
      .info({ user: destination.userId })
      .catch((error: unknown) => {
        if (slackError(error) === 'user_not_found') {
          return { user: undefined };
        }
        throw error;
      });
    if (!user || user.deleted) {
      throw new Error("I can't find that person, so nothing was sent.");
    }
    if (user.is_bot || user.id === 'USLACKBOT') {
      throw new Error("I don't DM bots for someone.");
    }
    const { user: requester } = await slack.webClient.users.info({
      user: ctx.userId,
    });
    if (
      user.is_stranger ||
      (user.enterprise_user?.enterprise_id ?? user.team_id) !==
        (requester?.enterprise_user?.enterprise_id ?? requester?.team_id)
    ) {
      throw new Error(
        "That person is outside this workspace, so I won't DM them for someone."
      );
    }
  }
  const refused = await limitRefusal({
    charge: false,
    kind: 'send',
    userId: ctx.userId,
  });
  if (refused) {
    throw new Error(refused);
  }
  if (destination.channel) {
    await assertCanSendTo({
      channel: destination.channel,
      currentChannelId: rawId(ctx.channelId),
      requesterId: ctx.userId,
    });
  }
  return { destination, requesterId: ctx.userId };
}

export const postMessageTool = createTool({
  id: 'post_message',
  description: `Send a markdown message to a different Slack thread, channel, or person, on behalf of the person asking.

Use this only when the person explicitly asks to send something to a different Slack destination. Never use it to answer the current conversation or to report progress: answer in your text and use status_update.

A DM to the person asking goes out directly. So does a scheduled task's post in the channel it was created in, including another thread there; if that post was the whole task, call skip afterwards instead of reporting it here. Anything else waits for the person to approve it on a card in this thread, and you get the result once they decide.

The message goes out with the person's avatar, named "Name [gorkie]", with a "Sent by" line, except a DM to the person asking or a scheduled post in its own channel, which come from gorkie. Don't add attribution yourself. Find a channel id with search_slack, content "channels".`,
  inputSchema: input({
    target: targetSchema.describe('Destination outside this conversation.'),
    message: z.string().min(1).max(6000).describe('Markdown message body.'),
  }),
  outputSchema: output({
    status: z.enum(['sent', 'not_sent']),
    destination: z.string(),
    link: z.string().optional(),
    reason: z.string().optional(),
  }),
  requireApproval: ({ target }, { requestContext } = {}) => {
    const ctx = channelContext(requestContext);
    return !(
      isDmToRequester({ ctx, target }) || isScheduledPostHere({ ctx, target })
    );
  },
  beforeApproval: async ({ target }, ctx) => {
    try {
      await checkDestination({
        ctx: channelContext(ctx.requestContext),
        target,
      });
    } catch (error) {
      return {
        proceed: false,
        output: {
          status: 'not_sent' as const,
          destination: target.id,
          reason: error instanceof Error ? error.message : String(error),
        },
      };
    }
  },
  transform: {
    display: {
      input: () => ({ summary: null }),
    },
  },
  execute: async ({ target, message }, context) => {
    const ctx = channelContext(context.requestContext);
    const text = neutralizeBroadcasts(message);
    if (isDmToRequester({ ctx, target })) {
      const dm = await chat().openDM(rawId(target.id));
      await dm.post({ markdown: text });
      return { status: 'sent' as const, destination: 'your DMs' };
    }
    const { destination, requesterId } = await checkDestination({
      ctx,
      target,
    });
    const channel = destination.userId
      ? rawId((await chat().openDM(destination.userId)).channelId)
      : destination.channel;
    if (!channel) {
      throw new Error('That destination has no channel to post in.');
    }
    if (destination.userId) {
      const { channel: dm } = await slack.webClient.conversations.info({
        channel,
      });
      if (!dm) {
        throw new Error(
          "I couldn't open a DM with that person, so nothing was sent."
        );
      }
      if (dm.is_ext_shared) {
        throw new Error(
          "That DM is shared with another organization, so I won't post there for someone."
        );
      }
    }
    await assertWithinLimit({
      kind: 'send',
      requestContext: context.requestContext,
    });
    const link = await deliver({
      channel,
      fallbackName: ctx.userName || 'someone',
      message: text,
      requesterId,
      scheduled: isScheduledPostHere({ ctx, target }),
      threadTs: destination.threadTs,
    }).catch(async (error: unknown) => {
      try {
        await refundUsage({ kind: 'send', userId: requesterId });
      } catch (refundError) {
        logger.error('[post_message] could not refund the send', {
          error: refundError,
        });
      }
      throw error;
    });
    return { status: 'sent' as const, destination: destination.label, link };
  },
});
