import type {
  ProcessOutputResultArgs,
  ProcessOutputStreamArgs,
} from '@mastra/core/processors';
import { attachFooter } from '../chat/activity';
import { slack } from '../chat/client';
import { wasStoppedByUser } from '../chat/commands/stop';
import { stoppedBeforeAnswering, threadTurns } from '../chat/state';
import { closeActivity } from '../chat/status';
import { channelContext } from '../lib/context';
import { logger } from '../lib/logger';
import { formatDuration } from '../lib/utils';

// When the turn started for the person: the message's own time when the run
// picked it up within a minute, otherwise the run's start.
function timing({
  messageId,
  state,
}: {
  messageId: string | undefined;
  state: ProcessOutputResultArgs['state'];
}): { startTime: number | undefined; waited: number } {
  const sentAt = messageId ? Number(messageId) * 1000 : undefined;
  const runStart =
    typeof state['startTime'] === 'number' ? state['startTime'] : sentAt;
  if (sentAt === undefined || runStart === undefined) {
    return { startTime: runStart, waited: 0 };
  }
  const waited = runStart - sentAt;
  return {
    startTime: waited > 0 && waited <= 60_000 ? sentAt : runStart,
    waited,
  };
}

async function noReply({
  args,
  endedOnPurpose,
  startTime,
  threadId,
}: {
  args: ProcessOutputResultArgs;
  endedOnPurpose: boolean;
  startTime: number | undefined;
  threadId: string;
}): Promise<void> {
  // An errored turn already got channels' formatError message.
  if (
    endedOnPurpose ||
    (await wasStoppedByUser({ since: startTime ?? Date.now(), threadId }))
  ) {
    return;
  }
  logger.warn('[turn-footer] turn ended without a reply', {
    threadId,
    finishReason: args.result.finishReason,
    steps: args.result.steps.length,
  });
  await slack
    .postMessage(threadId, { markdown: stoppedBeforeAnswering })
    .catch((error: unknown) =>
      logger.warn('[turn-footer] failed to post', { threadId, error })
    );
  await slack.startTyping(threadId, '');
}

export const turnFooter = {
  id: 'turn-footer',
  name: 'Turn Footer',
  description:
    'Closes a turn with how long it took and a thumbs rating for the response.',
  processOutputStream(args: ProcessOutputStreamArgs) {
    args.state['startTime'] ??= Date.now();
    if (args.part.type === 'text-delta' && args.part.payload.text.trim()) {
      args.state['replySent'] = true;
    }
    return args.part;
  },
  async processOutputResult(args: ProcessOutputResultArgs) {
    const { messageId, threadId } = channelContext(args.requestContext);
    if (!threadId) {
      return args.messages;
    }
    const { finishReason, steps } = args.result;
    if (finishReason === 'aborted') {
      await closeActivity(args.requestContext);
    }
    const failed = finishReason === 'aborted' || finishReason === 'error';
    const endedSilently = steps.some(
      (step) =>
        (step.pendingToolCalls?.length ?? 0) > 0 ||
        step.toolCalls.some(({ payload }) =>
          ['skip', 'wait', 'react'].includes(payload.toolName)
        )
    );
    const replied = args.state['replySent'] === true;
    if (messageId && !failed && (replied || endedSilently)) {
      threadTurns.get(threadId)?.answered.add(messageId);
    }
    const { startTime, waited } = timing({ messageId, state: args.state });
    if (!replied) {
      await noReply({
        args,
        endedOnPurpose: failed || endedSilently,
        startTime,
        threadId,
      });
      return args.messages;
    }
    if (failed) {
      await slack.startTyping(threadId, '');
      return args.messages;
    }
    if (startTime === undefined) {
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
    await attachFooter({
      footer: {
        text: `done in ${elapsed || 'under a second'}${wait}`,
        traceId: args.tracingContext?.currentSpan?.traceId,
      },
      threadId,
    });
    // Mastra skips its own clear while a plan edit is in flight, and Slack
    // only clears a status on a new message, so a stale "is …" could stay.
    await slack.startTyping(threadId, '');
    return args.messages;
  },
};
