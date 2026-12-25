import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { channelContext } from '../../lib/context';
import { input, output } from '../../types/tools/index';
import { schedulesOf } from './queries';

export const listScheduledTasksTool = createTool({
  id: 'list_scheduled_tasks',
  transform: {
    display: { input: () => ({ summary: 'checking scheduled tasks' }) },
  },
  description:
    'List the scheduled tasks, repeating and one-off, that the person you are replying to created, in any conversation.',
  inputSchema: input({}),
  outputSchema: output({ schedules: z.array(z.unknown()) }),
  execute: async (_input, context) => {
    const schedules = context.mastra?.schedules;
    const { userId } = channelContext(context.requestContext);
    if (!(schedules && userId)) {
      throw new Error('A Slack user is required to list schedules.');
    }
    return { schedules: await schedulesOf({ schedules, userId }) };
  },
});
