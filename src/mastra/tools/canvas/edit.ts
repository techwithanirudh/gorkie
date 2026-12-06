import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { channelContext } from '../../lib/context';
import { display } from '../../lib/tool';
import { readableSlackFile } from '../slack/utils';
import { canvasIdSchema, canvasWriteNeedsApproval, editCanvas } from './utils';

const markdownContentSchema = z.object({
  type: z.literal('markdown').default('markdown'),
  markdown: z
    .string()
    .min(1)
    .describe(
      'Markdown canvas content. Mentions use canvas-specific syntax, not regular message mentions: ![](@USER_ID) for a user, ![](#CHANNEL_ID) for a channel. <@U123> renders as literal plain text in a canvas.'
    ),
});

const canvasChangeSchema = z.discriminatedUnion('operation', [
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

export const editCanvasTool = createTool({
  id: 'edit_canvas',
  description:
    'Edit a Slack canvas by applying ordered markdown changes: insert, replace, or delete sections. Use lookup_canvas_sections to find section ids first. Canvas mentions use ![](@USER_ID) and ![](#CHANNEL_ID), not <@U123>. Markdown tables work in inserts. A section id found by text inside a table is one cell: replace changes that cell, delete empties it but leaves the row, and insert next to it does nothing. To add, remove or rewrite table rows use update_canvas_table instead.',
  inputSchema: z.strictObject({
    canvasId: canvasIdSchema,
    changes: z.tuple([canvasChangeSchema]).rest(canvasChangeSchema),
  }),
  requireApproval: canvasWriteNeedsApproval,
  transform: display('editing a canvas'),
  execute: async ({ canvasId, changes }, context) => {
    await readableSlackFile({
      currentThreadId: channelContext(context.requestContext).threadId,
      fileId: canvasId,
    });
    // Slack takes one change per call, so a failure part way says how many
    // already landed and a retry does not repeat them.
    for (const [index, change] of changes.entries()) {
      // biome-ignore lint/performance/noAwaitInLoops: changes apply in order
      await editCanvas({
        applied:
          index === 0 ? undefined : { done: index, total: changes.length },
        canvasId,
        change,
      });
    }
    return { canvasId };
  },
});
