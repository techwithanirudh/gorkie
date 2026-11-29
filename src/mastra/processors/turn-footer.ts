import type {
  ProcessOutputResultArgs,
  ProcessOutputStreamArgs,
} from '@mastra/core/processors';
import { formatDuration, intervalToDuration } from 'date-fns';
import { attachFooter } from '../chat/activity';
import { slack } from '../chat/client';
import { wasStoppedByUser } from '../chat/commands/stop';
import { postFooter } from '../chat/feedback';
import { answeredTurns } from '../chat/state';
import { closeActivity } from '../chat/status';
import { channelContext } from '../lib/context';
import { logger } from '../lib/logger';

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
      typeof args.state.startTime === 'number' ? args.state.startTime : sentAt;
    // The message time also counts setup before the first chunk, but a message
    // that waited behind another turn would count the whole wait, so past a
    // minute the wait is reported on its own.
    const waited =
      sentAt !== undefined && runStart !== undefined ? runStart - sentAt : 0;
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
    const endedSilently = steps.some(
      (step) =>
        (step.pendingToolCalls?.length ?? 0) > 0 ||
        step.toolCalls.some(({ payload }) =>
          ['skip', 'wait', 'react'].includes(payload.toolName)
        )
    );
    const turnKey = `${threadId}:${messageId}`;
    if (
      !failed &&
      (args.state.replySent === true || endedSilently) &&
      answeredTurns.has(turnKey)
    ) {
      answeredTurns.set(turnKey, true);
    }
    if (args.state.replySent !== true) {
      // An errored turn already got channels' formatError message.
      const endedOnPurpose =
        failed ||
        endedSilently ||
        (await wasStoppedByUser({
          since: startTime ?? Date.now(),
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
            markdown:
              'Something went wrong and I stopped before answering. Mention me again to retry.',
          })
          .catch((error: unknown) =>
            logger.warn('[turn-footer] failed to post', { threadId, error })
          );
        await slack.startTyping(threadId, '');
      }
      return args.messages;
    }
    if (typeof startTime !== 'number') {
      return args.messages;
    }

    const elapsed = formatDuration(
      intervalToDuration({ start: startTime, end: Date.now() }),
      { format: ['hours', 'minutes', 'seconds'] }
    );
    const wait =
      waited > 60_000
        ? `, after waiting ${formatDuration(
            intervalToDuration({ start: 0, end: waited }),
            { format: ['hours', 'minutes'] }
          )}`
        : '';
    const footer = {
      text: `done in ${elapsed || 'under a second'}${wait}`,
      traceId: args.tracingContext?.currentSpan?.traceId,
    };
    // The open activity puts the footer on the last answer message once that
    // message is final, which is after this runs.
    if (!attachFooter({ footer, threadId })) {
      await postFooter({ footer, threadId });
    }
    // Mastra skips its own clear while a plan edit is in flight, and Slack
    // only clears a status on a new message, so a stale "is …" could stay.
    await slack.startTyping(threadId, '');
    return args.messages;
  },
};
