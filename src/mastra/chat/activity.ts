import { setTimeout as sleep } from 'node:timers/promises';
import type { ToolDisplayFn } from '@mastra/core/channels';
import type { Adapter, PlanModel, Thread } from 'chat';
import { z } from 'zod';
import { backgroundTasks, activity as config } from '../config';
import { logger } from '../lib/logger';
import { formatDuration, sentenceCase } from '../lib/utils';
import type { Job } from '../types/jobs';
import {
  type ActivityOutcome,
  activityPieceSchema,
  subagentStepPrefix,
} from '../types/progress';
import type { TurnFooter } from '../types/thread';
import { threadJobs } from '../workspace/jobs';
import { answerStream } from './answer';
import { approvalCard } from './approval-card';
import { slack } from './client';
import { footerBlocks, postFooter } from './feedback';
import { getMastra } from './instance';
import { addAction, toolLabel } from './status';

type ActivityStep = {
  details: string;
  id: string;
  startedAt: number;
  title: string;
} & (
  | { status: 'pending' | 'in_progress' }
  // A subagent whose task cannot be found ends without a known time.
  | { status: 'complete' | 'error'; completedAt: number | undefined }
);

interface Answer {
  id: string;
  markdown: string;
}

type AnswerSlot =
  | { state: 'open'; footer?: TurnFooter }
  | { state: 'ended'; answer: Answer };

// Channels closes the activity on the last step-finish, so the answer has
// usually ended before turn-footer runs: the finished answer waits here for
// it. An open slot covers the other order.
const answers = new Map<string, AnswerSlot>();

async function appendFooter({
  answer,
  footer,
  threadId,
}: {
  answer: Answer | undefined;
  footer: TurnFooter;
  threadId: string;
}): Promise<void> {
  if (!answer) {
    await postFooter({ footer, threadId });
    return;
  }
  await slack
    .appendBlocks({
      blocks: footerBlocks(footer),
      markdown: answer.markdown,
      messageId: answer.id,
      threadId,
    })
    .catch(async (error: unknown) => {
      logger.warn('[activity] could not add the footer to the answer', {
        error,
        threadId,
      });
      await postFooter({ footer, threadId });
    });
}

export async function attachFooter({
  footer,
  threadId,
}: {
  footer: TurnFooter;
  threadId: string;
}): Promise<void> {
  const slot = answers.get(threadId);
  if (slot?.state === 'open') {
    slot.footer = footer;
    return;
  }
  answers.delete(threadId);
  await appendFooter({ answer: slot?.answer, footer, threadId });
}

const endedAt = (step: ActivityStep) =>
  step.status === 'complete' || step.status === 'error'
    ? step.completedAt
    : undefined;

// Durations show only once something ends. A running count would need an edit
// every few seconds per plan, and Slack refuses the bot past about 50 a minute.
const timed = ({
  from,
  text,
  to,
}: {
  from: number;
  text: string;
  to?: number;
}) =>
  to === undefined
    ? sentenceCase(text)
    : `${sentenceCase(text)} · ${formatDuration({ ms: to - from })}`;

const taskEndSchema = z.enum(['completed', 'failed', 'cancelled']);

const taskChunkSchema = z.looseObject({
  payload: z
    .looseObject({
      payload: z
        .looseObject({
          output: z
            .looseObject({
              type: z.string(),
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

type FollowEnd = 'done' | 'failed' | 'stopped';

class ActivityPlan {
  readonly openedAt = Date.now();
  readonly steps = new Map<string, ActivityStep>();
  completedAt: number | undefined;
  outcome: ActivityOutcome | undefined;
  startedAt = Date.now();
  title = 'Working';
  readonly #adapter: Adapter;
  readonly #edit: NonNullable<Adapter['editObject']>;
  #lastSent = '';
  #lastSentAt = 0;
  #messageId: string | undefined;
  readonly #post: NonNullable<Adapter['postObject']>;
  readonly threadId: string;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #writes = Promise.resolve();

  constructor({ adapter, threadId }: { adapter: Adapter; threadId: string }) {
    if (!(adapter.postObject && adapter.editObject)) {
      throw new Error('Activity display requires editable Plan support.');
    }
    this.#adapter = adapter;
    this.#post = adapter.postObject.bind(adapter);
    this.#edit = adapter.editObject.bind(adapter);
    this.threadId = threadId;
  }

  hasDetails(): boolean {
    return [...this.steps.values()].some(
      (step) => step.id.startsWith(subagentStepPrefix) || Boolean(step.details)
    );
  }

  async #render(): Promise<void> {
    const model: PlanModel & { gorkieActivity: true } = {
      title: timed({
        from: this.startedAt,
        text: this.title,
        to: this.completedAt,
      }),
      // Slack caps a plan block at 50 tasks; the oldest drop off.
      tasks: [...this.steps.values()].slice(-50).map((step) => {
        const lines = step.details
          ? step.details
              .split('\n')
              .filter((line) => line !== step.title)
              .map(sentenceCase)
              .reverse()
          : [];
        return {
          id: step.id,
          title: timed({
            from: step.startedAt,
            text: step.title,
            to: endedAt(step),
          }),
          status: step.status,
          details:
            lines.length === 0 && step.status === 'complete' ? ['Done'] : lines,
        };
      }),
      gorkieActivity: true,
    };
    const signature = JSON.stringify(model);
    if (signature === this.#lastSent) {
      return;
    }
    if (this.#messageId) {
      await this.#edit(this.threadId, this.#messageId, 'plan', model);
    } else if (this.hasDetails()) {
      this.#messageId = (await this.#post(this.threadId, 'plan', model)).id;
    }
    this.#lastSent = signature;
    this.#lastSentAt = Date.now();
  }

  enqueue(): Promise<void> {
    this.#writes = this.#writes
      .then(() => this.#render())
      .catch((error: unknown) => {
        logger.warn('[activity] plan update failed', {
          error,
          threadId: this.threadId,
        });
      });
    return this.#writes;
  }

  schedule(): void {
    if (this.#timer) {
      return;
    }
    this.#timer = setTimeout(
      () => {
        this.#timer = undefined;
        this.enqueue().catch(() => undefined);
      },
      Math.max(0, this.#lastSentAt + config.editIntervalMs - Date.now())
    );
  }

  finish(title: string): Promise<void> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.title = title;
    this.completedAt = Date.now();
    return this.enqueue();
  }

  end({ id, status }: { id: string; status: 'complete' | 'error' }): void {
    const step = this.steps.get(id);
    if (step) {
      this.steps.set(id, { ...step, status, completedAt: Date.now() });
    }
  }

  apply(value: unknown): void {
    const piece = activityPieceSchema.safeParse(value).data;
    if (piece?.type === 'activity_end') {
      this.outcome = piece.outcome;
    } else if (piece?.type === 'plan_update') {
      // Mastra adds its own approval row and title, with the raw arguments as
      // the label; the progress processor already shows the approval step.
      // scripts/check-deps.ts fails the build if the title changes.
      if (piece.title.startsWith('Requesting approval')) {
        return;
      }
      this.title = piece.title;
      this.startedAt = piece.startedAt ?? this.startedAt;
      this.schedule();
    } else if (
      piece?.type === 'task_update' &&
      /^(phase|subagent|job)-/.test(piece.id)
    ) {
      const previous = this.steps.get(piece.id);
      const now = Date.now();
      const step = {
        id: piece.id,
        title: piece.title,
        details: piece.details ?? previous?.details ?? '',
        startedAt: piece.startedAt ?? previous?.startedAt ?? now,
      };
      this.steps.set(
        piece.id,
        piece.status === 'complete' || piece.status === 'error'
          ? {
              ...step,
              status: piece.status,
              completedAt: (previous && endedAt(previous)) ?? now,
            }
          : { ...step, status: piece.status }
      );
      this.schedule();
    }
  }

  // Closes every open row: Slack draws a pending step with a spinner, which
  // reads as still running.
  close(status: 'complete' | 'error'): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const now = Date.now();
    this.completedAt ??= now;
    for (const step of this.steps.values()) {
      this.steps.set(
        step.id,
        step.status === 'complete' || step.status === 'error'
          ? { ...step, completedAt: step.completedAt ?? now }
          : { ...step, status, completedAt: now }
      );
    }
  }

  async discardIfEmpty(): Promise<void> {
    if (!this.#messageId || (this.title !== 'Skipped' && this.hasDetails())) {
      return;
    }
    await this.#adapter
      .deleteMessage(this.threadId, this.#messageId)
      .catch((error: unknown) => {
        logger.warn('[activity] could not delete an empty plan', {
          error,
          threadId: this.threadId,
        });
      });
  }

  // Runs detached, because the turn has to end before the thread takes other
  // messages.
  follow({
    ends,
    title,
    titles,
  }: {
    ends: () => Promise<FollowEnd>[];
    title: string;
    titles: Record<FollowEnd, string>;
  }): void {
    this.title = title;
    this.completedAt = undefined;
    this.enqueue().catch(() => undefined);
    Promise.all(ends())
      .then((all) => {
        // Slack shows a warning icon on the whole plan when any row failed,
        // so the title says so instead of reading as a clean finish.
        const end =
          (['failed', 'stopped'] as const).find((e) => all.includes(e)) ??
          'done';
        return this.finish(titles[end]);
      })
      .catch(() => undefined);
  }

  // Status is read directly too, because the stream can miss a cancel.
  async followTask(step: ActivityStep): Promise<FollowEnd> {
    const manager = getMastra().backgroundTaskManager;
    const { tasks } = (await manager?.listTasks({
      toolCallId: step.id.slice(subagentStepPrefix.length),
    })) ?? { tasks: [] };
    const [task] = tasks;
    if (!(manager && task)) {
      this.steps.set(step.id, {
        ...step,
        status: 'complete',
        completedAt: undefined,
      });
      return 'done';
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(backgroundTasks.untilIdleMaxIdleMs),
    ]);
    this.#watchActions({
      stream: manager.stream({
        abortSignal: signal,
        includeExisting: true,
        taskId: task.id,
      }),
      stepId: step.id,
      toolName: task.toolName,
    }).catch((error: unknown) => {
      logger.debug('[activity] task stream ended', { error, taskId: task.id });
    });
    let status = taskEndSchema.safeParse(task.status).data;
    try {
      while (!(status || signal.aborted)) {
        // biome-ignore lint/performance/noAwaitInLoops: this polls until the task ends
        await sleep(5000);
        status = taskEndSchema.safeParse(
          (await manager.getTask(task.id))?.status ?? 'failed'
        ).data;
      }
    } finally {
      controller.abort();
    }
    this.end({
      id: step.id,
      status:
        status === undefined || status === 'failed' ? 'error' : 'complete',
    });
    this.schedule();
    if (status === 'cancelled') {
      return 'stopped';
    }
    return status === 'completed' ? 'done' : 'failed';
  }

  async #watchActions({
    stepId,
    stream,
    toolName,
  }: {
    stepId: string;
    stream: AsyncIterable<unknown>;
    toolName: string;
  }): Promise<void> {
    let subagentTools: Promise<Record<string, unknown> | undefined> | undefined;
    for await (const value of stream) {
      const call =
        taskChunkSchema.safeParse(value).data?.payload?.payload?.output;
      if (!(call?.type === 'tool-call' && call.payload)) {
        continue;
      }
      subagentTools ??= Promise.resolve(
        getMastra()
          .getAgentById(toolName.replace(/^agent-/, ''))
          ?.listTools()
      ).catch(() => undefined);
      const action = await toolLabel({
        args: call.payload.args,
        title: call.payload.title,
        tool: (await subagentTools)?.[call.payload.toolName],
        toolName: call.payload.toolName,
      });
      const step = this.steps.get(stepId);
      if (action && step) {
        step.details = addAction({
          actions: step.details.split('\n').filter(Boolean),
          label: action,
        }).join('\n');
        this.schedule();
      }
    }
  }
}

function followJobs({ jobs, plan }: { jobs: Job[]; plan: ActivityPlan }): void {
  for (const job of jobs) {
    plan.steps.set(`job-${job.handle.pid}`, {
      id: `job-${job.handle.pid}`,
      title: job.description,
      status: 'in_progress',
      details: `PID ${job.handle.pid}`,
      startedAt: job.startedAt,
    });
  }
  plan.follow({
    ends: () =>
      jobs.map(async (job) => {
        const end = await job.done;
        plan.end({
          id: `job-${job.handle.pid}`,
          status: end === 'complete' ? 'complete' : 'error',
        });
        const step = plan.steps.get(`job-${job.handle.pid}`);
        if (step) {
          step.details = {
            complete: 'Done',
            failed: 'Exited with an error',
            stopped: 'Stopped',
          }[end];
        }
        plan.schedule();
        return end === 'complete' ? 'done' : end;
      }),
    title: 'Running in the background',
    titles: {
      done: plan.title,
      failed: 'Background job failed',
      stopped: 'Stopped',
    },
  });
}

function followDelegations(plan: ActivityPlan): void {
  const delegated = [...plan.steps.values()].filter(({ id }) =>
    id.startsWith(subagentStepPrefix)
  );
  for (const step of delegated) {
    plan.steps.set(step.id, { ...step, status: 'in_progress' });
  }
  plan.follow({
    ends: () =>
      delegated.map((step) =>
        plan.followTask(step).catch((error: unknown) => {
          logger.warn('[activity] lost track of a background task', {
            error,
            threadId: plan.threadId,
          });
          plan.end({ id: step.id, status: 'error' });
          return 'failed' as const;
        })
      ),
    title: 'Working',
    titles: {
      done: 'Subagents finished',
      failed: 'Failed',
      stopped: 'Stopped',
    },
  });
}

async function endTurn({
  plan,
  threadId,
}: {
  plan: ActivityPlan;
  threadId: string;
}): Promise<void> {
  const title = plan.outcome ?? 'Stopped';
  const failed = title === 'Stopped' || title === 'Failed';
  plan.close(failed ? 'error' : 'complete');
  plan.title = title;
  // Only this turn's jobs: a job from an earlier turn already has its plan.
  const jobs = failed
    ? []
    : threadJobs(threadId).filter((job) => job.startedAt >= plan.openedAt);
  if (title === 'Handed off') {
    followDelegations(plan);
  } else if (jobs.length > 0) {
    followJobs({ jobs, plan });
  } else {
    await plan.finish(title);
  }
  await plan.discardIfEmpty();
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
  const plan = new ActivityPlan({ adapter, threadId: thread.id });
  const slot: AnswerSlot & { state: 'open' } = { state: 'open' };
  answers.set(thread.id, slot);
  let reply: ReturnType<typeof answerStream> | undefined;
  try {
    for await (const piece of stream) {
      if (typeof piece === 'string') {
        reply ??= answerStream({ thread });
        reply.push(piece);
      } else {
        plan.apply(piece);
      }
    }
  } finally {
    const last = await reply?.end();
    if (answers.get(thread.id) === slot) {
      answers.delete(thread.id);
    }
    if (slot.footer) {
      await appendFooter({
        answer: last,
        footer: slot.footer,
        threadId: thread.id,
      });
    } else if (last && answers.get(thread.id)?.state !== 'open') {
      answers.set(thread.id, { state: 'ended', answer: last });
    }
    await endTurn({ plan, threadId: thread.id });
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
