import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { slack } from '../../chat/client';
import { chat } from '../../chat/instance';
import { neutralizeBroadcasts } from '../../chat/message';
import { assertCanSendTo, deliver } from '../../chat/send';
import { type Target, targetSchema } from '../../chat/target';
import { limits, limitWindowHours } from '../../config';
import { readUsage, refundUsage } from '../../db/queries/usage';
import { channelContext } from '../../lib/context';
import { parseSlackId, rawId } from '../../lib/ids';
import { assertWithinLimit } from '../../lib/limits';
import { slackError } from '../../lib/slack-error';
import type { ChannelContext } from '../../types';
import { input, output } from '../../types/tools/index';

function destinationOf(target: Target) {
  if (target.type === 'user') {
    const userId = rawId(target.id);
    return { userId, label: `a DM to <@${userId}>` };
  }
  if (target.type === 'channel') {
    const channel = rawId(target.id);
    return { channel, label: `<#${channel}>` };
  }
  const { channel, ts } = parseSlackId(target.id);
  if (!(channel && ts)) {
    throw new Error(`${target.id} is not a Slack thread id.`);
  }
  return { channel, threadTs: ts, label: `a thread in <#${channel}>` };
}

function isDmToRequester({
  ctx,
  target,
}: {
  ctx: ChannelContext;
  target: Target;
}): boolean {
  return (
    target.type === 'user' &&
    Boolean(ctx.userId) &&
    rawId(target.id) === rawId(ctx.userId ?? '')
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
  const destination = destinationOf(target);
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
  // Checked again here so someone at the limit is told before approving.
  const sent = (await readUsage(ctx.userId)).find(
    ({ kind }) => kind === 'send'
  );
  if (sent && sent.used >= limits.send.max) {
    throw new Error(
      `This person has sent ${limits.send.max} messages through gorkie in the last ${limitWindowHours} hours, the most allowed. Tell them to try again later.`
    );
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

Never use this to answer the current conversation or to report progress: answer in your text and use status_update.

A DM to the person asking goes out directly. Anything else waits for the person to approve it on a card in this thread, and you get the result once they decide.

The message goes out with the person's avatar, named "Name [gorkie]", with a "Sent by" line, except a DM to the person asking, which comes from gorkie. Don't add attribution yourself. Find a channel id with search_slack, content "channels".`,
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
  requireApproval: (input, ctx) =>
    !isDmToRequester({
      ctx: channelContext(ctx?.requestContext),
      target: input.target,
    }),
  // Rejects a destination before a card is shown for it.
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
      output: ({ output }) => ({
        summary: output?.status === 'sent' ? 'message sent' : 'not sent',
      }),
    },
  },
  execute: async ({ target, message }, context) => {
    const ctx = channelContext(context?.requestContext);
    const text = neutralizeBroadcasts(message);
    if (isDmToRequester({ ctx, target })) {
      const dm = await chat().openDM(ctx.userId ?? '');
      await dm.post({ markdown: text });
      return { status: 'sent' as const, destination: 'your DMs' };
    }
    // The approval can sit for a while, so the checks run again here.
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
      requestContext: context?.requestContext,
    });
    const requester = await chat()
      .getUser(requesterId)
      .catch(() => null);
    const link = await deliver({
      avatarUrl: requester?.avatarUrl,
      channel,
      message: text,
      requesterId,
      threadTs: destination.threadTs,
      username:
        `${requester?.userName || ctx.userName || 'someone'} [gorkie]`.slice(
          0,
          80
        ),
    }).catch(async (error: unknown) => {
      // Slack refused it, so nothing went out to count.
      await refundUsage({ kind: 'send', userId: requesterId });
      throw error;
    });
    return { status: 'sent' as const, destination: destination.label, link };
  },
});
