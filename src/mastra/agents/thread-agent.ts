import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type {
  AgentMessageInput,
  AgentSignal,
  CreatedAgentSignal,
  QueueAgentSignalOptions,
  SendAgentSignalOptions,
  SendAgentSignalResult,
} from '@mastra/core/agent';
import { Agent, createMessageSignal, createSignal } from '@mastra/core/agent';
import { runChannels } from '../chat/state';
import {
  heldSignals,
  isClosing,
  restarting,
  tellLostSignal,
} from '../chat/turn-line';
import { agent as config } from '../config';
import { channelContext } from '../lib/context';
import { logger } from '../lib/logger';

function inOwnRun<Output>(
  target: SendAgentSignalOptions<Output>
): SendAgentSignalOptions<Output> {
  const { resourceId, threadId } = target;
  const streamOptions = target.ifIdle?.streamOptions;
  if (!(resourceId && threadId && streamOptions)) {
    return target;
  }
  // Named here, because a run that is starting has said nothing yet that would
  // tell whose it is.
  const runId = randomUUID();
  runChannels.set(runId, channelContext(streamOptions.requestContext));
  return {
    ...target,
    resourceId,
    threadId,
    // A finished run holds its thread until its answer is on Slack, and Mastra
    // hands anything sent meanwhile to that run. With scopes set, even none, it
    // refuses the message instead, and #deliver sends it again.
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

// Everyone in a Slack thread shares one Mastra thread. Mastra delivers a new
// message into the run that is active there, and that run keeps the request
// context it started with, so a second person's message would be worked on with
// the first person's identity and connections. Here a message joins only a run
// of its own sender's, and otherwise waits for a run of its own.
//
// It waits here and not in Mastra's queue, which !stop empties for everyone and
// which stays stuck when a run parked on an approval card expires.
export class ThreadAgent extends Agent {
  override sendMessage<Output>(
    message: AgentMessageInput,
    target: SendAgentSignalOptions<Output>
  ): SendAgentSignalResult<Output> {
    const own = inOwnRun(target);
    return this.#deliver({
      mayStart: () => this.#mayJoin(target),
      send: () => super.sendMessage(message, own),
      signal: createMessageSignal(message),
    });
  }

  // A schedule fire or a subagent's report. Mastra's schedule worker waits for
  // the outcome, so one that has to wait counts as delivered right away.
  override sendSignal<Output>(
    signal: AgentSignal,
    target: SendAgentSignalOptions<Output>
  ): SendAgentSignalResult<Output> {
    const own = inOwnRun(target);
    const mayStart = () => this.#mayJoin(target);
    const send = () => super.sendSignal(signal, own);
    // At shutdown the refusal has to reach Mastra, which tells the person.
    return mayStart() || isClosing()
      ? this.#deliver({ mayStart, send, signal: createSignal(signal) })
      : this.#hold({ mayStart, own, send, signal });
  }

  override queueSignal<Output>(
    signal: AgentSignal,
    target: QueueAgentSignalOptions<Output>
  ): SendAgentSignalResult<Output> {
    const own = inOwnRun(target);
    return this.#hold({
      mayStart: () => !this.#activeRunId(target),
      own,
      send: () => super.sendSignal(signal, own),
      signal,
    });
  }

  #hold<Output>({
    mayStart,
    own,
    send,
    signal,
  }: {
    mayStart: () => boolean;
    own: SendAgentSignalOptions<Output>;
    send: () => SendAgentSignalResult<Output>;
    signal: AgentSignal;
  }): SendAgentSignalResult<Output> {
    const streamOptions = own.ifIdle?.streamOptions;
    const channel = channelContext(streamOptions?.requestContext);
    const held = { channel, tagName: signal.tagName };
    heldSignals.add(held);
    const created = createSignal(signal);
    this.#deliver({
      isDropped: () => isClosing() || !heldSignals.has(held),
      mayStart,
      send,
      signal: created,
    })
      .accepted.catch(async (error: unknown) => {
        if (isClosing() || !heldSignals.has(held)) {
          return;
        }
        logger.error('[chat] a held signal never got a run', {
          error,
          threadId: channel.threadId,
        });
        await tellLostSignal({ channel, reason: 'something went wrong' });
      })
      .finally(() => heldSignals.delete(held));
    return {
      signal: created,
      accepted: Promise.resolve({
        action: 'deliver',
        runId: streamOptions?.runId ?? '',
      }),
    };
  }

  #deliver<Output>({
    isDropped = isClosing,
    mayStart,
    send,
    signal,
  }: {
    isDropped?: () => boolean;
    mayStart: () => boolean;
    send: () => SendAgentSignalResult<Output>;
    signal: CreatedAgentSignal;
  }): SendAgentSignalResult<Output> {
    const first = !isDropped() && mayStart() ? send() : undefined;
    const accepted = (async () => {
      let refusedSince: number | undefined;
      let outcome = await first?.accepted;
      while (!outcome || outcome.action === 'blocked') {
        if (isDropped()) {
          throw new Error(restarting);
        }
        // The thread looked free but refused: a run is still posting its answer,
        // or an expired one has not let go yet. Someone else getting the thread
        // first is ordinary waiting, so it starts the count again.
        if (outcome) {
          refusedSince ??= Date.now();
          if (Date.now() - refusedSince > config.refusedSendMs) {
            throw new Error(`The thread stayed blocked: ${outcome.reason}.`);
          }
        } else {
          refusedSince = undefined;
        }
        // biome-ignore lint/performance/noAwaitInLoops: this polls until the thread takes the message
        await sleep(config.turnPollMs);
        outcome =
          !isDropped() && mayStart() ? await send().accepted : undefined;
      }
      return outcome;
    })();
    return { signal, ...first, accepted };
  }

  #activeRunId<Output>({
    resourceId,
    threadId,
  }: SendAgentSignalOptions<Output>): string | undefined {
    return resourceId && threadId
      ? this.getActiveThreadRunId({ resourceId, threadId })
      : undefined;
  }

  #mayJoin<Output>(target: SendAgentSignalOptions<Output>): boolean {
    const activeRunId = this.#activeRunId(target);
    if (!activeRunId || target.ifActive?.behavior === 'persist') {
      return true;
    }
    const sender = channelContext(
      target.ifIdle?.streamOptions?.requestContext
    ).userId;
    return (
      sender !== undefined && sender === runChannels.get(activeRunId)?.userId
    );
  }
}
