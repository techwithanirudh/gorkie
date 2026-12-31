import type { Message, Thread } from 'chat';
import { parseMarkdown, stringifyMarkdown } from 'chat';
import { invokedReadScope } from './agent-rules';
import { slack } from './client';
import {
  isComment,
  newerMessage,
  rawText,
  withoutLeadingMentions,
} from './message';
import { inFlightMessages, threadState } from './state';
import { waitingIds } from './turn-line';

export async function withHistory({
  message,
  skipped,
  thread,
}: {
  message: Message;
  skipped: readonly Message[];
  thread: Thread;
}): Promise<Message> {
  if (thread.isDM) {
    return message;
  }
  const barePing =
    message.attachments.length === 0 &&
    /^[\s^.!?]*(?:(?:see above|this|look)[\s^.!?]*)?$/i.test(
      withoutLeadingMentions(rawText(message))
    );

  const inBatch = new Set([...skipped, message].map(({ id }) => id));
  const seen = newerMessage(
    inFlightMessages.get(thread.id) ?? '0',
    (await threadState(thread))?.lastSeenMessage
  );
  const mentionsOnly =
    invokedReadScope(
      await slack.policy.rules(slack.decodeThreadId(thread.id).channel)
    ) === 'mentions';
  const waiting = waitingIds(thread.id);
  const lines: string[] = [];
  let scanned = 0;
  let comments = 0;
  let truncated = false;
  for await (const previous of thread.messages) {
    if (newerMessage(seen, previous.id) === seen) {
      break;
    }
    // Posted while this message waited for its turn, so it is for a later one.
    if (newerMessage(message.id, previous.id) !== message.id) {
      continue;
    }
    if (scanned >= 60) {
      truncated = true;
      break;
    }
    scanned++;
    if (
      inBatch.has(previous.id) ||
      previous.author.isMe ||
      (mentionsOnly && !previous.isMention)
    ) {
      continue;
    }
    if (isComment(previous)) {
      comments++;
    } else {
      const mention = thread.mentionUser(previous.author.userId);
      const author = previous.author.fullName || previous.author.userName;
      const bot = previous.author.isBot === true ? ' (bot)' : '';
      const text = waiting.has(previous.id)
        ? '(asked you for something else, which you will answer in a turn of its own after this one. Leave it alone here. Read it with read_conversation_history only if the message you are answering refers to it.)'
        : stringifyMarkdown(previous.formatted).trim();
      const files =
        previous.attachments.length > 0
          ? ` [${previous.attachments.length} attachment${previous.attachments.length === 1 ? '' : 's'}: ${previous.attachments
              .map((file) => {
                const id = file.url?.match(/\bF[A-Z0-9]{6,}\b/)?.[0];
                return [file.name ?? file.type, id ?? file.url]
                  .filter(Boolean)
                  .join(' ');
              })
              .join(', ')}]`
          : '';
      lines.push(
        `[${author} (${mention})${bot}] (msg:${previous.id}): ${text}${files}`
      );
    }
    if (lines.length >= 30) {
      truncated = true;
      break;
    }
  }

  if (lines.length === 0 && comments === 0 && !barePing) {
    return message;
  }

  const text = [
    ...(lines.length > 0
      ? [
          '[Recent messages in this thread, oldest first, that you have not seen yet]',
          ...(truncated
            ? [
                '[Older unseen messages were left out. Read them with read_conversation_history if they matter.]',
              ]
            : []),
          ...lines.reverse(),
        ]
      : []),
    ...(comments > 0
      ? [
          `[${comments} side ${comments === 1 ? 'comment' : 'comments'} left out. Nobody addressed them to you, so act on them only if asked. Read them with read_conversation_history and includeComments if you need them.]`,
        ]
      : []),
    ...(barePing
      ? [
          `[This mention has no request of its own. Answer ${message.author.fullName || message.author.userName}'s most recent message in this thread that you have not answered yet. If there is none, reply with one short, friendly line naming a couple of things you can do.]`,
        ]
      : []),
    '',
    `[The message to answer, from ${message.author.fullName || message.author.userName} (${thread.mentionUser(message.author.userId)})]`,
    message.text,
  ].join('\n');
  message.text = text;
  message.formatted = parseMarkdown(text);
  return message;
}
