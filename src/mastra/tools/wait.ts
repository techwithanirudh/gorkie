import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { agent as agentConfig } from '../config';
import { display } from '../lib/tool';
import { formatDuration } from '../lib/utils';
import { scheduleScope, wakeOptions } from './scheduled-tasks/queries';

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
  transform: display<{ seconds?: number }>(
    (input) =>
      `waiting ${formatDuration({ ms: (input?.seconds ?? 0) * 1000, verbose: true }) || 'a moment'}`
  ),
  execute: async ({ seconds, reason }, context) => {
    const { resourceId, schedules, threadId } = scheduleScope(context);
    const previous = await schedules.list({
      agentId: agentConfig.id,
      threadId,
    });
    await Promise.all(
      previous
        .filter(
          (task) =>
            task.metadata?.['kind'] === 'wait' && task.lastFireAt !== undefined
        )
        .map((task) => schedules.delete(task.id))
    );
    await schedules.create({
      ...wakeOptions(context.requestContext),
      runAt: Date.now() + seconds * 1000,
      prompt: `Your ${seconds}s wait is over (waiting for: ${reason}). Continue and respond in this same Slack conversation with the result.`,
      threadId,
      resourceId,
      tagName: 'wait-resume',
      metadata: { kind: 'wait' },
    });
    return { seconds };
  },
});
