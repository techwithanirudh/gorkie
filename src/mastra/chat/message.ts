import type { Message } from 'chat';
import { z } from 'zod';

const slackRawTextSchema = z.looseObject({ text: z.string() });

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

export function isComment(message: Message): boolean {
  const [first] = rawText(message)
    .split('\n')
    .filter((line) => line.trim());
  const start = first ? withoutLeadingMentions(first).trimStart() : '';
  // Slack autocorrects `--` to an em dash as people type it.
  return ['##', '--', '\u2014'].some((marker) => start.startsWith(marker));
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
