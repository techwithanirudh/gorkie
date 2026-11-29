import { streamCard } from '@json-render/chat';
import type { SentMessage, Thread } from 'chat';
import { z } from 'zod';
import { activity as config } from '../config';
import { logger } from '../lib/logger';
import { neutralizeBroadcasts } from './message';

export const followUpActionPrefix = 'follow_up:';

const patchLine = z
  .string()
  .transform((line, ctx) => {
    try {
      return JSON.parse(line);
    } catch {
      ctx.addIssue({ code: 'custom', message: 'Not a JSON line.' });
      return z.NEVER;
    }
  })
  .pipe(
    z.looseObject({
      op: z.enum(['add', 'remove', 'replace', 'move', 'copy', 'test']),
      path: z.string(),
      value: z.unknown().optional(),
    })
  );

const button = z.looseObject({
  type: z.literal('Button'),
  props: z.looseObject({ label: z.string() }),
});

const linkButton = z.looseObject({
  type: z.literal('LinkButton'),
  props: z.looseObject({ url: z.string() }),
});

// Strings reach Slack through props and through $state, so every string in a
// patch is neutralized, whatever path it lands on.
function neutralized(value: unknown): unknown {
  if (typeof value === 'string') {
    return neutralizeBroadcasts(value);
  }
  if (Array.isArray(value)) {
    return value.map(neutralized);
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, neutralized(entry)])
  );
}

interface Segment {
  close: () => void;
  enqueue: (text: string) => void;
  message: Promise<SentMessage>;
  openedAt: number;
  text: string;
}

// The answer text as Slack messages: prose streams into a message that moves
// on before Slack's 12,000-character limit, and a ```spec block becomes a card.
// Not json-render's createMixedStreamParser, which drops blank prose lines.
export function answerStream({ thread }: { thread: Thread }) {
  let patches: ReadableStreamDefaultController<string> | undefined;
  const lines = new ReadableStream<string>({
    start(controller) {
      patches = controller;
    },
  });
  let card: Promise<unknown> | undefined;
  let inSpec = false;
  let blankLines = '';
  let buffer = '';
  const linkCounts = new Map<string, number>();

  const segments: Segment[] = [];
  let segment: Segment | undefined;
  let segmentChars = 0;
  // A split inside a code block closes it here and reopens it in the next
  // message, or both halves render wrong.
  let openFence: string | undefined;
  let heldOpener = '';

  const openSegment = (): Segment => {
    let controller: ReadableStreamDefaultController<string> | undefined;
    const text = new ReadableStream<string>({
      start(started) {
        controller = started;
      },
    });
    const opened: Segment = {
      close: () => controller?.close(),
      enqueue: (chunk) => {
        opened.text += chunk;
        controller?.enqueue(chunk);
      },
      message: thread.post(text),
      openedAt: Date.now(),
      text: '',
    };
    segments.push(opened);
    return opened;
  };
  const endSegment = () => {
    if (!segment) {
      return;
    }
    if (openFence) {
      segment.enqueue('\n```\n');
    }
    segment.close();
    segment = undefined;
    segmentChars = 0;
  };
  const write = (text: string) => {
    if (!text) {
      return;
    }
    // Slack refuses a message that is only an empty code block (`no_text`),
    // so an opening fence waits for its first line.
    if (!openFence && /^\s*```[^`]*$/.test(text)) {
      heldOpener += text;
      return;
    }
    const chunk = heldOpener + text;
    heldOpener = '';
    if (segment) {
      segment.enqueue(chunk);
    } else {
      segment = openSegment();
      segment.enqueue(openFence ? `${openFence}\n${chunk}` : chunk);
    }
    for (const line of chunk.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.startsWith('```')) {
        openFence = openFence ? undefined : trimmed;
      }
    }
    segmentChars += chunk.length;
  };
  const pushText = (text: string) => {
    // Text arrives a line at a time, so one line longer than a message is
    // split hard, by code point.
    if (text.length > config.maxMessageChars) {
      for (const piece of text.match(
        new RegExp(`[\\s\\S]{1,${config.answerSplitChars}}`, 'gu')
      ) ?? []) {
        pushText(piece);
      }
      return;
    }
    const lineEnd = text.indexOf('\n');
    if (segmentChars >= config.answerSplitChars && lineEnd !== -1) {
      write(text.slice(0, lineEnd + 1));
      endSegment();
      write(text.slice(lineEnd + 1));
      return;
    }
    if (segmentChars + text.length > config.maxMessageChars) {
      endSegment();
    }
    write(text);
  };

  const element = ({ path, value }: { path: string; value: unknown }) => {
    // A click sends the label back as the person's next message, and Slack
    // needs each action id in a block to differ, so the element id provides it.
    const elementId = /^\/elements\/([^/]+)$/.exec(path)?.[1];
    const clickable = button.safeParse(value).data;
    if (elementId && clickable) {
      return {
        ...clickable,
        props: {
          ...clickable.props,
          value: clickable.props.label,
          id: `${followUpActionPrefix}${elementId}`,
        },
      };
    }
    // json-render passes no id for a LinkButton, so Slack's action id is
    // `link-<url>` and a repeated URL fails the whole card with invalid_blocks.
    const link = linkButton.safeParse(value).data;
    if (!link) {
      return value;
    }
    const { url } = link.props;
    const seen = linkCounts.get(url) ?? 0;
    linkCounts.set(url, seen + 1);
    if (seen === 0) {
      return value;
    }
    const suffix = `${url.includes('#') ? '' : '#'}${'_'.repeat(seen)}`;
    return { ...link, props: { ...link.props, url: `${url}${suffix}` } };
  };

  const line = (text: string) => {
    const trimmed = text.trim();
    if (inSpec ? trimmed === '```' : trimmed.startsWith('```spec')) {
      inSpec = !inSpec;
      return;
    }
    if (!inSpec) {
      if (!trimmed) {
        blankLines += '\n';
        return;
      }
      pushText(`${blankLines}${neutralizeBroadcasts(text)}\n`);
      blankLines = '';
      return;
    }
    const patch = patchLine.safeParse(trimmed).data;
    if (!patch) {
      return;
    }
    const value = element({
      path: patch.path,
      value: neutralized(patch.value),
    });
    patches?.enqueue(`${JSON.stringify({ ...patch, value })}\n`);
    card ??= streamCard(thread, lines, {
      updateIntervalMs: config.editIntervalMs,
      limits: { charts: 2, tables: 1 },
    });
  };

  // A segment whose stream post failed is posted again whole, or its text
  // would be lost.
  const settle = async ({ message, openedAt, text }: Segment) => {
    try {
      const { id } = await message;
      return { id, markdown: text, openedAt, endedAt: Date.now() };
    } catch (error) {
      logger.warn('[answer] answer post failed, posting it again', {
        error,
        threadId: thread.id,
      });
    }
    try {
      const { id } = await thread.post({ markdown: text });
      return { id, markdown: text, openedAt: Date.now(), endedAt: Date.now() };
    } catch (error) {
      logger.warn('[answer] answer repost failed', {
        error,
        threadId: thread.id,
      });
    }
  };

  return {
    push(chunk: string) {
      const complete = (buffer + chunk).split('\n');
      buffer = complete.pop() ?? '';
      for (const text of complete) {
        line(text);
      }
    },
    // Resolves to the message a footer can be added to, if there is one.
    async end(): Promise<{ id: string; markdown: string } | undefined> {
      if (buffer) {
        line(buffer);
      }
      patches?.close();
      await card?.catch((error: unknown) => {
        logger.warn('[card] the card did not render', {
          error,
          threadId: thread.id,
        });
      });
      endSegment();
      const sent = await Promise.all(segments.map(settle));
      // A card posts after the text, so the footer goes under it instead. A
      // native stream that ran past the adapter's segment age was continued
      // in a new message, and the id returned is only the last one, so the
      // footer cannot carry the right text there.
      const last = sent.at(-1);
      if (
        card ||
        !last ||
        last.endedAt - last.openedAt >= config.streamSegmentMaxAgeMs
      ) {
        return;
      }
      return { id: last.id, markdown: last.markdown };
    },
  };
}
