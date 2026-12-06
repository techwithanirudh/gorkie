import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { slack } from '../../chat/client';
import { chat } from '../../chat/instance';
import { neutralizeBroadcasts } from '../../chat/message';
import { assertCanSendTo, deliver } from '../../chat/send';
import { refundUsage } from '../../db/queries/usage';
import { channelContext } from '../../lib/context';
import { rawId } from '../../lib/ids';
import { assertWithinLimit, limitRefusal } from '../../lib/limits';
import { slackError } from '../../lib/slack-error';
import { display, type SlackTurn, slackTurn } from '../../lib/tool';
import { type Target, targetSchema } from '../../types/target';
import { slackDestination } from './utils';

function isDmToRequester({
  target,
  userId,
}: {
  target: Target;
  userId: string | undefined;
}): boolean {
  return (
    target.type === 'user' &&
    Boolean(userId) &&
    rawId(target.id) === rawId(userId ?? '')
  );
}

async function checkDestination({
  target,
  turn,
}: {
  target: Target;
  turn: Pick<SlackTurn, 'channelId' | 'userId'>;
}) {
  const destination = slackDestination(target);
  if (destination.kind === 'user') {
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
      user: turn.userId,
    });
    const team = (person: typeof user | undefined) =>
      person?.enterprise_user?.enterprise_id ?? person?.team_id;
    if (user.is_stranger || team(user) !== team(requester)) {
      throw new Error(
        "That person is outside this workspace, so I won't DM them for someone."
      );
    }
  }
  const refused = await limitRefusal({
    charge: false,
    kind: 'send',
    userId: turn.userId,
  });
  if (refused) {
    throw new Error(refused);
  }
  if (destination.kind !== 'user') {
    await assertCanSendTo({
      channel: destination.channel,
      currentChannelId: rawId(turn.channelId),
      requesterId: turn.userId,
    });
  }
  return destination;
}

async function dmChannel(userId: string): Promise<string> {
  const channel = rawId((await chat().openDM(userId)).channelId);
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
  return channel;
}

export const postMessageTool = createTool({
  id: 'post_message',
  description: `Send a markdown message to a different Slack thread, channel, or person, on behalf of the person asking.

Use this only when the person explicitly asks to send something to a different Slack destination. Never use it to answer the current conversation or to report progress: answer in your text and use status_update.

A DM to the person asking goes out directly. Anything else waits for the person to approve it on a card in this thread, and you get the result once they decide.

The message goes out with the person's avatar, named "Name [gorkie]", with a "Sent by" line, except a DM to the person asking, which comes from gorkie. Don't add attribution yourself. Find a channel id with search_slack, content "channels".`,
  inputSchema: z.strictObject({
    target: targetSchema.describe('Destination outside this conversation.'),
    message: z.string().min(1).max(6000).describe('Markdown message body.'),
  }),
  requireApproval: ({ target }, ctx) =>
    !isDmToRequester({
      target,
      userId: channelContext(ctx?.requestContext).userId,
    }),
  beforeApproval: async ({ target }, ctx) => {
    const { channelId, userId } = channelContext(ctx.requestContext);
    try {
      if (!(channelId && userId)) {
        throw new Error('Sending on behalf needs a person here to approve it.');
      }
      await checkDestination({ target, turn: { channelId, userId } });
    } catch (error) {
      return {
        proceed: false,
        output: {
          status: 'not_sent',
          destination: target.id,
          reason: error instanceof Error ? error.message : String(error),
        },
      };
    }
  },
  transform: display(null),
  execute: async ({ target, message }, context) => {
    const turn = slackTurn(context?.requestContext);
    const text = neutralizeBroadcasts(message);
    if (isDmToRequester({ target, userId: turn.userId })) {
      const dm = await chat().openDM(turn.userId);
      await dm.post({ markdown: text });
      return { status: 'sent', destination: 'your DMs' };
    }
    const destination = await checkDestination({ target, turn });
    const channel =
      destination.kind === 'user'
        ? await dmChannel(destination.userId)
        : destination.channel;
    await assertWithinLimit({
      kind: 'send',
      requestContext: context?.requestContext,
    });
    const link = await deliver({
      channel,
      fallbackName: turn.userName || 'someone',
      message: text,
      requesterId: turn.userId,
      threadTs:
        destination.kind === 'thread' ? destination.threadTs : undefined,
    }).catch(async (error: unknown) => {
      await refundUsage({ kind: 'send', userId: turn.userId });
      throw error;
    });
    return { status: 'sent', destination: destination.label, link };
  },
});
