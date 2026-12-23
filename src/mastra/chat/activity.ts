import type { ToolDisplayFn } from '@mastra/core/channels';
import type { Adapter, PlanModel, Thread } from 'chat';
import { activity as config } from '../config';
import { logger } from '../lib/logger';
import { formatDuration, sentenceCase } from '../lib/utils';
import {
  type ActivityOutcome,
  type ActivityStep,
  activityEndSchema,
  activityPlanSchema,
  activityTaskSchema,
  subagentStepPrefix,
} from '../types/progress';
import type { TurnFooter } from '../types/thread';
import { threadJobs } from '../workspace/jobs';
import { answerStream } from './answer';
import { approvalCard } from './approval-card';
import { slack } from './client';
import { footerBlocks, postFooter } from './feedback';
import { followTask } from './follow-task';
import { bystanderTurns, inFlightMessages, turnKey } from './state';

// Channels closes the activity on the last step-finish, so the answer has
// usually ended before turn-footer runs: the finished answer waits here for
// it. The open entry covers the other order.
const openAnswers = new Map<string, { footer?: TurnFooter }>();
const endedAnswers = new Map<string, { id: string; markdown: string }>();

async function appendFooter({
  answer,
  footer,
  threadId,
}: {
  answer: { id: string; markdown: string } | undefined;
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
  const open = openAnswers.get(threadId);
  if (open) {
    open.footer = footer;
    return;
  }
  const answer = endedAnswers.get(threadId);
  endedAnswers.delete(threadId);
  await appendFooter({ answer, footer, threadId });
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
  const steps = new Map<string, ActivityStep>();
  const openedAt = Date.now();
  let title = 'Working';
  let startedAt = Date.now();
  let completedAt: number | undefined;
  let outcome: ActivityOutcome | undefined;
  let messageId: string | undefined;
  let lastSent = '';
  let lastSentAt = 0;
  let updateTimer: ReturnType<typeof setTimeout> | undefined;
  let writes = Promise.resolve();
  const answer: { footer?: TurnFooter } = {};
  openAnswers.set(thread.id, answer);
  endedAnswers.delete(thread.id);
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
      : `${sentenceCase(text)} · ${formatDuration({ ms: to - from })}`;
  const render = async () => {
    const model: PlanModel & { gorkieActivity: true } = {
      title: withTime(title, startedAt, completedAt),
      // Slack caps a plan block at 50 tasks; the oldest drop off.
      tasks: [...steps.values()].slice(-50).map((step) => {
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
    const ends = new Set<string>();
    Promise.all(
      running.map(async (job) => {
        const end = await job.done;
        const step = steps.get(`job-${job.handle.pid}`);
        if (step) {
          step.status = end === 'complete' ? 'complete' : 'error';
          step.details = {
            complete: 'Done',
            failed: 'Exited with an error',
            stopped: 'Stopped',
          }[end];
          step.completedAt = Date.now();
        }
        ends.add(end);
        schedule();
      })
    ).finally(() => {
      // Slack shows a warning icon on the whole plan when any row failed, so
      // the title says so instead of reading as a clean finish.
      if (ends.has('failed')) {
        title = 'Background job failed';
      } else {
        title = ends.has('stopped') ? 'Stopped' : outcomeTitle;
      }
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
    Promise.allSettled(
      delegated.map((step) => followTask({ step, onChange: schedule }))
    ).then((results) => {
      const ends = results.map((result, index) => {
        if (result.status === 'fulfilled') {
          return result.value;
        }
        logger.warn('[activity] lost track of a background task', {
          error: result.reason,
          threadId: thread.id,
        });
        const step = delegated[index];
        if (step) {
          step.status = 'error';
          step.completedAt = Date.now();
        }
        return 'failed';
      });
      if (ends.includes('failed')) {
        title = 'Failed';
      } else {
        title = ends.includes('cancelled') ? 'Stopped' : 'Subagents finished';
      }
      return finish();
    });
  };
  try {
    for await (const piece of stream) {
      if (typeof piece === 'string') {
        reply ??= answerStream({ thread });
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
      // scripts/check-deps.ts fails the build if the title changes.
      const plan = activityPlanSchema.safeParse(piece);
      if (plan.success && plan.data.title.startsWith('Requesting approval')) {
        continue;
      }
      if (plan.success) {
        ({ title } = plan.data);
        startedAt = plan.data.startedAt ?? startedAt;
        schedule();
        continue;
      }
      const parsed = activityTaskSchema.safeParse(piece);
      if (!(parsed.success && /^(phase|subagent|job)-/.test(parsed.data.id))) {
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
  } finally {
    const last = await reply?.end();
    if (openAnswers.get(thread.id) === answer) {
      openAnswers.delete(thread.id);
    }
    const { footer } = answer;
    if (footer) {
      await appendFooter({ answer: last, footer, threadId: thread.id });
    } else if (last) {
      endedAnswers.set(thread.id, last);
    }
    clearTimeout(updateTimer);
    updateTimer = undefined;
    completedAt ??= Date.now();
    title = outcome ?? 'Stopped';
    const key = turnKey({
      messageId: inFlightMessages.get(thread.id),
      threadId: thread.id,
    });
    if (title === 'Completed' && !reply && bystanderTurns.has(key)) {
      title = 'Skipped';
    }
    // Slack draws a pending step with a spinner, which reads as still running.
    const failed = title === 'Stopped' || title === 'Failed';
    for (const step of steps.values()) {
      if (step.status !== 'complete' && step.status !== 'error') {
        step.status = failed ? 'error' : 'complete';
      }
      step.completedAt ??= completedAt;
    }
    // Only this turn's jobs: a job from an earlier turn already has its plan.
    const running = failed
      ? []
      : threadJobs(thread.id).filter((job) => job.startedAt >= openedAt);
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
