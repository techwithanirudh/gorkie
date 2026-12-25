import type { Mastra } from '@mastra/core/mastra';
import type {
  ScheduleErrorContext,
  ScheduleFinishContext,
  SchedulePrepareContext,
  SchedulePrepareResult,
} from '@mastra/core/schedules';
import { slack } from './chat/client';
import { neutralizeBroadcasts } from './chat/message';
import { banStatus } from './chat/moderation/gate';
import { isChannelMember } from './chat/send';
import { agent as agentConfig, limitWindowHours } from './config';
import { isUserAllowed } from './lib/allowed-users';
import { channelContext } from './lib/context';
import { rawId } from './lib/ids';
import { limitRefusal } from './lib/limits';
import { logger } from './lib/logger';
import { scheduleCreator } from './tools/scheduled-tasks/queries';

const askAgain = 'Ask me again if you still want it.';

// A one-shot has no later fire, so one that cannot run says so in its thread.
async function tellHeldUp({
  problem,
  requestContext,
  task,
}: {
  problem: string;
  requestContext: Record<string, unknown> | undefined;
  task: unknown;
}): Promise<void> {
  const { threadId, userId } = channelContext(requestContext);
  if (!threadId) {
    return;
  }
  const what = neutralizeBroadcasts(String(task))
    .replace(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g, '$1')
    .slice(0, 200);
  await slack
    .postMessage(
      threadId,
      `${userId ? `<@${userId}> ` : ''}something you asked me to do later is due now, but ${problem}\n> ${what.replaceAll('\n', ' ')}`
    )
    .catch((error: unknown) => {
      logger.warn('[schedules] could not report a held up one-shot', {
        error,
        threadId,
      });
    });
}

// A fire waits for a run parked on an approval card, whoever the card is for.
export async function tellParkedFire({
  effective,
  mastra,
  outcome,
  schedule,
  trigger,
}: ScheduleFinishContext<Mastra>): Promise<void> {
  if (trigger.kind !== 'once' || outcome !== 'delivered') {
    return;
  }
  const { resourceId, threadId } = effective;
  if (!(resourceId && threadId)) {
    return;
  }
  const agent = mastra.getAgentById(agentConfig.id);
  const activeRunId = agent.getActiveThreadRunId({ resourceId, threadId });
  const { runs } = await agent.listSuspendedRuns({ threadId });
  if (runs.some(({ runId }) => runId === activeRunId)) {
    await tellHeldUp({
      problem:
        'it has to wait until the approval card in this thread is answered.',
      requestContext: effective.ifIdle?.streamOptions?.requestContext,
      task: schedule.name ?? schedule.prompt,
    });
  }
}

export async function tellFailedFire({
  effective,
  error,
  schedule,
  trigger,
}: ScheduleErrorContext<Mastra>): Promise<void> {
  logger.error('[schedules] a fire failed', { error, scheduleId: schedule.id });
  if (trigger.kind === 'once') {
    await tellHeldUp({
      problem: `something went wrong on my side. ${askAgain}`,
      requestContext: effective?.ifIdle?.streamOptions?.requestContext,
      task: schedule.name ?? schedule.prompt,
    });
  }
}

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
  const requestContext =
    'ifIdle' in current
      ? current.ifIdle?.streamOptions?.requestContext
      : undefined;
  const context = channelContext(requestContext);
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
    if (oneShot && status === 'lookup-failed') {
      await tellHeldUp({
        problem: `my database did not answer. ${askAgain}`,
        requestContext,
        task: schedule.name ?? schedule.prompt,
      });
    }
    return null;
  }
  const allowed = isUserAllowed(creator);
  if (!allowed || (await limitRefusal({ kind: 'tokens', userId: creator }))) {
    logger.info('[schedules] skipped a fire for opt-in or usage', {
      scheduleId: schedule.id,
      userId: creator,
    });
    if (oneShot && allowed) {
      await tellHeldUp({
        problem: `you've hit your ${limitWindowHours}-hour usage limit. ${askAgain}`,
        requestContext,
        task: schedule.name ?? schedule.prompt,
      });
    }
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
  // A plain reply in a thread notifies nobody for sure, and only this row knows
  // who is waiting for it.
  if (oneShot && 'prompt' in current) {
    return {
      ...fire,
      prompt: `${current.prompt}\n\n<@${creator}> asked for this and may not be watching the thread. Start the message that reports the outcome with <@${creator}> so they are notified, and report it even if it failed.`,
    };
  }
  return fire;
}
