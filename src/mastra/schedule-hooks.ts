import type { Mastra } from '@mastra/core/mastra';
import type {
  SchedulePrepareContext,
  SchedulePrepareResult,
} from '@mastra/core/schedules';
import { slack } from './chat/client';
import { banStatus } from './chat/moderation/gate';
import { isChannelMember } from './chat/send';
import { isUserAllowed } from './lib/allowed-users';
import { channelContext } from './lib/context';
import { rawId } from './lib/ids';
import { limitRefusal } from './lib/limits';
import { logger } from './lib/logger';
import { scheduleCreator } from './tools/scheduled-tasks/queries';

// `null` skips a fire, and an object is laid over the row's own settings.
export async function prepareScheduledFire({
  mastra,
  schedule,
}: SchedulePrepareContext<Mastra>): Promise<SchedulePrepareResult | null> {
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
  // A fire that is only saved starts no run, and a one-shot has no later one.
  const fire = {
    ifActive: { behavior: oneShot ? 'deliver' : 'persist' },
  } satisfies SchedulePrepareResult;
  const context = channelContext(
    'ifIdle' in current
      ? current.ifIdle?.streamOptions?.requestContext
      : undefined
  );
  const creator = scheduleCreator(current);
  if (!creator) {
    logger.warn('[schedules] skipped a schedule with no Slack creator', {
      scheduleId: schedule.id,
    });
    return null;
  }
  let { status } = await banStatus(creator);
  if (oneShot && status === 'lookup-failed') {
    // A one-shot has no later fire, so a single failed query must not drop it.
    ({ status } = await banStatus(creator));
  }
  if (status !== 'clear') {
    logger.info('[schedules] skipped a fire for moderation', {
      scheduleId: schedule.id,
      status,
      userId: creator,
    });
    return null;
  }
  if (
    !isUserAllowed(creator) ||
    (await limitRefusal({ kind: 'tokens', userId: creator }))
  ) {
    logger.info('[schedules] skipped a fire for opt-in or usage', {
      scheduleId: schedule.id,
      userId: creator,
    });
    return null;
  }
  const channel = context.channelId && rawId(context.channelId);
  if (!channel || channel.startsWith('D')) {
    return fire;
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
  return fire;
}
