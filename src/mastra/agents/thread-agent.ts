import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type {
  AgentMessageInput,
  AgentSignal,
  QueueAgentSignalOptions,
  SendAgentSignalOptions,
  SendAgentSignalResult,
} from '@mastra/core/agent';
import { Agent } from '@mastra/core/agent';
import { runChannels } from '../chat/state';
import { agent as config } from '../config';
import { channelContext } from '../lib/context';

function inOwnRun<Output>(
  target: SendAgentSignalOptions<Output>
): SendAgentSignalOptions<Output> {
  const { resourceId, threadId } = target;
  const streamOptions = target.ifIdle?.streamOptions;
  if (!(resourceId && threadId && streamOptions)) {
    return target;
  }
  // Named here, because a run that is starting or waiting has said nothing yet
  // that would tell whose it is.
  const runId = randomUUID();
  runChannels.set(runId, channelContext(streamOptions.requestContext));
  return {
    ...target,
    resourceId,
    threadId,
    // A finished run holds its thread until its answer is on Slack, and Mastra
    // hands anything sent meanwhile to that run. With scopes set, even none, it
    // refuses the message instead, and retryWhileEnding sends it again.
    scopes: [],
    ifIdle: {
      ...target.ifIdle,
      // An untilIdle stream follows the background tasks of its whole thread, so
      // it would report another person's task as this one's. report-task.ts wakes
      // the thread as whoever launched the task instead.
      streamOptions: { ...streamOptions, runId, untilIdle: false },
    },
  };
}

function retryWhileEnding<Output>(
  send: () => SendAgentSignalResult<Output>
): SendAgentSignalResult<Output> {
  const first = send();
  return {
    ...first,
    accepted: (async () => {
      let outcome = await first.accepted;
      while (
        outcome.action === 'blocked' &&
        outcome.reason === 'scope-mismatch'
      ) {
        // biome-ignore lint/performance/noAwaitInLoops: this polls until the ended run lets go of the thread
        await sleep(config.turnPollMs);
        outcome = await send().accepted;
      }
      return outcome;
    })(),
  };
}

// Everyone in a Slack thread shares one Mastra thread. Mastra delivers a new
// message into the run that is active there, and that run keeps the request
// context it started with, so a second person's message would be worked on with
// the first person's identity and connections. Here a message joins only a run
// of its own sender's, and otherwise waits for a run of its own.
export class ThreadAgent extends Agent {
  override sendMessage<Output>(
    message: AgentMessageInput,
    target: SendAgentSignalOptions<Output>
  ): SendAgentSignalResult<Output> {
    return retryWhileEnding(() =>
      this.#mayJoin(target)
        ? super.sendMessage(message, inOwnRun(target))
        : super.queueMessage(message, inOwnRun(target))
    );
  }

  override sendSignal<Output>(
    signal: AgentSignal,
    target: SendAgentSignalOptions<Output>
  ): SendAgentSignalResult<Output> {
    return retryWhileEnding(() =>
      this.#mayJoin(target)
        ? super.sendSignal(signal, inOwnRun(target))
        : super.queueSignal(signal, inOwnRun(target))
    );
  }

  override queueSignal<Output>(
    signal: AgentSignal,
    target: QueueAgentSignalOptions<Output>
  ): SendAgentSignalResult<Output> {
    return retryWhileEnding(() => super.queueSignal(signal, inOwnRun(target)));
  }

  #mayJoin<Output>({
    ifActive,
    ifIdle,
    resourceId,
    threadId,
  }: SendAgentSignalOptions<Output>): boolean {
    const activeRunId =
      resourceId && threadId
        ? this.getActiveThreadRunId({ resourceId, threadId })
        : undefined;
    if (!activeRunId || ifActive?.behavior === 'persist') {
      return true;
    }
    const sender = channelContext(ifIdle?.streamOptions?.requestContext).userId;
    return (
      sender !== undefined && sender === runChannels.get(activeRunId)?.userId
    );
  }
}
