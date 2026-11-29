import { createTool } from '@mastra/core/tools';
import { formatDuration, intervalToDuration } from 'date-fns';
import { z } from 'zod';
import { agent as agentConfig } from '../config';
import { channelContext } from '../lib/context';
import { output } from '../types/tools/index';
import { isAgentSchedule } from './scheduled-tasks/queries';

export const waitTool = createTool({
  id: 'wait',
  description:
    'Pause the conversation and automatically resume it later, without blocking. Use for one-time delays, spaced polling, or giving a background job or external event time to progress. The activity card retains your reason and delay as Waiting. Call this last and stop; any text before it is posted as usual. For recurring work, use create_scheduled_task instead.',
  inputSchema: z.strictObject({
    seconds: z.number().int().min(1).describe('How many seconds to wait.'),
    reason: z
      .string()
      .min(1)
      .describe('What you are waiting for, and what to do once it resumes.'),
  }),
  outputSchema: output({ seconds: z.number() }),
  transform: {
    display: {
      input: ({ input }) => ({
        summary: `waiting ${formatDuration(intervalToDuration({ start: 0, end: (input?.seconds ?? 0) * 1000 })) || 'a moment'}`,
      }),
      output: ({ input, output }) => ({
        summary: `waiting ${output?.seconds ?? 0} seconds for ${input?.reason ?? 'the next check'}`,
      }),
    },
  },
  execute: async ({ seconds, reason }, context) => {
    const schedules = context.mastra?.schedules;
    if (!schedules) {
      throw new Error(
        'Could not resolve this conversation to a memory thread yet. Send another message and try again.'
      );
    }
    const threadId = context.agent?.threadId;
    const memoryResourceId = context.agent?.resourceId;
    if (!(threadId && memoryResourceId)) {
      throw new Error('No current Slack thread/resource to wait in.');
    }

    const previous = await schedules.list({
      agentId: agentConfig.id,
      threadId,
    });
    await Promise.all(
      previous
        .filter(
          (task) =>
            isAgentSchedule(task) &&
            task.metadata?.kind === 'wait' &&
            task.lastFireAt !== undefined
        )
        .map((task) => schedules.delete(task.id))
    );

    await schedules.create({
      agentId: agentConfig.id,
      runAt: Date.now() + seconds * 1000,
      prompt: `Your ${seconds}s wait is over (waiting for: ${reason}). Continue and respond in this same Slack conversation with the result.`,
      threadId,
      resourceId: memoryResourceId,
      signalType: 'notification',
      tagName: 'wait-resume',
      ifActive: { behavior: 'persist' },
      ifIdle: {
        behavior: 'wake',
        streamOptions: {
          requestContext: {
            channel: {
              ...channelContext(context.requestContext),
              messageId: undefined,
            },
          },
        },
      },
      metadata: { kind: 'wait' },
    });

    return {
      seconds,
    };
  },
});
