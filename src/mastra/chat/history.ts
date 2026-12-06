import type { Message, Thread } from 'chat';
import { parseMarkdown, stringifyMarkdown } from 'chat';
import { isComment, rawText, withoutLeadingMentions } from './message';
import { threadState, threadTurns } from './state';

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
  const state = await threadState(thread);
  const inFlight = threadTurns.get(thread.id)?.newestMessageId;
  const lines: string[] = [];
  let scanned = 0;
  let comments = 0;
  let truncated = false;
  for await (const previous of thread.messages) {
    if (previous.id === state?.lastSeenMessage || previous.id === inFlight) {
      break;
    }
    if (scanned >= 60) {
      truncated = true;
      break;
    }
    scanned++;
    if (isComment(previous)) {
      comments++;
      continue;
    }
    if (!(inBatch.has(previous.id) || previous.author.isMe)) {
      const mention = thread.mentionUser(previous.author.userId);
      const author = previous.author.fullName || previous.author.userName;
      const bot = previous.author.isBot === true ? ' (bot)' : '';
      const text = previous.formatted
        ? stringifyMarkdown(previous.formatted).trim()
        : previous.text;
      const files =
        previous.attachments.length > 0
          ? ` [${previous.attachments.length} attachment${previous.attachments.length === 1 ? '' : 's'}: ${previous.attachments
              .map((file) => {
                const url = file.url ?? file.fetchMetadata?.url;
                const id = url?.match(/\bF[A-Z0-9]{6,}\b/)?.[0];
                return [file.name ?? file.type, id ?? url]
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
          `[${comments} ${comments === 1 ? 'message' : 'messages'} starting with ## were left out. They are side comments nobody addressed to you, so act on them only if asked. Read them with read_conversation_history and includeComments if you need them.]`,
        ]
      : []),
    ...(barePing
      ? [
          `[This mention has no request of its own. Answer ${message.author.fullName || message.author.userName}'s most recent message in this thread that you have not answered yet. If there is none, reply with one short, friendly line naming a couple of things you can do.]`,
        ]
      : []),
    '',
    message.text,
  ].join('\n');
  message.text = text;
  message.formatted = parseMarkdown(text);
  return message;
}
