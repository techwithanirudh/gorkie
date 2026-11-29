import { formatSlackUser } from '@chat-adapter/slack/format';
import type { ActionEvent } from 'chat';
import { add, type Duration } from 'date-fns';
import { z } from 'zod';
import { env } from '@/env';
import {
  activeBan,
  getModerationEvent,
  recordDecision,
} from '../../db/queries/moderation';
import { chatChannelId } from '../../lib/ids';
import { logger } from '../../lib/logger';
import { type ModerationEvent, slackUserIdSchema } from '../../types';
import { publishHome } from '../app-home/view';
import { slack } from '../client';
import { chat } from '../instance';
import { notify } from '../notify';
import { decisionCard, reportCard } from './cards';
import { guarded, isModerator } from './gate';
import { moderationIds } from './ids';

export async function decide({
  action,
  actorId,
  userId,
  duration,
  reason,
}: {
  action: ModerationEvent['action'];
  actorId: string;
  userId: string;
  duration?: Duration;
  reason?: string;
}): Promise<ModerationEvent> {
  const now = new Date();
  const event = await recordDecision({
    action,
    actorId,
    userId,
    reason,
    createdAt: now,
    expiresAt: action === 'ban' && duration ? add(now, duration) : undefined,
  });
  logger.info(`[moderation] ${action}`, { actorId, duration, userId });
  publishHome(userId).catch((error: unknown) =>
    logger.warn('[moderation] could not refresh App Home', { error, userId })
  );
  if (!env.LOGS_CHANNEL) {
    logger.warn('[moderation] LOGS_CHANNEL is not set, card not posted');
    return event;
  }
  await chat()
    .channel(chatChannelId(env.LOGS_CHANNEL))
    .post(decisionCard({ event }))
    .catch((error: unknown) =>
      logger.error('[moderation] could not post to the logs channel', {
        error,
      })
    );
  return event;
}

const reportFailed =
  "Couldn't send that report. Message a gorkie moderator instead.";

async function onReport(event: ActionEvent): Promise<void> {
  const tell = (text: string) =>
    notify({
      messageId: event.messageId,
      text,
      thread: event.thread,
      user: event.user,
    });
  const senderId = slackUserIdSchema.safeParse(event.value).data;
  if (!(senderId && env.LOGS_CHANNEL)) {
    if (!env.LOGS_CHANNEL) {
      logger.warn('[moderation] report dropped, LOGS_CHANNEL is not set');
    }
    await tell(reportFailed);
    return;
  }
  const { channel } = slack.decodeThreadId(event.threadId);
  const key = `report:${event.user.userId}:${channel}:${event.messageId}`;
  const state = chat().getState();
  // A day covers repeat clicks; the key expires so the store does not grow.
  if (!(await state.setIfNotExists(key, true, 24 * 60 * 60 * 1000))) {
    await tell('You already reported this one.');
    return;
  }
  // A DM delivery is in a conversation no moderator can open, so the card
  // carries the text itself.
  const text = z
    .looseObject({ message: z.looseObject({ text: z.string() }) })
    .safeParse(event.raw).data?.message.text;
  const link = await slack.webClient.chat
    .getPermalink({ channel, message_ts: event.messageId })
    .then(({ permalink }) => permalink)
    .catch(() => undefined);
  const posted = await chat()
    .channel(chatChannelId(env.LOGS_CHANNEL))
    .post(reportCard({ link, reporterId: event.user.userId, senderId, text }))
    .then(() => true)
    .catch((error: unknown) => {
      logger.error('[moderation] could not post a report', { error });
      return false;
    });
  if (!posted) {
    await state.delete(key);
    await tell(reportFailed);
    return;
  }
  logger.info('[moderation] report', {
    reporterId: event.user.userId,
    senderId,
  });
  await tell('Thanks, the gorkie moderators have it.');
}

export function registerModeration(): void {
  chat().onAction(moderationIds.report, guarded(onReport));

  // An older card keeps its Unban button, so a click checks the live ban
  // first and only lifts the ban that card is about.
  chat().onAction(moderationIds.unban, async (event) => {
    if (!isModerator(event.user.userId)) {
      await notify({
        messageId: event.messageId,
        text: 'Only Gorkie moderators can do that.',
        thread: event.thread,
        user: event.user,
      });
      return;
    }
    const ban = event.value ? await getModerationEvent(event.value) : undefined;
    if (!ban) {
      return;
    }
    const active = await activeBan(ban.userId);
    let closed = 'Already lifted or expired.';
    if (active?.id === ban.id) {
      await decide({
        action: 'unban',
        actorId: event.user.userId,
        userId: ban.userId,
      });
      closed = `Lifted by ${formatSlackUser(event.user.userId)}.`;
    } else if (active) {
      closed =
        'Replaced by a newer ban, so nothing was lifted. Use the newest card.';
    }
    await slack
      .editMessage(
        event.threadId,
        event.messageId,
        decisionCard({ closed, event: ban })
      )
      .catch((error: unknown) =>
        logger.warn('[moderation] could not update the ban card', { error })
      );
  });
}
