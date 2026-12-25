import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { input, output } from '../../types/tools/index';
import { ownedSchedule } from './queries';

export const manageScheduledTaskTool = createTool({
  id: 'manage_scheduled_task',
  transform: {
    display: {
      input: ({ input }) => ({
        summary: input?.action
          ? {
              pause: 'pausing a scheduled task',
              resume: 'resuming a scheduled task',
              delete: 'deleting a scheduled task',
            }[input.action]
          : 'managing a scheduled task',
      }),
    },
  },
  description:
    'Pause, resume, or permanently delete a scheduled task, repeating or one-off, in the current Slack conversation. Pausing keeps the task so it can be resumed later.',
  inputSchema: input({
    id: z.string().min(1).describe('Schedule ID.'),
    action: z.enum(['pause', 'resume', 'delete']),
  }),
  outputSchema: output({
    id: z.string(),
    action: z.enum(['pause', 'resume', 'delete']),
    schedule: z.unknown().optional(),
  }),
  execute: async ({ id, action }, context) => {
    const schedules = context.mastra?.schedules;
    const { resourceId } = context.agent ?? {};
    if (!(schedules && resourceId)) {
      throw new Error('A resourceId is required to manage a schedule.');
    }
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
