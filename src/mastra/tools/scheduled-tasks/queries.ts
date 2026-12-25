import type {
  AgentSchedule,
  AnySchedule,
  Schedules,
} from '@mastra/core/schedules';
import { agent as agentConfig } from '../../config';
import { channelContext } from '../../lib/context';
import { rawId } from '../../lib/ids';
import { slackUserIdSchema } from '../../types';

export function isAgentSchedule(
  schedule: AnySchedule
): schedule is AgentSchedule {
  return schedule.agentId !== undefined;
}

// `resourceId` is whoever started the Slack thread, which Mastra needs to find
// the conversation, so it names the creator only when no context was stored.
export function scheduleCreator(schedule: AnySchedule): string | undefined {
  const { userId } = channelContext(
    'ifIdle' in schedule
      ? schedule.ifIdle?.streamOptions?.requestContext
      : undefined
  );
  return (
    slackUserIdSchema.safeParse(userId).data ??
    slackUserIdSchema.safeParse(
      schedule.resourceId ? rawId(schedule.resourceId) : undefined
    ).data
  );
}

export async function schedulesOf({
  schedules,
  userId,
}: {
  schedules: Schedules;
  userId: string;
}): Promise<AgentSchedule[]> {
  const listed = await schedules.list({ agentId: agentConfig.id });
  return listed
    .filter(isAgentSchedule)
    .filter((schedule) => scheduleCreator(schedule) === userId);
}

export async function ownsSchedule({
  schedules,
  id,
  userId,
}: {
  schedules: Schedules;
  id: string;
  userId: string;
}): Promise<boolean> {
  const schedule = await schedules.get(id);
  return (
    schedule?.agentId === agentConfig.id && scheduleCreator(schedule) === userId
  );
}
