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

interface Segment {
  close: () => void;
  enqueue: (text: string) => void;
  message: Promise<SentMessage>;
  openedAt: number;
  text: string;
}

// A split inside a code block closes it here and reopens it in the next
// message, or both halves render wrong. Slack refuses a message that is only
// an empty code block (`no_text`), so an opening fence is held until its first
// line.
type Fence =
  | { kind: 'none' }
  | { kind: 'held'; opener: string }
  | { kind: 'open'; fence: string };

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

function afterChunk({ chunk, fence }: { chunk: string; fence: Fence }): Fence {
  let next = fence;
  for (const line of chunk.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      next =
        next.kind === 'open'
          ? { kind: 'none' }
          : { kind: 'open', fence: trimmed };
    }
  }
  return next;
}

async function settle({
  segment: { message, openedAt, text },
  thread,
}: {
  segment: Segment;
  thread: Thread;
}) {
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
}

// Prose streams into a message that moves on before Slack's 12,000-character
// limit.
function proseMessages(thread: Thread) {
  const segments: Segment[] = [];
  let segment: Segment | undefined;
  let segmentChars = 0;
  let fence: Fence = { kind: 'none' };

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
    if (fence.kind === 'open') {
      segment?.enqueue('\n```\n');
    }
    segment?.close();
    segment = undefined;
    segmentChars = 0;
  };
  const write = (text: string) => {
    if (!text) {
      return;
    }
    const held = fence.kind === 'held' ? fence.opener : '';
    if (fence.kind !== 'open' && /^\s*```[^`]*$/.test(text)) {
      fence = { kind: 'held', opener: held + text };
      return;
    }
    const chunk = held + text;
    const reopen = fence.kind === 'open' ? `${fence.fence}\n` : '';
    if (fence.kind === 'held') {
      fence = { kind: 'none' };
    }
    if (segment) {
      segment.enqueue(chunk);
    } else {
      segment = openSegment();
      segment.enqueue(reopen + chunk);
    }
    fence = afterChunk({ chunk, fence });
    segmentChars += chunk.length;
  };
  const push = (text: string) => {
    if (text.length > config.maxMessageChars) {
      for (const piece of text.match(
        new RegExp(`[\\s\\S]{1,${config.answerSplitChars}}`, 'gu')
      ) ?? []) {
        push(piece);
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
  return {
    push,
    end: () => {
      endSegment();
      return Promise.all(
        segments.map((segment) => settle({ segment, thread }))
      );
    },
  };
}

// A ```spec block becomes a json-render card.
function specCard(thread: Thread) {
  let patches: ReadableStreamDefaultController<string> | undefined;
  const lines = new ReadableStream<string>({
    start(controller) {
      patches = controller;
    },
  });
  let card: Promise<unknown> | undefined;
  const linkCounts = new Map<string, number>();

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

  return {
    add: (line: string) => {
      const patch = patchLine.safeParse(line).data;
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
    },
    // Whether a card was posted.
    end: async (): Promise<boolean> => {
      patches?.close();
      await card?.catch((error: unknown) => {
        logger.warn('[card] the card did not render', {
          error,
          threadId: thread.id,
        });
      });
      return card !== undefined;
    },
  };
}

// The answer text as Slack messages: prose streams into messages and a
// ```spec block becomes a card. Not json-render's createMixedStreamParser,
// which drops blank prose lines.
export function answerStream({ thread }: { thread: Thread }) {
  const prose = proseMessages(thread);
  const card = specCard(thread);
  let inSpec = false;
  let blankLines = '';
  let buffer = '';

  const line = (text: string) => {
    const trimmed = text.trim();
    if (inSpec ? trimmed === '```' : trimmed.startsWith('```spec')) {
      inSpec = !inSpec;
    } else if (inSpec) {
      card.add(trimmed);
    } else if (trimmed) {
      prose.push(`${blankLines}${neutralizeBroadcasts(text)}\n`);
      blankLines = '';
    } else {
      blankLines += '\n';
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
    async end(): Promise<{ id: string; markdown: string } | undefined> {
      if (buffer) {
        line(buffer);
      }
      const hasCard = await card.end();
      const last = (await prose.end()).at(-1);
      // A card posts after the text, so the footer goes under it instead. A
      // native stream that ran past the adapter's segment age was continued
      // in a new message, and the id returned is only the last one, so the
      // footer cannot carry the right text there.
      if (
        hasCard ||
        !last ||
        last.endedAt - last.openedAt >= config.streamSegmentMaxAgeMs
      ) {
        return;
      }
      return { id: last.id, markdown: last.markdown };
    },
  };
}
