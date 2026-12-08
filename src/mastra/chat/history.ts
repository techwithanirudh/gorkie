import type { Message, Thread } from 'chat';
import { parseMarkdown, stringifyMarkdown } from 'chat';
import { isComment, rawText, withoutLeadingMentions } from './message';
import { threadState, threadTurns } from './state';

function describe({
  message,
  thread,
}: {
  message: Message;
  thread: Thread;
}): string {
  const mention = thread.mentionUser(message.author.userId);
  const author = message.author.fullName || message.author.userName;
  const bot = message.author.isBot === true ? ' (bot)' : '';
  const text = message.formatted
    ? stringifyMarkdown(message.formatted).trim()
    : message.text;
  const count = message.attachments.length;
  const files =
    count > 0
      ? ` [${count} attachment${count === 1 ? '' : 's'}: ${message.attachments
          .map((file) => {
            const url = file.url ?? file.fetchMetadata?.['url'];
            const id = url?.match(/\bF[A-Z0-9]{6,}\b/)?.[0];
            return [file.name ?? file.type, id ?? url]
              .filter(Boolean)
              .join(' ');
          })
          .join(', ')}]`
      : '';
  return `[${author} (${mention})${bot}] (msg:${message.id}): ${text}${files}`;
}

// The thread's messages since the last answered turn, newest first.
async function unseen({
  inBatch,
  thread,
}: {
  inBatch: Set<string>;
  thread: Thread;
}): Promise<{ comments: number; lines: string[]; truncated: boolean }> {
  const state = await threadState(thread);
  const inFlight = threadTurns.get(thread.id)?.newestMessageId;
  const lines: string[] = [];
  let scanned = 0;
  let comments = 0;
  for await (const previous of thread.messages) {
    if (previous.id === state?.lastSeenMessage || previous.id === inFlight) {
      break;
    }
    if (scanned >= 60) {
      return { comments, lines, truncated: true };
    }
    scanned++;
    if (isComment(previous)) {
      comments++;
      continue;
    }
    if (!(inBatch.has(previous.id) || previous.author.isMe)) {
      lines.push(describe({ message: previous, thread }));
    }
    if (lines.length >= 30) {
      return { comments, lines, truncated: true };
    }
  }
  return { comments, lines, truncated: false };
}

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
  const { comments, lines, truncated } = await unseen({
    inBatch: new Set([...skipped, message].map(({ id }) => id)),
    thread,
  });
  if (lines.length === 0 && comments === 0 && !barePing) {
    return message;
  }
  const seen = lines.length > 0;
  const notes = [
    seen &&
      '[Recent messages in this thread, oldest first, that you have not seen yet]',
    seen &&
      truncated &&
      '[Older unseen messages were left out. Read them with read_conversation_history if they matter.]',
    ...lines.reverse(),
    comments > 0 &&
      `[${comments} ${comments === 1 ? 'message' : 'messages'} starting with ## were left out. They are side comments nobody addressed to you, so act on them only if asked. Read them with read_conversation_history and includeComments if you need them.]`,
    barePing &&
      `[This mention has no request of its own. Answer ${message.author.fullName || message.author.userName}'s most recent message in this thread that you have not answered yet. If there is none, reply with one short, friendly line naming a couple of things you can do.]`,
  ].filter((note) => note !== false);
  const text = [...notes, '', message.text].join('\n');
  message.text = text;
  message.formatted = parseMarkdown(text);
  return message;
}
