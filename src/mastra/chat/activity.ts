import type { ToolDisplayFn } from '@mastra/core/channels';
import type { Adapter, PlanModel, PlanModelTask, Thread } from 'chat';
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
    // Settled, not all: one follower that throws must not end the plan while
    // the others are still polling and editing it.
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
      // scripts/verify-mastra-patch.ts fails the build if the title changes.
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
