import type { RequestContext } from '@mastra/core/request-context';
import type {
  AgentSchedule,
  AnySchedule,
  Schedules,
} from '@mastra/core/schedules';
import type { ToolExecutionContext } from '@mastra/core/tools';
import { agent as agentConfig } from '../../config';
import { channelContext } from '../../lib/context';

export function isAgentSchedule(
  schedule: AnySchedule
): schedule is AgentSchedule {
  return schedule.agentId !== undefined;
}

export async function ownedSchedule({
  schedules,
  id,
  resourceId,
}: {
  schedules: Schedules;
  id: string;
  resourceId: string;
}): Promise<AgentSchedule | undefined> {
  const schedule = await schedules.get(id);
  if (
    !(schedule && isAgentSchedule(schedule)) ||
    schedule.agentId !== agentConfig.id ||
    schedule.resourceId !== resourceId
  ) {
    return;
  }
  return schedule;
}

export function scheduleScope(context: ToolExecutionContext): {
  resourceId: string;
  schedules: Schedules;
  threadId: string;
} {
  const schedules = context.mastra?.schedules;
  const { resourceId, threadId } = context.agent ?? {};
  if (!(schedules && resourceId && threadId)) {
    throw new Error('No current Slack thread/resource to schedule into.');
  }
  return { resourceId, schedules, threadId };
}

// A fire wakes the thread as a notification. It carries the Slack context it
// was created in, minus the message, which the wake has none of.
export function wakeOptions(requestContext: RequestContext | undefined) {
  return {
    agentId: agentConfig.id,
    signalType: 'notification',
    ifActive: { behavior: 'persist' },
    ifIdle: {
      behavior: 'wake',
      streamOptions: {
        requestContext: {
          channel: { ...channelContext(requestContext), messageId: undefined },
        },
      },
    },
  } as const;
}
