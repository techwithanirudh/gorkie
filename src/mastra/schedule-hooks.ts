import type { Mastra } from '@mastra/core/mastra';
import type { SchedulePrepareContext } from '@mastra/core/schedules';
import { z } from 'zod';
import { slack } from './chat/client';
import { banStatus } from './chat/moderation/gate';
import { isChannelMember } from './chat/send';
import { isUserAllowed } from './lib/allowed-users';
import { rawId } from './lib/ids';
import { overLimit } from './lib/limits';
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
  const oneShot =
    current?.metadata?.kind === 'wait' || current?.metadata?.kind === 'once';
  // A cron has no year, so a single run is deleted as it fires or it repeats
  // next year on the same date.
  if (oneShot) {
    await mastra.schedules.delete(schedule.id);
  }
  if (!current) {
    return null;
  }
  const context = requestContextSchema.safeParse(
    'ifIdle' in current
      ? current.ifIdle?.streamOptions?.requestContext
      : undefined
  ).data?.channel;
  // The person who set the task up, which the resource is not when it was
  // made in someone else's thread.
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
    (await overLimit({ kind: 'tokens', userId: creator }))
  ) {
    logger.info('[schedules] skipped a fire for opt-in or usage', {
      scheduleId: schedule.id,
      userId: creator,
    });
    return null;
  }
  // A task in a private channel reads it on every fire, so it stops once the
  // person who set it up is no longer in there.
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
      // A one-shot was already deleted above, so skipping it would lose it.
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
