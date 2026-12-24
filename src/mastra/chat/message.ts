import type { Message } from 'chat';
import { z } from 'zod';
import { isAgentAsidePrefix } from './agent-tags';

const slackRawText = z.looseObject({ text: z.string() });

export function rawText(message: Message): string {
  const raw = slackRawText.safeParse(message.raw);
  return raw.success ? raw.data.text : message.text;
}

export function withoutLeadingMentions(text: string): string {
  return text.replace(/^\s*(?:<@[A-Z0-9][A-Z0-9._-]*(?:\|[^>]+)?>\s*)+/, '');
}

export function isComment(message: Message): boolean {
  const text = rawText(message);
  // RFC 2i: `;;` and `aside ##` lead-ins are never answered or used as context.
  if (isAgentAsidePrefix(text)) {
    return true;
  }
  const [first] = text.split('\n').filter((line) => line.trim());
  const start = first ? withoutLeadingMentions(first).trimStart() : '';
  // Slack autocorrects `--` to an em dash as people type it.
  return ['##', '--', '\u2014'].some((marker) => start.startsWith(marker));
}

export function neutralizeBroadcasts(text: string): string {
  return (
    text
      .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/gi, '@\u200B$1')
      .replace(
        /<!subteam\^[A-Z0-9]+(?:\|([^>]*))?>/gi,
        (_match, label?: string) =>
          `@\u200B${(label ?? 'group').replace(/^@/, '')}`
      )
      // A `/` before it is a URL path such as medium.com/@channel, not a ping.
      .replace(/(^|[^\w\u200B/])@(here|channel|everyone)\b/gi, '$1@\u200B$2')
  );
}
