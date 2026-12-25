import type {
  ProcessOutputResultArgs,
  ProcessOutputStreamArgs,
} from '@mastra/core/processors';
import { attachFooter } from '../chat/activity';
import { slack } from '../chat/client';
import { wasStoppedByUser } from '../chat/commands/stop';
import { answeredTurns, stoppedBeforeAnswering, turnKey } from '../chat/state';
import { closeActivity } from '../chat/status';
import { channelContext } from '../lib/context';
import { logger } from '../lib/logger';
import { formatDuration } from '../lib/utils';
import { rejectedInput } from '../types';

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
    return args.part;
  },
  async processOutputResult(args: ProcessOutputResultArgs) {
    const { messageId, threadId } = channelContext(args.requestContext);
    const sentAt = messageId ? Number(messageId) * 1000 : undefined;
    const runStart =
      typeof args.state.startTime === 'number'
        ? args.state.startTime
        : (sentAt ?? Date.now());
    const waited = sentAt === undefined ? 0 : runStart - sentAt;
    const startTime =
      waited > 0 && waited <= 60_000 && sentAt !== undefined
        ? sentAt
        : runStart;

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
      steps.some((step) => (step.pendingToolCalls?.length ?? 0) > 0) ||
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
