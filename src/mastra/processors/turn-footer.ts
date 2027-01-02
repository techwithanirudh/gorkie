import type {
  ProcessInputStepArgs,
  ProcessOutputResultArgs,
  ProcessOutputStepArgs,
  ProcessOutputStreamArgs,
} from '@mastra/core/processors';
import { attachFooter } from '../chat/activity';
import { slack } from '../chat/client';
import { wasStoppedByUser } from '../chat/commands/stop';
import { answeredTurns, stoppedBeforeAnswering, turnKey } from '../chat/state';
import { closeActivity } from '../chat/status';
import { agent as config } from '../config';
import { channelContext } from '../lib/context';
import { logger } from '../lib/logger';
import { formatDuration } from '../lib/utils';
import { emptyAnswerPrompt } from '../prompts/processors';
import { type MastraStopCondition, rejectedInput } from '../types';

function turnTimes({
  requestContext,
  state,
}: Pick<ProcessOutputResultArgs, 'requestContext' | 'state'>): {
  startTime: number;
  waited: number;
} {
  const { messageId } = channelContext(requestContext);
  const sentAt = messageId ? Number(messageId) * 1000 : undefined;
  const runStart =
    typeof state.startTime === 'number'
      ? state.startTime
      : (sentAt ?? Date.now());
  const waited = sentAt === undefined ? 0 : runStart - sentAt;
  const startTime =
    waited > 0 && waited <= 60_000 && sentAt !== undefined ? sentAt : runStart;
  return { startTime, waited };
}

// The second try is the turn's last step even when the model answers it with a
// tool call, which finds no tool. Only processOutputStep below leaves a step
// marked retry; a model call repeated after an error leaves none.
export const triedAgain: MastraStopCondition = ({ steps }) =>
  steps.at(-2)?.finishReason === 'retry';

// Also an input processor, placed last so nothing turns the tools back on for
// the step that asks again.
export const turnFooter = {
  id: 'turn-footer',
  name: 'Turn Footer',
  description:
    'Closes a turn with how long it took and a thumbs rating for the response.',
  processOutputStream(args: ProcessOutputStreamArgs) {
    args.state.startTime ??= Date.now();
    if (args.part.type === 'text-delta' && args.part.payload.text.trim()) {
      args.state.replySent = true;
    }
    return Promise.resolve(args.part);
  },
  processInputStep({ state }: ProcessInputStepArgs) {
    if (state.askedAgain !== true || state.toolsOff === true) {
      return;
    }
    state.toolsOff = true;
    // No tools at all: the work is done, and a repeated call could post twice.
    return { toolChoice: 'none' as const, activeTools: [] };
  },
  // The model sometimes stops with neither text nor a tool call. It is asked
  // once more, in the same turn, before the person is told something broke.
  async processOutputStep(args: ProcessOutputStepArgs) {
    const { finishReason, retryCount, state, steps, text, toolCalls } = args;
    const { threadId } = channelContext(args.requestContext);
    // A skip or wait that worked has already ended the run, so of the quiet
    // endings only a reaction gets this far.
    const lastCalls = steps.filter((step) => step.toolCalls?.length > 0).at(-1);
    if (
      !threadId ||
      toolCalls?.length ||
      text?.trim() ||
      state.replySent === true ||
      state.askedAgain === true ||
      // Mastra turns a retry past its limit into a failed run.
      retryCount >= config.maxProcessorRetries ||
      // A model call that failed has no finish reason here.
      !finishReason ||
      finishReason === 'aborted' ||
      finishReason === 'error' ||
      lastCalls?.toolCalls.some(({ toolName }) => toolName === 'react') ||
      (await wasStoppedByUser({ since: turnTimes(args).startTime, threadId }))
    ) {
      return args.messages;
    }
    state.askedAgain = true;
    logger.warn('[turn-footer] empty answer, asking once more', {
      threadId,
      finishReason,
      steps: steps.length,
    });
    return args.abort(emptyAnswerPrompt, { retry: true });
  },
  async processOutputResult(args: ProcessOutputResultArgs) {
    const { messageId, threadId } = channelContext(args.requestContext);
    const { startTime, waited } = turnTimes(args);

    if (!threadId) {
      return args.messages;
    }
    if (args.result.finishReason === 'aborted') {
      await closeActivity(args.requestContext);
    }
    const { steps } = args.result;
    const failed =
      args.result.finishReason === 'aborted' ||
      args.result.finishReason === 'error';
    // Only the last tool calls can explain a silent ending: a reaction followed
    // by real work still owes an answer, and so does a skip or wait that failed.
    const last = steps.filter(({ toolCalls }) => toolCalls.length > 0).at(-1);
    const endedSilently =
      last?.toolCalls.some(({ payload }) => payload.toolName === 'react') ||
      last?.toolResults.some(
        ({ payload }) =>
          ['skip', 'wait'].includes(payload.toolName) &&
          !rejectedInput.safeParse(payload.result).success
      );
    const key = turnKey({ messageId, threadId });
    if (
      !failed &&
      (args.state.replySent === true || endedSilently) &&
      answeredTurns.has(key)
    ) {
      answeredTurns.set(key, true);
    }
    if (args.state.replySent !== true) {
      // An errored turn already got channels' formatError message.
      const endedOnPurpose =
        failed ||
        endedSilently ||
        (await wasStoppedByUser({
          since: startTime,
          threadId,
        }));
      if (!endedOnPurpose) {
        logger.warn('[turn-footer] turn ended without a reply', {
          threadId,
          finishReason: args.result.finishReason,
          steps: steps.length,
        });
        await slack
          .postMessage(threadId, {
            markdown: stoppedBeforeAnswering,
          })
          .catch((error: unknown) =>
            logger.warn('[turn-footer] failed to post', { threadId, error })
          );
        await slack.startTyping(threadId, '');
      }
      return args.messages;
    }
    if (failed) {
      await slack.startTyping(threadId, '');
      return args.messages;
    }

    const elapsed = formatDuration({
      ms: Date.now() - startTime,
      verbose: true,
    });
    const wait =
      waited > 60_000
        ? `, after waiting ${formatDuration({
            ms: Math.floor(waited / 60_000) * 60_000,
            verbose: true,
          })}`
        : '';
    const footer = {
      text: `done in ${elapsed || 'under a second'}${wait}`,
      traceId: args.tracingContext?.currentSpan?.traceId,
    };
    await attachFooter({ footer, threadId });
    // Mastra skips its own clear while a plan edit is in flight, and Slack
    // only clears a status on a new message, so a stale "is …" could stay.
    await slack.startTyping(threadId, '');
    return args.messages;
  },
};
