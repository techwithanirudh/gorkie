import type {
  ActionChannelHandler,
  ChannelHandlerContext,
} from '@mastra/core/channels';
import { type ActionEvent, Message, parseMarkdown, type Thread } from 'chat';
import { limitWindowHours } from '../config';
import { isUserAllowed } from '../lib/allowed-users';
import { limitRefusal } from '../lib/limits';
import { logger } from '../lib/logger';
import { followUpActionPrefix } from './answer';
import { grantedCards } from './approval-card';
import { attachments } from './attachments';
import { slack } from './client';
import { handleCommand } from './commands';
import { shouldRespond } from './gate';
import { withHistory } from './history';
import { chat } from './instance';
import { isComment, neutralizeBroadcasts } from './message';
import { banRefusal } from './moderation/cards';
import { banStatus } from './moderation/gate';
import { notify } from './notify';
import { offerOptIn } from './onboarding';
import { postAsPerson } from './send';
import {
  answeredTurns,
  everyTool,
  grantApproval,
  inFlightMessages,
  setThreadState,
  stoppedBeforeAnswering,
  threadState,
  turnKey,
  whileLive,
} from './state';
import { liveStatus } from './status';

type DefaultHandler = (thread: Thread, message: Message) => Promise<void>;

function isFromBot(message: Message): boolean {
  return message.author.isBot === true || message.author.userId === 'USLACKBOT';
}

const runningTurns = new Map<string, number>();

function restoreLiveStatus(thread: Thread): void {
  // A status can outlive its turn, and every message, from bots too, calls
  // this. In production a thread where two connector bots posted every half
  // minute showed "is thinking" for 12 minutes after the answer was done.
  if (!runningTurns.get(thread.id)) {
    liveStatus.delete(thread.id);
    return;
  }
  const text = liveStatus.get(thread.id);
  if (text) {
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
  logger.info('[chat] turn started', {
    threadId: thread.id,
    author: message.author.userName,
    attachments: message.attachments.map((attachment) => ({
      name: attachment.name,
      mimeType: attachment.mimeType,
      size: attachment.size,
      url: attachment.url ?? attachment.fetchMetadata?.url,
    })),
    text: message.text,
  });

  // Channels spends seconds on memory and setup before it sets a status itself.
  // A message that joins a running turn would replace that turn's live status.
  const running = runningTurns.get(thread.id) ?? 0;
  runningTurns.set(thread.id, running + 1);
  if (running === 0) {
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
    inFlightMessages.set(thread.id, message.id);
    await whileLive({
      run: () => defaultHandler(thread, delivered),
      threadId: thread.id,
    });
  } finally {
    answered = answeredTurns.get(key) === true;
    answeredTurns.delete(key);
    newest = inFlightMessages.get(thread.id) ?? newest;
    const left = (runningTurns.get(thread.id) ?? 1) - 1;
    if (left > 0) {
      runningTurns.set(thread.id, left);
    } else {
      runningTurns.delete(thread.id);
      inFlightMessages.delete(thread.id);
    }
  }
  // defaultHandler resolves even when the run failed, so a failed or stopped
  // run keeps the cursor and the next turn sees the same backfill again. A
  // message sent mid-turn reaches the running run, so the cursor moves past it.
  if (answered && !thread.isDM) {
    await setThreadState({ thread, patch: { lastSeenMessage: newest } });
  }
}

// Channels awaits the whole run in defaultHandler, and batching holds the thread
// lock until this handler returns. Waiting would queue !stop behind the very run
// it should stop.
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

async function rootMentionsBot(thread: Thread): Promise<boolean> {
  const { channel, threadTs } = slack.decodeThreadId(thread.id);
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
  if (replies) {
    await setThreadState({
      thread,
      patch: { respondOnThreadMessages: following },
    });
  }
  return following;
}

// Mastra hands a message to a run paused on an approval instead of starting a
// turn, so it waits unseen until the card is answered. The requester replying
// instead answers their own live cards with a deny, back through Chat SDK so
// the usual checks run, and the resumed run picks up the reply.
async function declinePendingApprovals({
  message,
  thread,
}: {
  message: Message;
  thread: Thread;
}): Promise<void> {
  const requesters = (await threadState(thread))?.approvalRequesters ?? {};
  const mine = new Set(
    Object.entries(requesters)
      .filter(([, userId]) => userId === message.author.userId)
      .map(([toolCallId]) => toolCallId)
  );
  if (mine.size === 0) {
    return;
  }
  let scanned = 0;
  for await (const previous of thread.messages) {
    scanned += 1;
    if (scanned > 50) {
      break;
    }
    // An answered card has no buttons left, so only live cards match.
    const toolCallId = previous.author.isMe
      ? /"action_id":"tool_deny:([^"]+)"/.exec(
          JSON.stringify(previous.raw)
        )?.[1]
      : undefined;
    if (!(toolCallId && mine.has(toolCallId))) {
      continue;
    }
    logger.info('[chat] reply declined a pending approval', {
      threadId: thread.id,
      toolCallId,
      userId: message.author.userId,
    });
    grantedCards.set(toolCallId, 'skipped because a new message came in');
    try {
      await chat().processAction(
        {
          actionId: `tool_deny:${toolCallId}`,
          adapter: slack,
          messageId: previous.id,
          raw: previous.raw,
          threadId: thread.id,
          user: message.author,
        },
        undefined
      );
    } finally {
      grantedCards.delete(toolCallId);
    }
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
  if (!(await isUserAllowed(message.author.userId))) {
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
  await declinePendingApprovals({ message, thread }).catch((error: unknown) => {
    logger.warn('[chat] could not decline a pending approval', {
      error,
      threadId: thread.id,
    });
  });
  runTurn({ defaultHandler, message, skipped, thread })
    .catch((error: unknown) => {
      logger.error('[chat] turn failed', { error, threadId: thread.id });
      return thread.post(stoppedBeforeAnswering);
    })
    .catch(() => undefined);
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
      const { threadTs } = slack.decodeThreadId(message.threadId);
      if ([...skipped, message].some(({ id }) => id === threadTs)) {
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
  if (isFromBot(message) || isComment(message)) {
    return;
  }
  const state = await threadState(thread);
  if (
    state?.dropMessagesBefore &&
    message.metadata.dateSent.getTime() < state.dropMessagesBefore
  ) {
    return;
  }
  const isFollowingThread =
    state?.respondOnThreadMessages ?? (await rootMentionsBot(thread));
  const mentioned = [...skipped, message].some(({ isMention }) => isMention);
  if (!(isFollowingThread || mentioned)) {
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
  if (!(await isUserAllowed(event.user.userId))) {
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
  const approval = /^tool_(?:approve|deny|allow_thread|allow_all):(.+)$/.exec(
    event.actionId
  );
  if (!approval) {
    return false;
  }
  const requester = event.thread
    ? (await threadState(event.thread))?.approvalRequesters?.[approval[1] ?? '']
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

// Mastra's defaultHandler reads the action id from the event it closed over,
// so the approval goes back through Chat SDK as a fresh approve click, which
// runs this handler's checks again before Mastra resumes the run.
async function allowAndApprove({
  event,
  everything,
  toolCallId,
}: {
  event: ActionEvent;
  everything: boolean;
  toolCallId: string;
}): Promise<void> {
  const tool = everything ? everyTool : event.value;
  if (!(event.thread && tool) || event.user.isBot) {
    return;
  }
  await grantApproval({
    thread: event.thread,
    tool,
    userId: event.user.userId,
  });
  logger.info('[chat] approval granted for the thread', {
    threadId: event.thread.id,
    tool,
    userId: event.user.userId,
  });
  grantedCards.set(
    toolCallId,
    everything
      ? 'allowed everything in this thread'
      : 'allowed for the rest of this thread'
  );
  try {
    await chat().processAction(
      {
        actionId: `tool_approve:${toolCallId}`,
        adapter: event.adapter,
        messageId: event.messageId,
        raw: event.raw,
        threadId: event.threadId,
        user: event.user,
        ...(event.triggerId ? { triggerId: event.triggerId } : {}),
      },
      undefined
    );
  } finally {
    grantedCards.delete(toolCallId);
  }
}

export const onAction: ActionChannelHandler = async (event, defaultHandler) => {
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
  const allow = /^tool_allow_(thread|all):(.+)$/.exec(event.actionId);
  if (allow?.[2]) {
    await allowAndApprove({
      event,
      everything: allow[1] === 'all',
      toolCallId: allow[2],
    });
    return;
  }
  // A decision resumes the run, which may call more tools while the person
  // who answered is still here.
  if (event.thread && /^tool_(?:approve|deny):/.test(event.actionId)) {
    await whileLive({ run: defaultHandler, threadId: event.thread.id });
    return;
  }
  await defaultHandler();
};
