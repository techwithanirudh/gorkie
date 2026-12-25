import { streamCard } from '@json-render/chat';
import type { Thread } from 'chat';
import { activity as config } from '../config';
import { logger } from '../lib/logger';
import { button, linkButton, patchLine, type Segment } from '../types/answer';
import { neutralizeBroadcasts } from './message';

export const followUpActionPrefix = 'follow_up:';

// A backtick after the opening run makes the line inline code, not a fence.
const codeFence = /^\s*`{3,}[^`]*$/;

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

// The answer text as Slack messages: prose streams into a message that moves
// on before Slack's 12,000-character limit, and a ```spec block becomes a card.
// Not json-render's createMixedStreamParser, which drops blank prose lines.
export function answerStream({ thread }: { thread: Thread }) {
  let patches: ReadableStreamDefaultController<string> | undefined;
  const lines = new ReadableStream<string>({
    start(controller) {
      patches = controller;
    },
    // streamCard cancels this when Slack refuses the card mid-answer, and a
    // cancelled stream throws on every later enqueue and close.
    cancel() {
      patches = undefined;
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
    if (!openFence && codeFence.test(text)) {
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
      if (codeFence.test(line)) {
        openFence = openFence ? undefined : line.trim();
      }
    }
    segmentChars += chunk.length;
  };
  const pushText = (text: string) => {
    if (text.length > config.maxMessageChars) {
      // The u flag counts an emoji as one character and length counts it as two.
      for (const piece of text.match(
        new RegExp(`[\\s\\S]{1,${config.answerSplitChars / 2}}`, 'gu')
      ) ?? []) {
        pushText(piece);
      }
      return;
    }
    if (segmentChars + text.length > config.maxMessageChars) {
      endSegment();
    }
    const lineEnd = text.indexOf('\n');
    if (segmentChars >= config.answerSplitChars && lineEnd !== -1) {
      write(text.slice(0, lineEnd + 1));
      endSegment();
      write(text.slice(lineEnd + 1));
      return;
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
      if (trimmed) {
        logger.warn('[card] dropped a line that is not a patch', {
          line: trimmed.slice(0, 200),
          threadId: thread.id,
        });
      }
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
    }).catch((error: unknown) => {
      logger.warn('[card] the card did not render', {
        error,
        threadId: thread.id,
      });
    });
  };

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
    async end(): Promise<{ id: string; markdown: string } | undefined> {
      if (buffer) {
        line(buffer);
      }
      patches?.close();
      await card;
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
