import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { channelContext } from '../../lib/context';
import { spendSlackCall } from '../../lib/slack-budget';
import { display } from '../../lib/tool';
import { canvasIdSchema, readCanvasHtml } from './utils';

export const readCanvasTool = createTool({
  id: 'read_canvas',
  description:
    'Read one Slack canvas as HTML by its canvas id, such as F0123ABCD. Get the id from list_canvases or create_canvas. Use lookup_canvas_sections before a targeted edit, and update_canvas_table to add, remove or rewrite table rows. Mentions come back in canvas syntax, ![](@U123) and ![](#C123): copy them unchanged into edits.',
  inputSchema: z.strictObject({
    canvasId: canvasIdSchema,
  }),
  outputSchema: z.strictObject({
    canvasId: z.string(),
    title: z.string().optional(),
    html: z.string(),
  }),
  transform: display('reading a canvas'),
  execute: async ({ canvasId }, context) => {
    spendSlackCall(context.requestContext);
    const { html, title } = await readCanvasHtml({
      canvasId,
      currentThreadId: channelContext(context.requestContext).threadId,
    });
    return { canvasId, title, html };
  },
});
