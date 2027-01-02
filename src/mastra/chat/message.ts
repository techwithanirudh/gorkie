import type { Message } from 'chat';
import { slackRawTextSchema } from '../types';

// Slack folds a connector app's "Sent using" footer into the message text.
export function rawText(message: Message): string {
  const raw = slackRawTextSchema.safeParse(message.raw);
  return (raw.success ? raw.data.text : message.text).replace(
    /\s*\*Sent using\* <@[A-Z0-9_]+(?:\|[^>]*)?>\s*$/,
    ''
  );
}

export function withoutLeadingMentions(text: string): string {
  return text.replace(/^\s*(?:<@[A-Z0-9][A-Z0-9._-]*(?:\|[^>]+)?>\s*)+/, '');
}

// Checked on the raw text, before mentions are stripped: a message that opens
// this way is never for gorkie, even when it mentions it.
export function isIgnoredText(text: string): boolean {
  return /^\s*(?:##|;;|aside ##)/i.test(text);
}

export function isIgnored(message: Message): boolean {
  return !message.author.isMe && isIgnoredText(rawText(message));
}

export function isStopText(text: string): boolean {
  return /^!stop\b/i.test(withoutLeadingMentions(text).trim());
}

export function isCommentText(text: string): boolean {
  // Slack autocorrects `--` to an em dash as people type it.
  return /^\s*(?:##|;;|aside ##|--|\u2014)/i.test(withoutLeadingMentions(text));
}

// gorkie's own answers can open with a heading or a dash.
export function isComment(message: Message): boolean {
  return !message.author.isMe && isCommentText(rawText(message));
}

// Slack's message ids are timestamps.
export function newerMessage(id: string, other: string | undefined): string {
  return other && Number(other) > Number(id) ? other : id;
}

export function neutralizeBroadcasts(text: string): string {
  return text
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/gi, '@\u200B$1')
    .replace(
      /<!subteam\^[A-Z0-9]+(?:\|([^>]*))?>/gi,
      (_match, label?: string) =>
        `@\u200B${(label ?? 'group').replace(/^@/, '')}`
    )
    .replace(/(^|[^\w\u200B/])@(here|channel|everyone)\b/gi, '$1@\u200B$2');
}
