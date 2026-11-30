import { z } from 'zod';

export interface CanvasTableBlock {
  header: string[];
  rows: string[][];
  type: 'table';
}

export type CanvasBlock =
  | { level: 1 | 2 | 3; markdown: string; text: string; type: 'heading' }
  | { markdown: string; type: 'markdown' }
  | CanvasTableBlock;

export const canvasIdSchema = z
  .string()
  .regex(
    /^F[A-Z0-9]+$/,
    'Must be a bare Slack file id (e.g. F0123ABCD), not a URL or permalink.'
  )
  .describe('Slack canvas id, e.g. F0123ABCD.');

export const tableMatchSchema = z.discriminatedUnion('by', [
  z.object({
    by: z.literal('index'),
    index: z.number().int().min(0).describe('Zero-based table position.'),
  }),
  z.object({
    by: z.literal('section'),
    header: z
      .string()
      .min(1)
      .describe('Text of the heading the table sits under.'),
  }),
  z.object({
    by: z.literal('firstCell'),
    text: z.string().min(1).describe('Text of the first data cell.'),
  }),
]);

export type TableMatch = z.infer<typeof tableMatchSchema>;

export const markdownContentSchema = z.object({
  type: z.literal('markdown').default('markdown'),
  markdown: z
    .string()
    .min(1)
    .describe(
      'Markdown canvas content. Mentions use canvas-specific syntax, not regular message mentions: ![](@USER_ID) for a user, ![](#CHANNEL_ID) for a channel. <@U123> renders as literal plain text in a canvas.'
    ),
});

export const canvasChangeSchema = z.discriminatedUnion('operation', [
  z.object({
    operation: z.literal('insert_after'),
    section_id: z.string().min(1),
    document_content: markdownContentSchema,
  }),
  z.object({
    operation: z.literal('insert_before'),
    section_id: z.string().min(1),
    document_content: markdownContentSchema,
  }),
  z.object({
    operation: z.literal('insert_at_start'),
    document_content: markdownContentSchema,
  }),
  z.object({
    operation: z.literal('insert_at_end'),
    document_content: markdownContentSchema,
  }),
  z.object({
    operation: z.literal('replace'),
    section_id: z.string().min(1).optional(),
    document_content: markdownContentSchema,
  }),
  z.object({
    operation: z.literal('delete'),
    section_id: z.string().min(1),
  }),
]);
