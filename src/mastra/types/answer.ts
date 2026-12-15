import type { SentMessage } from 'chat';
import { z } from 'zod';

export const patchLine = z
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

export const button = z.looseObject({
  type: z.literal('Button'),
  props: z.looseObject({ label: z.string() }),
});

export const linkButton = z.looseObject({
  type: z.literal('LinkButton'),
  props: z.looseObject({ url: z.string() }),
});

export interface Segment {
  close: () => void;
  enqueue: (text: string) => void;
  message: Promise<SentMessage>;
  openedAt: number;
  text: string;
}
