import { createTool } from '@mastra/core/tools';
import { computeNextFireAt } from '@mastra/core/workflows';
import { z } from 'zod';
import { agent as agentConfig, scheduledTasks } from '../../config';
import { channelContext } from '../../lib/context';
import { input, output } from '../../types/tools/index';

const minMinutes = scheduledTasks.minInterval / 60_000;

function assertMinimumInterval({
  cron,
  timezone,
}: {
  cron: string;
  timezone?: string;
}): void {
  let previous = computeNextFireAt(cron, { timezone });
  for (let i = 1; i < 5; i += 1) {
    let fire: number;
    try {
      fire = computeNextFireAt(cron, { timezone, after: previous });
    } catch {
      break;
    }
    const gap = fire - previous;
    if (gap < scheduledTasks.minInterval) {
      throw new Error(
        `That schedule fires every ${Math.round(gap / 60_000)} minutes. Minimum interval is ${minMinutes} minutes.`
      );
    }
    previous = fire;
  }
}

export const createScheduledTaskTool = createTool({
  id: 'create_scheduled_task',
  transform: { display: { input: () => ({ summary: 'scheduling a task' }) } },
  description: `Create a schedule for the current Slack conversation: a cron expression with an optional IANA timezone for repeating work, or runAt for a single run at a set date and time. Minimum interval is ${minMinutes} minutes between fires, each run costs model credits: never request a faster cadence, refuse and offer the nearest ${minMinutes}-minute-or-slower option instead.`,
  inputSchema: input({
    task: z.string().min(1).describe('Prompt to run on the schedule.'),
    runAt: z.iso
      .datetime({ offset: true })
      .optional()
      .describe(
        'For a single run: an ISO 8601 date-time with its UTC offset, such as 2026-12-01T09:00:00-05:00. Leave cron unset.'
      ),
    cron: z
      .string()
      .min(1)
      .optional()
      .describe('Cron expression for when to run.'),
    name: z
      .string()
      .min(1)
      .max(120)
      .optional()
      .describe('Short human-readable name for the schedule.'),
    timezone: z
      .string()
      .min(1)
      .optional()
      .describe('IANA timezone, such as America/New_York.'),
  }),
  outputSchema: output({ schedule: z.unknown() }),
  execute: async ({ task, cron, runAt, name, timezone }, context) => {
    const service = context.mastra?.schedules;
    const threadId = context.agent?.threadId;
    const resourceId = context.agent?.resourceId;
    if (!(threadId && resourceId)) {
      throw new Error('No current Slack thread/resource to schedule into.');
    }
    if (!service) {
      throw new Error('No Mastra schedule service is available.');
    }

    if (cron) {
      assertMinimumInterval({ cron, timezone });
    }

    return {
      schedule: await service.create({
        agentId: agentConfig.id,
        cron,
        runAt: runAt ? Date.parse(runAt) : undefined,
        prompt: task,
        threadId,
        resourceId,
        signalType: 'notification',
        // A persisted fire starts no run, and a single run has no later fire.
        ifActive: { behavior: runAt ? 'deliver' : 'persist' },
        ifIdle: {
          behavior: 'wake',
          streamOptions: {
            requestContext: {
              channel: {
                ...channelContext(context.requestContext),
                messageId: undefined,
                waitedMessageId: undefined,
              },
            },
          },
        },
        ...(name ? { name } : {}),
        ...(timezone ? { timezone } : {}),
      }),
    };
  },
});
