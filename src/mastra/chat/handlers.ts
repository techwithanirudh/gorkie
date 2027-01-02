import type {
  ActionChannelHandler,
  ChannelHandlerContext,
} from '@mastra/core/channels';
import { type ActionEvent, Message, parseMarkdown, type Thread } from 'chat';
import { agent as agentConfig, limitWindowHours } from '../config';
import { deleteUnfinishedTurn, saveUnfinishedTurn } from '../db/queries/turns';
import { isUserAllowed } from '../lib/allowed-users';
import { limitRefusal } from '../lib/limits';
import { logger } from '../lib/logger';
import { memoryThread, suspendedRun } from '../lib/memory';
import { admitsMessage, mayFollowThreads } from './agent-rules';
import { followUpActionPrefix } from './answer';
import { attachments } from './attachments';
import { slack } from './client';
import { handleCommand } from './commands';
import { wasStoppedByUser } from './commands/stop';
import { shouldRespond } from './gate';
import { withHistory } from './history';
import { chat, getMastra } from './instance';
import {
  isStopText,
  neutralizeBroadcasts,
  newerMessage,
  rawText,
} from './message';
import { banRefusal } from './moderation/cards';
import { banStatus } from './moderation/gate';
import { notify } from './notify';
import { offerOptIn } from './onboarding';
import { postAsPerson } from './send';
import {
  answeredTurns,
  inFlightMessages,
  setThreadState,
  stoppedBeforeAnswering,
  threadState,
  turnKey,
} from './state';
import { liveStatus } from './status';
import { activePerson, endTurn, hasTurn, takeTurn } from './turn-line';

type DefaultHandler = (thread: Thread, message: Message) => Promise<void>;

function isFromBot(message: Message): boolean {
  return message.author.isBot === true || message.author.userId === 'USLACKBOT';
}

function restoreLiveStatus(thread: Thread): void {
  const text = liveStatus.get(thread.id);
  if (text && hasTurn(thread.id)) {
    thread.startTyping(text).catch((error: unknown) => {
      logger.debug('[chat] could not restore the status', { error });
    });
  }
}

async function runTurn({
  defaultHandler,
  message,
  skipped,
  thread,
}: {
  defaultHandler: DefaultHandler;
  message: Message;
  skipped: readonly Message[];
  thread: Thread;
}): Promise<void> {
  const place = await takeTurn({ message, skipped, thread });
  if (place === 'dropped') {
    return;
  }
  logger.info('[chat] turn started', {
    threadId: thread.id,
    author: message.author.userName,
    attachments: message.attachments.map((attachment) => ({
      name: attachment.name,
      mimeType: attachment.mimeType,
      size: attachment.size,
      url: attachment.url,
    })),
    text: message.text,
    // Whether Slack sent a per-person search token. Never log its value.
    hasActionToken:
      typeof message.raw === 'object' &&
      message.raw !== null &&
      'action_token' in message.raw,
  });

  // Channels spends seconds on memory and setup before it sets a status itself.
  // A message that joins a running turn would replace that turn's live status.
  if (place === 'started') {
    thread.startTyping('is thinking…').catch((error: unknown) => {
      logger.debug('[chat] could not set the first status', { error });
    });
  }
  const key = turnKey({ messageId: message.id, threadId: thread.id });
  answeredTurns.set(key, false);
  let answered = false;
  let newest = message.id;
  try {
    const delivered = await withHistory({
      message: attachments(message),
      skipped,
      thread,
    });
    // There was no run for !stop to abort while the history was loading.
    const stopped = await wasStoppedByUser({
      since: message.metadata.dateSent.getTime(),
      threadId: thread.id,
    });
    if (stopped) {
      return;
    }
    newest = newerMessage(newest, inFlightMessages.get(thread.id));
    inFlightMessages.set(thread.id, newest);
    await defaultHandler(thread, delivered);
  } finally {
    answered = answeredTurns.get(key) === true;
    answeredTurns.delete(key);
    newest = newerMessage(newest, inFlightMessages.get(thread.id));
    if (endTurn(thread.id)) {
      inFlightMessages.delete(thread.id);
    }
  }
  // defaultHandler resolves even when the run failed, so a failed or stopped
  // run keeps the cursor and the next turn sees the same backfill again. A
  // message sent mid-turn reaches the running run, so the cursor moves past it.
  if (answered && !thread.isDM) {
    // Someone who waited can be older than what the turn before them has seen.
    const seen = (await threadState(thread))?.lastSeenMessage;
    await setThreadState({
      thread,
      patch: { lastSeenMessage: newerMessage(newest, seen) },
    });
  }
}

// A crash tells nobody, so what is left in the table is told at the next start.
async function runSavedTurn(
  turn: Parameters<typeof runTurn>[0]
): Promise<void> {
  const saved = { messageId: turn.message.id, threadId: turn.thread.id };
  const saving = saveUnfinishedTurn({
    ...saved,
    userId: turn.message.author.userId,
  }).catch((error: unknown) => {
    logger.warn('[chat] could not save an unfinished turn', { error });
  });
  try {
    await runTurn(turn);
  } finally {
    await saving;
    await deleteUnfinishedTurn(saved).catch((error: unknown) => {
      logger.warn('[chat] could not clear a finished turn', { error });
    });
  }
}

async function refusedByLimit({
  author,
  tellUser,
  thread,
}: {
  author: Message['author'];
  tellUser: boolean;
  thread: Thread<unknown>;
}): Promise<boolean> {
  const refused = await limitRefusal({
    kind: 'tokens',
    userId: author.userId,
  });
  if (!refused) {
    return false;
  }
  logger.info('[chat] message limit reached', { threadId: thread.id });
  if (!tellUser) {
    return true;
  }
  await thread.post(
    `<@${author.userId}> you've hit your ${limitWindowHours}-hour usage limit. Run \`!limits\` to see your usage limits.`
  );
  return true;
}

async function consumedWithoutTurn({
  message,
  skipped,
  tellUser,
  thread,
}: {
  message: Message;
  skipped: readonly Message[];
  tellUser: boolean;
  thread: Thread;
}): Promise<boolean> {
  await Promise.all(
    skipped.map((earlier) => handleCommand({ message: earlier, thread }))
  );
  return (
    (await handleCommand({ message, thread })) ||
    (await refusedByLimit({ author: message.author, tellUser, thread }))
  );
}

async function refusedByBan({
  author,
  messageId,
  tellUser,
  thread,
}: {
  author: Message['author'];
  messageId: string;
  tellUser: boolean;
  thread: Thread<unknown> | null;
}): Promise<boolean> {
  const result = await banStatus(author.userId);
  if (result.status === 'clear') {
    return false;
  }
  logger.info('[chat] message refused for a ban', { threadId: thread?.id });
  if (tellUser) {
    await notify({ messageId, text: banRefusal(result), thread, user: author });
  }
  return true;
}

async function rootMentionsBot({
  remember,
  thread,
}: {
  remember: boolean;
  thread: Thread;
}): Promise<boolean> {
  const { channel, threadTs } = slack.decodeThreadId(thread.id);
  if (!mayFollowThreads(await slack.policy.rules(channel))) {
    return false;
  }
  const replies = await slack.webClient.conversations
    .replies({ channel, ts: threadTs, limit: 1 })
    .catch((error: unknown) => {
      logger.warn('[chat] could not read the thread root', {
        error,
        threadId: thread.id,
      });
      return null;
    });
  const following = Boolean(
    slack.botUserId &&
      replies?.messages?.[0]?.text?.includes(`<@${slack.botUserId}`)
  );
  if (replies && remember) {
    await setThreadState({
      thread,
      patch: { respondOnThreadMessages: following },
    });
  }
  return following;
}

// While a run waits on an approval card, Mastra holds what its requester sends
// and hands it over once the card is answered, and turn-line.ts holds everyone
// else's. A reply never answers the card itself.
async function heldForApproval({
  message,
  thread,
}: {
  message: Message;
  thread: Thread;
}): Promise<boolean> {
  const requesters = (await threadState(thread))?.approvalRequesters;
  if (!requesters) {
    return false;
  }
  try {
    const orchestrator = getMastra().getAgentById(agentConfig.id);
    const memory = await memoryThread(thread.id);
    const activeRunId =
      memory &&
      orchestrator.getActiveThreadRunId({
        resourceId: memory.resourceId,
        threadId: memory.id,
      });
    if (!activeRunId) {
      return false;
    }
    const run = await suspendedRun({
      agent: orchestrator,
      runId: activeRunId,
      threadId: memory.id,
    });
    const approval = run?.toolCalls.find(
      ({ requiresApproval }) => requiresApproval
    );
    if (!approval) {
      return false;
    }
    const requester = requesters[approval.toolCallId ?? ''];
    let text =
      "I'm waiting on an approval card that nobody can answer. Send `!stop`, then ask me again.";
    if (requester === message.author.userId) {
      text =
        "I'm waiting for you to answer the approval card above, and I'll read this after that. To drop the request instead, send `!stop`, then ask me again.";
    } else if (requester) {
      text = `I'm waiting for <@${requester}> to answer the approval card above, and I'll read this after that.`;
    }
    await notify({
      messageId: message.id,
      text,
      thread,
      user: message.author,
    });
    return true;
  } catch (error) {
    logger.warn('[chat] could not check for a pending approval', {
      error,
      threadId: thread.id,
    });
    return false;
  }
}

async function tellWaiting({
  message,
  thread,
}: {
  message: Message;
  thread: Thread;
}): Promise<void> {
  if (await heldForApproval({ message, thread })) {
    return;
  }
  const active = activePerson(thread.id);
  if (active && active !== message.author.userId) {
    await notify({
      messageId: message.id,
      text: `I'm working on something for <@${active}> right now. I'll get to this when that's done.`,
      thread,
      user: message.author,
    });
  }
}

// The admission chain every message path shares: a ban refuses, someone not
// opted in is offered it, a command or the usage limit consumes the message.
async function admitTurn({
  afterAdmit,
  defaultHandler,
  logOptIn = false,
  message,
  shouldStart,
  skipped,
  tellUser,
  thread,
}: {
  afterAdmit?: () => Promise<void>;
  defaultHandler: DefaultHandler;
  logOptIn?: boolean;
  message: Message;
  shouldStart?: () => Promise<boolean>;
  skipped: readonly Message[];
  tellUser: boolean;
  thread: Thread;
}): Promise<void> {
  if (
    await refusedByBan({
      author: message.author,
      messageId: message.id,
      tellUser,
      thread,
    })
  ) {
    return;
  }
  if (!isUserAllowed(message.author.userId)) {
    if (!tellUser) {
      return;
    }
    if (logOptIn) {
      logger.info('[chat] mention from someone not opted in', {
        threadId: thread.id,
        userId: message.author.userId,
      });
    }
    await offerOptIn({ thread, user: message.author });
    return;
  }
  await afterAdmit?.();
  if (await consumedWithoutTurn({ message, skipped, tellUser, thread })) {
    return;
  }
  if (shouldStart && !(await shouldStart())) {
    return;
  }
  await tellWaiting({ message, thread });
  // Channels awaits the whole run in defaultHandler, and batching holds the thread
  // lock until this handler returns. Waiting would queue !stop behind the very run
  // it should stop.
  runSavedTurn({ defaultHandler, message, skipped, thread })
    .catch((error: unknown) => {
      logger.error('[chat] turn failed', { error, threadId: thread.id });
      return thread.post(stoppedBeforeAnswering);
    })
    .catch((error: unknown) => {
      logger.warn('[chat] could not say the turn failed', {
        error,
        threadId: thread.id,
      });
    });
}

export async function onMention(
  thread: Thread,
  message: Message,
  defaultHandler: DefaultHandler,
  { skipped }: ChannelHandlerContext
): Promise<void> {
  restoreLiveStatus(thread);
  if (isFromBot(message)) {
    return;
  }
  // A batch that mentions gorkie routes every sender here, including bystanders.
  if (![...skipped, message].some(({ isMention }) => isMention)) {
    return;
  }
  await admitTurn({
    afterAdmit: async () => {
      const { channel, threadTs } = slack.decodeThreadId(message.threadId);
      if (
        [...skipped, message].some(({ id }) => id === threadTs) &&
        mayFollowThreads(await slack.policy.rules(channel))
      ) {
        await setThreadState({
          thread,
          patch: { respondOnThreadMessages: true },
        });
      }
    },
    defaultHandler,
    message,
    skipped,
    tellUser: true,
    thread,
  });
}

export async function onSubscribedMessage(
  thread: Thread,
  message: Message,
  defaultHandler: DefaultHandler,
  { skipped }: ChannelHandlerContext
): Promise<void> {
  restoreLiveStatus(thread);
  if (isFromBot(message)) {
    return;
  }
  const state = await threadState(thread);
  if (
    state?.dropMessagesBefore &&
    message.metadata.dateSent.getTime() < state.dropMessagesBefore
  ) {
    return;
  }
  // A mention is answered either way, and in a channel that limits reading the
  // thread root may not be read to find out.
  const mentioned = [...skipped, message].some(({ isMention }) => isMention);
  // A tag that rules out following must not leave a run nobody can stop. Read
  // from what is known, because !stop never waits for a lookup.
  const stopping =
    isStopText(rawText(message)) &&
    !mayFollowThreads(
      slack.policy.lastKnown(slack.decodeThreadId(thread.id).channel)
    );
  // Without the saved state there may be a choice this would overwrite.
  if (
    !(
      mentioned ||
      stopping ||
      (state?.respondOnThreadMessages ??
        (await rootMentionsBot({ remember: state !== null, thread })))
    )
  ) {
    return;
  }
  await admitTurn({
    defaultHandler,
    logOptIn: true,
    message,
    shouldStart: async () =>
      mentioned || (await shouldRespond({ message, skipped, thread })),
    skipped,
    tellUser: mentioned,
    thread,
  });
}

export async function onDirectMessage(
  thread: Thread,
  message: Message,
  defaultHandler: DefaultHandler,
  { skipped }: ChannelHandlerContext
): Promise<void> {
  restoreLiveStatus(thread);
  if (isFromBot(message)) {
    return;
  }
  await admitTurn({
    defaultHandler,
    message,
    skipped,
    tellUser: true,
    thread,
  });
}

async function sendFollowUp(event: ActionEvent): Promise<void> {
  if (!(event.value && event.thread)) {
    return;
  }
  if (!isUserAllowed(event.user.userId)) {
    await offerOptIn({ thread: event.thread, user: event.user });
    return;
  }
  if (
    await refusedByLimit({
      author: event.user,
      tellUser: true,
      thread: event.thread,
    })
  ) {
    return;
  }
  const text = neutralizeBroadcasts(event.value);
  const { channel, threadTs } = slack.decodeThreadId(event.threadId);
  const note = await postAsPerson({
    channel,
    fallbackName: event.user.userName,
    text,
    threadTs,
    userId: event.user.userId,
  });
  if (!note.ts) {
    return;
  }
  await chat().processMessage(
    event.adapter,
    event.threadId,
    new Message({
      id: note.ts,
      threadId: event.threadId,
      text,
      formatted: parseMarkdown(text),
      raw: { text, ts: note.ts, user: event.user.userId },
      author: event.user,
      metadata: { dateSent: new Date(), edited: false },
      attachments: [],
      isMention: true,
    }),
    { deduplicate: false }
  );
}

// Mastra lets anyone answer a card whose requester it never recorded, such as
// one from a scheduled run, so the requester is checked here and an unknown
// one refuses everybody.
async function refusedApproval(event: ActionEvent): Promise<boolean> {
  const approval = /^tool_(?:approve|deny):(.+)$/.exec(event.actionId);
  if (!approval) {
    return false;
  }
  const requester = event.thread
    ? (await threadState(event.thread))?.approvalRequesters?.[approval[1]]
    : undefined;
  if (requester === event.user.userId) {
    return false;
  }
  logger.info('[chat] approval refused', {
    actorId: event.user.userId,
    requesterId: requester,
    threadId: event.thread?.id,
  });
  await notify({
    messageId: event.messageId,
    text: requester
      ? `Only <@${requester}> can answer this approval.`
      : 'I lost track of who asked for this, so nobody can answer it. Ask me again.',
    thread: event.thread,
    user: event.user,
  });
  return true;
}

export const onAction: ActionChannelHandler = async (event, defaultHandler) => {
  // Buttons outlive the tag being added, and gorkie may be unable to leave.
  if (
    event.thread &&
    !admitsMessage({
      mentionsBot: true,
      rules: await slack.policy.rules(
        slack.decodeThreadId(event.thread.id).channel
      ),
    })
  ) {
    return;
  }
  if (
    await refusedByBan({
      author: event.user,
      messageId: event.messageId,
      tellUser: true,
      thread: event.thread,
    })
  ) {
    return;
  }
  if (event.actionId.startsWith(followUpActionPrefix)) {
    await sendFollowUp(event);
    return;
  }
  if (await refusedApproval(event)) {
    return;
  }
  await defaultHandler();
};
