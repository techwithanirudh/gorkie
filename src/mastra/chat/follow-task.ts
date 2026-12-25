import { setTimeout as sleep } from 'node:timers/promises';
import { backgroundTasks, activity as config } from '../config';
import { logger } from '../lib/logger';
import {
  type ActivityStep,
  subagentCallSchema,
  subagentStepPrefix,
  type TaskEnd,
} from '../types/progress';
import { getMastra } from './instance';
import { addAction, toolLabel } from './status';

const isTaskEnd = (status: string): status is TaskEnd =>
  ['completed', 'failed', 'cancelled'].includes(status);

// Status is read directly too, because the stream can miss a cancel.
export async function followTask({
  onChange,
  step,
}: {
  onChange: () => void;
  step: ActivityStep;
}): Promise<TaskEnd> {
  const manager = getMastra().backgroundTaskManager;
  const toolCallId = step.id.slice(subagentStepPrefix.length);
  const { tasks } = (await manager?.listTasks({ toolCallId })) ?? { tasks: [] };
  const [task] = tasks;
  if (!(manager && task)) {
    // A launch that failed has no task, and its row already says so.
    if (step.status === 'error') {
      return 'failed';
    }
    step.status = 'complete';
    return 'completed';
  }
  const controller = new AbortController();
  const signal = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(backgroundTasks.untilIdleMaxIdleMs),
  ]);
  let subagentTools: Promise<Record<string, unknown> | undefined> | undefined;
  const watchActions = async () => {
    for await (const value of manager.stream({
      abortSignal: signal,
      includeExisting: true,
      // Without its resource the stream leaves out every event of the task.
      resourceId: task.resourceId,
      taskId: task.id,
    })) {
      const call = subagentCallSchema.safeParse(value).data;
      if (call) {
        subagentTools ??= Promise.resolve(
          getMastra()
            .getAgentById(task.toolName.replace(/^agent-/, ''))
            .listTools()
        ).catch(() => undefined);
        const action = await toolLabel({
          args: call.args,
          title: call.title,
          tool: (await subagentTools)?.[call.toolName],
          toolName: call.toolName,
        });
        if (action) {
          step.details = addAction({
            actions: step.details.split('\n').filter(Boolean),
            label: action,
          }).join('\n');
          onChange();
        }
      }
    }
  };
  watchActions().catch((error: unknown) => {
    logger.debug('[activity] task stream ended', { error, taskId: task.id });
  });
  let status: string = task.status;
  try {
    while (!(isTaskEnd(status) || signal.aborted)) {
      // biome-ignore lint/performance/noAwaitInLoops: this polls until the task ends
      await sleep(config.taskPollMs);
      try {
        status = (await manager.getTask(task.id))?.status ?? 'failed';
      } catch (error) {
        logger.warn(
          '[activity] could not read a background task, trying again',
          {
            error,
            taskId: task.id,
          }
        );
      }
    }
  } finally {
    controller.abort();
  }
  const end: TaskEnd = isTaskEnd(status) ? status : 'failed';
  step.status = end === 'failed' ? 'error' : 'complete';
  step.completedAt = Date.now();
  onChange();
  return end;
}
