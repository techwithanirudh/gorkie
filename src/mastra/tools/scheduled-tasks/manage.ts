import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { channelContext } from '../../lib/context';
import { input, output } from '../../types/tools/index';
import { ownsSchedule } from './queries';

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
    'Pause, resume, or permanently delete a scheduled task, repeating or one-off, that the person you are replying to created. Pausing keeps the task so it can be resumed later.',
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
    const { userId } = channelContext(context.requestContext);
    if (!(schedules && userId)) {
      throw new Error('A Slack user is required to manage a schedule.');
    }
    if (!(await ownsSchedule({ schedules, id, userId }))) {
      throw new Error(
        `Schedule ${id} was not found among the tasks this person created.`
      );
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
