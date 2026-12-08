import { createTool } from '@mastra/core/tools';
import { computeNextFireAt, validateCron } from '@mastra/core/workflows';
import { z } from 'zod';
import { agent as agentConfig, scheduledTasks } from '../../config';
import { display } from '../../lib/tool';
import { ownedSchedule, scheduleScope, wakeOptions } from './queries';

const minMinutes = scheduledTasks.minInterval / 60_000;

function assertMinimumInterval({
  cron,
  timezone,
}: {
  cron: string;
  timezone?: string;
}): void {
  validateCron(cron, timezone);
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

const createScheduledTaskTool = createTool({
  id: 'create_scheduled_task',
  transform: display('scheduling a task'),
  description: `Create a schedule for the current Slack conversation: a cron expression with an optional IANA timezone for repeating work, or runAt for a single run at a set date and time. Minimum interval is ${minMinutes} minutes between fires, each run costs model credits: never request a faster cadence, refuse and offer the nearest ${minMinutes}-minute-or-slower option instead.`,
  inputSchema: z.strictObject({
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
      .describe(
        `Cron expression for when to run. Minimum interval: ${minMinutes} minutes between fires.`
      ),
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
  execute: async ({ task, cron, runAt, name, timezone }, context) => {
    const { resourceId, schedules, threadId } = scheduleScope(context);
    if (Boolean(cron) === Boolean(runAt)) {
      throw new Error('Set exactly one of cron (repeating) or runAt (once).');
    }
    if (runAt && Date.parse(runAt) <= Date.now()) {
      throw new Error(`${runAt} is in the past. Pick a future time.`);
    }
    if (cron) {
      assertMinimumInterval({ cron, timezone });
    }
    return {
      schedule: await schedules.create({
        ...wakeOptions(context.requestContext),
        ...(cron ? { cron } : { runAt: Date.parse(runAt ?? '') }),
        prompt: task,
        threadId,
        resourceId,
        ...(name ? { name } : {}),
        ...(timezone ? { timezone } : {}),
      }),
    };
  },
});

const listScheduledTasksTool = createTool({
  id: 'list_scheduled_tasks',
  transform: display('checking scheduled tasks'),
  description:
    'List the scheduled tasks, repeating and one-off, belonging to the current Slack conversation resource.',
  inputSchema: z.strictObject({}),
  execute: async (_input, context) => {
    const { resourceId, schedules } = scheduleScope(context);
    return {
      schedules: await schedules.list({ agentId: agentConfig.id, resourceId }),
    };
  },
});

const scheduleActions = {
  pause: 'pausing a scheduled task',
  resume: 'resuming a scheduled task',
  delete: 'deleting a scheduled task',
} as const;

const manageScheduledTaskTool = createTool({
  id: 'manage_scheduled_task',
  transform: display<{ action?: keyof typeof scheduleActions }>((input) =>
    input?.action ? scheduleActions[input.action] : 'managing a scheduled task'
  ),
  description:
    'Pause, resume, or permanently delete a recurring schedule in the current Slack conversation. Pausing keeps the schedule so it can be resumed later.',
  inputSchema: z.strictObject({
    id: z.string().min(1).describe('Schedule ID.'),
    action: z.enum(['pause', 'resume', 'delete']),
  }),
  execute: async ({ id, action }, context) => {
    const { resourceId, schedules } = scheduleScope(context);
    if (!(await ownedSchedule({ schedules, id, resourceId }))) {
      throw new Error(`Schedule ${id} was not found in this conversation.`);
    }
    if (action === 'delete') {
      await schedules.delete(id);
      return { id, action };
    }
    const schedule =
      action === 'pause'
        ? await schedules.pause(id)
        : await schedules.resume(id);
    return { id, action, schedule };
  },
});

export const scheduledTaskTools = {
  create_scheduled_task: createScheduledTaskTool,
  list_scheduled_tasks: listScheduledTasksTool,
  manage_scheduled_task: manageScheduledTaskTool,
};
