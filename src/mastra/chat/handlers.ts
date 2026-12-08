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
import { attachments } from './attachments';
import { slack } from './client';
import { handleCommand } from './commands';
import { shouldRespond } from './gate';
import { withHistory } from './history';
import { chat } from './instance';
import { isComment, neutralizeBroadcasts } from './message';
import { banNotice } from './moderation/cards';
import { banStatus } from './moderation/gate';
import { notify } from './notify';
import { offerOptIn } from './onboarding';
import { postAsPerson } from './send';
import {
  setThreadState,
  stoppedBeforeAnswering,
  threadState,
  threadTurns,
} from './state';
import { liveRuns } from './status';

type DefaultHandler = (thread: Thread, message: Message) => Promise<void>;

function isFromBot(message: Message): boolean {
  return message.author.isBot === true || message.author.userId === 'USLACKBOT';
}

function restoreLiveStatus(thread: Thread): void {
  const text = liveRuns.get(thread.id)?.status;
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
      url: attachment.url ?? attachment.fetchMetadata?.['url'],
    })),
    text: message.text,
  });

  // Channels spends seconds on memory and setup before it sets a status itself.
  // A message that joins a running turn would replace that turn's live status.
  const turns = threadTurns.get(thread.id) ?? {
    answered: new Set<string>(),
    running: 0,
  };
  threadTurns.set(thread.id, turns);
  turns.running += 1;
  if (turns.running === 1) {
    thread.startTyping('is thinking…').catch((error: unknown) => {
      logger.debug('[chat] could not set the first status', { error });
    });
  }
  let answered = false;
  let newest = message.id;
  try {
    const delivered = await withHistory({
      message: attachments(message),
      skipped,
      thread,
    });
    turns.newestMessageId = message.id;
    await defaultHandler(thread, delivered);
  } finally {
    answered = turns.answered.delete(message.id);
    newest = turns.newestMessageId ?? newest;
    turns.running -= 1;
    if (turns.running === 0) {
      threadTurns.delete(thread.id);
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
    await notify({
      messageId,
      text:
        result.status === 'banned'
          ? banNotice(result.ban.expiresAt)
          : "I couldn't check whether you're banned just now. Try again in a minute.",
      thread,
      user: author,
    });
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

// Every message path admits the same way: a ban refuses, someone not opted
// in is offered it.
async function admitted({
  message,
  tellUser,
  thread,
}: {
  message: Message;
  tellUser: boolean;
  thread: Thread;
}): Promise<boolean> {
  if (
    await refusedByBan({
      author: message.author,
      messageId: message.id,
      tellUser,
      thread,
    })
  ) {
    return false;
  }
  if (await isUserAllowed(message.author.userId)) {
    return true;
  }
  if (tellUser) {
    logger.info('[chat] message from someone not opted in', {
      threadId: thread.id,
      userId: message.author.userId,
    });
    await offerOptIn({ thread, user: message.author });
  }
  return false;
}

function startTurn({
  defaultHandler,
  message,
  skipped,
  thread,
}: {
  defaultHandler: DefaultHandler;
  message: Message;
  skipped: readonly Message[];
  thread: Thread;
}): void {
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
  if (!(await admitted({ message, tellUser: true, thread }))) {
    return;
  }
  const { threadTs } = slack.decodeThreadId(message.threadId);
  if ([...skipped, message].some(({ id }) => id === threadTs)) {
    await setThreadState({ thread, patch: { respondOnThreadMessages: true } });
  }
  if (await consumedWithoutTurn({ message, skipped, tellUser: true, thread })) {
    return;
  }
  startTurn({ defaultHandler, message, skipped, thread });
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
  if (
    !(await admitted({ message, tellUser: mentioned, thread })) ||
    (await consumedWithoutTurn({
      message,
      skipped,
      tellUser: mentioned,
      thread,
    })) ||
    !(mentioned || (await shouldRespond({ message, skipped, thread })))
  ) {
    return;
  }
  startTurn({ defaultHandler, message, skipped, thread });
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
  if (
    !(await admitted({ message, tellUser: true, thread })) ||
    (await consumedWithoutTurn({ message, skipped, tellUser: true, thread }))
  ) {
    return;
  }
  startTurn({ defaultHandler, message, skipped, thread });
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
  const approval = /^tool_(?:approve|deny):(.+)$/.exec(event.actionId);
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
  await defaultHandler();
};
