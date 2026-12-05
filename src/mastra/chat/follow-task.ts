import { setTimeout as sleep } from 'node:timers/promises';
import { backgroundTasks, activity as config } from '../config';
import { logger } from '../lib/logger';
import {
  type ActivityStep,
  subagentStepPrefix,
  type TaskEnd,
  taskChunkSchema,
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
      taskId: task.id,
    })) {
      const nested =
        taskChunkSchema.safeParse(value).data?.payload?.payload?.output;
      if (nested?.type === 'tool-call' && nested.payload) {
        subagentTools ??= Promise.resolve(
          getMastra()
            .getAgentById(task.toolName.replace(/^agent-/, ''))
            ?.listTools()
        ).catch(() => undefined);
        const action = await toolLabel({
          args: nested.payload.args,
          title: nested.payload.title,
          tool: (await subagentTools)?.[nested.payload.toolName],
          toolName: nested.payload.toolName,
        });
        if (action) {
          const details = typeof step.details === 'string' ? step.details : '';
          step.details = addAction({
            actions: details.split('\n').filter(Boolean),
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
      status = (await manager.getTask(task.id))?.status ?? 'failed';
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
