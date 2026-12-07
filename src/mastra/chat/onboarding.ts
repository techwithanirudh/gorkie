import { WebClient } from '@slack/web-api';
import type { Thread } from 'chat';
import {
  type ActionEvent,
  Actions,
  type Author,
  Button,
  Card,
  CardText,
} from 'chat';
import { env } from '@/env';
import { addAllowedUser } from '../lib/allowed-users';
import { logger } from '../lib/logger';
import { slackError } from '../lib/slack-error';
import { slack } from './client';
import { notify } from './notify';

export const optInIds = { accept: 'opt_in_accept' };

const inviter = env.OPT_IN_INVITER_TOKEN
  ? new WebClient(env.OPT_IN_INVITER_TOKEN)
  : slack.webClient;

export async function offerOptIn({
  thread,
  user,
}: {
  thread: Thread<unknown>;
  user: Author;
}): Promise<void> {
  if (!env.OPT_IN_CHANNEL) {
    return;
  }
  try {
    await thread.post(
      Card({
        title: ':wave: first time meeting gorkie',
        children: [
          CardText(
            `hi <@${user.userId}>! i'm gorkie. before i can help, you need to accept the terms posted in <#${env.OPT_IN_CHANNEL}>.`
          ),
          CardText(
            "tap below to opt in, i'll add you to the terms channel and we can get started."
          ),
          Actions([
            Button({
              id: optInIds.accept,
              label: 'i accept, opt me in',
              style: 'primary',
            }),
          ]),
        ],
      })
    );
  } catch (error) {
    logger.warn('[onboarding] failed to offer opt-in', {
      error,
      userId: user.userId,
    });
  }
}

export async function acceptOptIn(event: ActionEvent): Promise<void> {
  const {
    user,
    user: { userId },
    thread,
  } = event;
  try {
    await addAllowedUser(userId);
    if (env.OPT_IN_CHANNEL) {
      await inviter.conversations
        .invite({ channel: env.OPT_IN_CHANNEL, users: userId })
        .catch((error: unknown) => {
          if (slackError(error) !== 'already_in_channel') {
            throw error;
          }
        });
    }
  } catch (error) {
    logger.warn('[onboarding] failed to opt in', { error, userId });
    await notify({
      messageId: event.messageId,
      text: env.OPT_IN_CHANNEL
        ? `I couldn't add you to <#${env.OPT_IN_CHANNEL}>. Join it yourself to finish opting in.`
        : "I couldn't opt you in just now. Try the button again in a minute.",
      thread,
      user,
    });
    return;
  }
  if (!thread) {
    return;
  }
  await thread
    .postEphemeral(
      user,
      "you're all set, welcome to gorkie. ask me anything.",
      {
        fallbackToDM: true,
      }
    )
    .catch((error: unknown) => {
      logger.warn('[onboarding] failed to confirm opt-in', { error, userId });
    });
}
