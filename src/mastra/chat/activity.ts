import { setTimeout as sleep } from 'node:timers/promises';
import type { ToolDisplayFn } from '@mastra/core/channels';
import type {
  Adapter,
  PlanModel,
  PlanModelTask,
  SentMessage,
  Thread,
} from 'chat';
import { z } from 'zod';
import { backgroundTasks, activity as config } from '../config';
import { logger } from '../lib/logger';
import { formatDuration, sentenceCase } from '../lib/utils';
import {
  type ActivityOutcome,
  activityEndSchema,
  activityPlanSchema,
  activityTaskSchema,
  subagentStepPrefix,
} from '../types/progress';
import type { TurnFooter } from '../types/thread';
import { threadJobs } from '../workspace/jobs';
import { approvalCard } from './approval-card';
import { answerStream } from './card';
import { slack } from './client';
import { footerBlocks, postFooter } from './feedback';
import { getMastra } from './mastra-instance';
import { addAction, toolLabel } from './status';

const openAnswers = new Map<string, { footer?: TurnFooter }>();

export function attachFooter({
  footer,
  threadId,
}: {
  footer: TurnFooter;
  threadId: string;
}): boolean {
  const open = openAnswers.get(threadId);
  if (!open) {
    return false;
  }
  open.footer = footer;
  return true;
}

interface Step extends PlanModelTask {
  completedAt?: number;
  startedAt: number;
}

const taskChunkSchema = z.looseObject({
  type: z.string(),
  payload: z
    .looseObject({
      payload: z
        .looseObject({
          output: z
            .looseObject({
              type: z.string(),
              metadata: z.record(z.string(), z.unknown()).optional(),
              payload: z
                .looseObject({
                  args: z.unknown(),
                  title: z.string().optional(),
                  toolName: z.string(),
                })
                .optional(),
            })
            .optional(),
        })
        .optional(),
    })
    .optional(),
});

type TaskEnd = 'completed' | 'failed' | 'cancelled';

const isTaskEnd = (status: string): status is TaskEnd =>
  ['completed', 'failed', 'cancelled'].includes(status);

// Status is read directly too, because the stream can miss a cancel.
async function followTask({
  onChange,
  step,
}: {
  onChange: () => void;
  step: Step;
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
  while (!(isTaskEnd(status) || signal.aborted)) {
    // biome-ignore lint/performance/noAwaitInLoops: this polls until the task ends
    await sleep(config.taskPollMs);
    status = (await manager.getTask(task.id))?.status ?? 'failed';
  }
  controller.abort();
  const end: TaskEnd = isTaskEnd(status) ? status : 'failed';
  step.status = end === 'failed' ? 'error' : 'complete';
  step.completedAt = Date.now();
  onChange();
  return end;
}

async function showActivity({
  adapter,
  stream,
  thread,
}: {
  adapter: Adapter;
  stream: AsyncIterable<unknown>;
  thread: Thread;
}): Promise<void> {
  if (!(adapter.postObject && adapter.editObject)) {
    throw new Error('Activity display requires editable Plan support.');
  }
  const postObject = adapter.postObject.bind(adapter);
  const editObject = adapter.editObject.bind(adapter);
  const steps = new Map<string, Step>();
  let title = 'Working';
  let startedAt = Date.now();
  let completedAt: number | undefined;
  let outcome: ActivityOutcome | undefined;
  let messageId: string | undefined;
  let lastSent = '';
  let lastSentAt = 0;
  let updateTimer: ReturnType<typeof setTimeout> | undefined;
  let writes = Promise.resolve();
  interface Segment {
    done: boolean;
    queue: string[];
    sent: string;
    wake?: () => void;
  }
  const answer: { footer?: TurnFooter } = {};
  openAnswers.set(thread.id, answer);
  const posts: { segment: Segment; message: Promise<SentMessage> }[] = [];
  let segment: Segment | undefined;
  let segmentChars = 0;
  // A split inside a code block closes it here and reopens it in the next
  // message, or both halves render wrong.
  let openFence: string | undefined;
  async function* segmentText(open: Segment) {
    while (!open.done || open.queue.length > 0) {
      const next = open.queue.shift();
      if (next !== undefined) {
        open.sent += next;
        yield next;
        continue;
      }
      // biome-ignore lint/performance/noAwaitInLoops: text arrives in order and is yielded as it comes
      await new Promise<void>((resolve) => {
        open.wake = resolve;
      });
    }
  }
  const endSegment = () => {
    if (!segment) {
      return;
    }
    if (openFence) {
      segment.queue.push('\n```\n');
    }
    segment.done = true;
    segment.wake?.();
    segment = undefined;
    segmentChars = 0;
  };
  let heldOpener = '';
  const write = (text: string) => {
    if (!text) {
      return;
    }
    // Slack refuses a message that is only an empty code block (`no_text`),
    // so an opening fence waits for its first line.
    if (!openFence && /^\s*```[^`]*$/.test(text)) {
      heldOpener += text;
      return;
    }
    const chunk = heldOpener + text;
    heldOpener = '';
    if (segment) {
      segment.queue.push(chunk);
    } else {
      segment = { done: false, queue: [], sent: '' };
      posts.push({ segment, message: thread.post(segmentText(segment)) });
      segment.queue.push(openFence ? `${openFence}\n${chunk}` : chunk);
    }
    for (const line of chunk.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.startsWith('```')) {
        openFence = openFence ? undefined : trimmed;
      }
    }
    segmentChars += chunk.length;
    segment.wake?.();
    segment.wake = undefined;
  };
  const pushAnswer = (text: string) => {
    const lineEnd = text.indexOf('\n');
    if (segmentChars >= config.answerSplitChars && lineEnd !== -1) {
      write(text.slice(0, lineEnd + 1));
      endSegment();
      write(text.slice(lineEnd + 1));
      return;
    }
    if (segmentChars + text.length > config.maxMessageChars) {
      endSegment();
    }
    write(text);
  };
  let reply: ReturnType<typeof answerStream> | undefined;
  const hasDetails = () =>
    [...steps.values()].some(
      (step) => step.id.startsWith(subagentStepPrefix) || Boolean(step.details)
    );

  // Durations show only once something ends. A running count would need an edit
  // every few seconds per plan, and Slack refuses the bot past about 50 a minute.
  const withTime = (text: string, from: number, to: number | undefined) =>
    to === undefined
      ? sentenceCase(text)
      : `${sentenceCase(text)} · ${formatDuration(to - from)}`;
  const render = async () => {
    const model: PlanModel & { gorkieActivity: true } = {
      title: withTime(title, startedAt, completedAt),
      tasks: [...steps.values()].map((step) => {
        const details = typeof step.details === 'string' ? step.details : '';
        const lines = details
          ? details
              .split('\n')
              .filter((line) => line !== step.title)
              .map(sentenceCase)
              .reverse()
          : [];
        return {
          id: step.id,
          title: withTime(step.title, step.startedAt, step.completedAt),
          status: step.status,
          details:
            lines.length === 0 && step.status === 'complete' ? ['Done'] : lines,
        };
      }),
      gorkieActivity: true,
    };
    const signature = JSON.stringify(model);
    if (signature === lastSent) {
      return;
    }
    if (messageId) {
      await editObject(thread.id, messageId, 'plan', model);
    } else if (hasDetails()) {
      const posted = await postObject(thread.id, 'plan', model);
      messageId = posted.id;
    }
    lastSent = signature;
    lastSentAt = Date.now();
  };
  const enqueue = () => {
    writes = writes.then(render).catch((error: unknown) => {
      logger.warn('[activity] plan update failed', {
        error,
        threadId: thread.id,
      });
    });
    return writes;
  };
  const schedule = () => {
    if (updateTimer) {
      return;
    }
    updateTimer = setTimeout(
      () => {
        updateTimer = undefined;
        enqueue();
      },
      Math.max(0, lastSentAt + config.editIntervalMs - Date.now())
    );
  };
  const finish = () => {
    clearTimeout(updateTimer);
    updateTimer = undefined;
    completedAt = Date.now();
    return enqueue();
  };
  // Runs detached, because the turn has to end before the thread takes other
  // messages.
  const followJobs = (running: ReturnType<typeof threadJobs>) => {
    const outcomeTitle = title;
    title = 'Running in the background';
    completedAt = undefined;
    for (const job of running) {
      steps.set(`job-${job.handle.pid}`, {
        id: `job-${job.handle.pid}`,
        title: job.description,
        status: 'in_progress',
        details: `PID ${job.handle.pid}`,
        startedAt: job.startedAt,
      });
    }
    enqueue();
    let failed = false;
    Promise.all(
      running.map(async (job) => {
        const succeeded = await job.done;
        const step = steps.get(`job-${job.handle.pid}`);
        if (step) {
          step.status = succeeded ? 'complete' : 'error';
          step.details = succeeded ? 'Done' : 'Exited with an error';
          step.completedAt = Date.now();
        }
        failed ||= !succeeded;
        schedule();
      })
    ).finally(() => {
      // Slack shows a warning icon on the whole plan when any row failed, so
      // the title says so instead of reading as a clean finish.
      title = failed ? 'Background job failed' : outcomeTitle;
      return finish();
    });
  };
  const followDelegations = () => {
    const delegated = [...steps.values()].filter(({ id }) =>
      id.startsWith(subagentStepPrefix)
    );
    title = 'Working';
    completedAt = undefined;
    for (const step of delegated) {
      step.status = 'in_progress';
      step.completedAt = undefined;
    }
    enqueue();
    Promise.all(
      delegated.map((step) => followTask({ step, onChange: schedule }))
    )
      .then((ends) => {
        if (ends.includes('failed')) {
          title = 'Failed';
        } else {
          title = ends.includes('cancelled') ? 'Stopped' : 'Subagents finished';
        }
      })
      .catch((error: unknown) => {
        title = 'Failed';
        logger.warn('[activity] lost track of a background task', {
          error,
          threadId: thread.id,
        });
      })
      .finally(finish);
  };
  try {
    for await (const piece of stream) {
      if (typeof piece === 'string') {
        reply ??= answerStream({ onText: pushAnswer, thread });
        reply.push(piece);
        continue;
      }
      const ended = activityEndSchema.safeParse(piece);
      if (ended.success) {
        ({ outcome } = ended.data);
        continue;
      }
      // Mastra adds its own approval row and title, with the raw arguments as
      // the label; the progress processor already shows the approval step.
      // scripts/verify-mastra-patch.ts fails the build if the title changes.
      const plan = activityPlanSchema.safeParse(piece);
      if (plan.success && plan.data.title.startsWith('Requesting approval')) {
        continue;
      }
      if (plan.success) {
        ({ title } = plan.data);
        startedAt = plan.data.startedAt ?? startedAt;
        if (title === 'Completed') {
          completedAt ??= Date.now();
        }
        schedule();
        continue;
      }
      const parsed = activityTaskSchema.safeParse(piece);
      if (
        !(
          parsed.success &&
          /^(phase|subagent|job|working-model)-/.test(parsed.data.id)
        )
      ) {
        continue;
      }
      const task = parsed.data;
      const previous = steps.get(task.id);
      const now = Date.now();
      steps.set(task.id, {
        id: task.id,
        title: task.title,
        status: task.status,
        details: task.details ?? previous?.details ?? '',
        startedAt: task.startedAt ?? previous?.startedAt ?? now,
        completedAt:
          task.status === 'complete' || task.status === 'error'
            ? (previous?.completedAt ?? now)
            : undefined,
      });
      schedule();
    }
  } catch (error) {
    outcome = 'Failed';
    throw error;
  } finally {
    await reply?.end();
    endSegment();
    const sent = await Promise.all(
      posts.map(({ message, segment: posted }) =>
        message.then(
          ({ id }) => ({ id, markdown: posted.sent }),
          (error: unknown) => {
            logger.warn('[activity] answer post failed', {
              error,
              threadId: thread.id,
            });
          }
        )
      )
    );
    if (openAnswers.get(thread.id) === answer) {
      openAnswers.delete(thread.id);
    }
    const { footer } = answer;
    // A card posts after the text, so the footer goes under it instead.
    const last = reply?.hasCard() ? undefined : sent.at(-1);
    if (footer && last) {
      await slack
        .appendBlocks({
          blocks: footerBlocks(footer),
          markdown: last.markdown,
          messageId: last.id,
          threadId: thread.id,
        })
        .catch(async (error: unknown) => {
          logger.warn('[activity] could not add the footer to the answer', {
            error,
            threadId: thread.id,
          });
          await postFooter({ footer, threadId: thread.id });
        });
    } else if (footer) {
      await postFooter({ footer, threadId: thread.id });
    }
    clearTimeout(updateTimer);
    updateTimer = undefined;
    completedAt ??= Date.now();
    title = outcome ?? 'Stopped';
    // Slack draws a pending step with a spinner, which reads as still running.
    const endStatus: Record<string, PlanModelTask['status']> = {
      Stopped: 'error',
      Failed: 'error',
    };
    const unfinished = endStatus[title] ?? 'complete';
    for (const step of steps.values()) {
      if (step.status !== 'complete' && step.status !== 'error') {
        step.status = unfinished;
      }
      step.completedAt ??= completedAt;
    }
    const running =
      title === 'Stopped' || title === 'Failed' ? [] : threadJobs(thread.id);
    if (title === 'Handed off') {
      followDelegations();
    } else if (running.length > 0) {
      followJobs(running);
    } else {
      await enqueue();
    }
    if (messageId && (title === 'Skipped' || !hasDetails())) {
      await adapter
        .deleteMessage(thread.id, messageId)
        .catch((error: unknown) => {
          logger.warn('[activity] could not delete an empty plan', {
            error,
            threadId: thread.id,
          });
        });
    }
  }
}

export const toolDisplay = Object.assign(
  ((event) => {
    if (event.kind === 'approval') {
      return { kind: 'post', message: approvalCard(event) };
    }
    if (event.kind === 'approved' || event.kind === 'denied') {
      const verb = event.kind === 'approved' ? '✓ Approved' : '✗ Denied';
      return {
        kind: 'post',
        message: approvalCard({
          ...event,
          decision: event.byUser ? `${verb} by ${event.byUser}` : verb,
        }),
      };
    }
  }) satisfies ToolDisplayFn,
  { activity: showActivity }
);
