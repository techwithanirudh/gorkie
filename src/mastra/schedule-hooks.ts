import type { Mastra } from '@mastra/core/mastra';
import type { SchedulePrepareContext } from '@mastra/core/schedules';
import { z } from 'zod';
import { slack } from './chat/client';
import { banStatus } from './chat/moderation/gate';
import { isChannelMember } from './chat/send';
import { isUserAllowed } from './lib/allowed-users';
import { rawId } from './lib/ids';
import { limitRefusal } from './lib/limits';
import { logger } from './lib/logger';
import { slackUserIdSchema } from './types';

const requestContextSchema = z.object({
  channel: z.object({
    channelId: z.string().optional(),
    userId: slackUserIdSchema,
  }),
});

// Only `null` skips a fire; `undefined` fires it with the row's defaults.
export async function prepareScheduledFire({
  mastra,
  schedule,
}: SchedulePrepareContext<Mastra>): Promise<null | undefined> {
  const current = await mastra.schedules.get(schedule.id);
  if (!current) {
    return null;
  }
  // Before runAt, a single run was a date cron, which has no year: those rows
  // are deleted as they fire or they repeat next year on the same date.
  const legacyOneShot =
    Boolean(current.cron) &&
    (current.metadata?.kind === 'wait' || current.metadata?.kind === 'once');
  if (legacyOneShot) {
    await mastra.schedules.delete(schedule.id);
  }
  const oneShot = legacyOneShot || current.runAt !== undefined;
  const context = requestContextSchema.safeParse(
    'ifIdle' in current
      ? current.ifIdle?.streamOptions?.requestContext
      : undefined
  ).data?.channel;
  const creator =
    context?.userId ??
    slackUserIdSchema.safeParse(
      current.resourceId ? rawId(current.resourceId) : undefined
    ).data;
  if (!creator) {
    logger.warn('[schedules] skipped a schedule with no Slack creator', {
      scheduleId: schedule.id,
    });
    return null;
  }
  if ((await banStatus(creator)).status !== 'clear') {
    logger.info("[schedules] skipped a banned user's fire", {
      scheduleId: schedule.id,
      userId: creator,
    });
    return null;
  }
  if (
    !(await isUserAllowed(creator)) ||
    (await limitRefusal({ kind: 'tokens', userId: creator }))
  ) {
    logger.info('[schedules] skipped a fire for opt-in or usage', {
      scheduleId: schedule.id,
      userId: creator,
    });
    return null;
  }
  const channel = context?.channelId && rawId(context.channelId);
  if (!channel || channel.startsWith('D')) {
    return;
  }
  const member = await slack.webClient.conversations
    .info({ channel })
    .then(
      ({ channel: info }) =>
        !info?.is_private || isChannelMember({ channel, userId: creator })
    )
    .catch((error: unknown) => {
      logger.warn(
        oneShot
          ? '[schedules] could not check the channel, fired the one-shot anyway'
          : '[schedules] skipped a fire, could not check the channel',
        { error, scheduleId: schedule.id }
      );
      return oneShot ? true : undefined;
    });
  if (member === undefined) {
    return null;
  }
  if (!member) {
    logger.info('[schedules] skipped a fire, creator left the channel', {
      scheduleId: schedule.id,
      userId: creator,
    });
    return null;
  }
}
