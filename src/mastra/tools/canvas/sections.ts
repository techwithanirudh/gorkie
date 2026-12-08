import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { slack } from '../../chat/client';
import { channelContext } from '../../lib/context';
import { spendSlackCall } from '../../lib/slack-budget';
import { display } from '../../lib/tool';
import { readableSlackFile } from '../slack/utils';
import { canvasIdSchema } from './utils';

export const lookupCanvasSectionsTool = createTool({
  id: 'lookup_canvas_sections',
  description:
    'Find section ids in one Slack canvas by header type, contained text, or both. Use this before edit_canvas when changing a specific section rather than replacing the whole canvas. Text inside a table matches one cell: that id can only be replaced, which changes that cell. Deleting it empties the cell and leaves the row, and inserting next to it does nothing, so change rows with update_canvas_table.',
  inputSchema: z
    .strictObject({
      canvasId: canvasIdSchema,
      sectionTypes: z
        .tuple([z.enum(['any_header', 'h1', 'h2', 'h3'])])
        .rest(z.enum(['any_header', 'h1', 'h2', 'h3']))
        .optional(),
      containsText: z.string().min(1).optional(),
    })
    .refine(({ sectionTypes, containsText }) => sectionTypes || containsText, {
      message: 'Provide sectionTypes, containsText, or both.',
    }),
  outputSchema: z.strictObject({
    canvasId: z.string(),
    sections: z.array(z.unknown()),
  }),
  transform: display('finding canvas sections'),
  execute: async ({ canvasId, sectionTypes, containsText }, context) => {
    spendSlackCall(context.requestContext);

    await readableSlackFile({
      currentThreadId: channelContext(context.requestContext).threadId,
      fileId: canvasId,
    });

    // The input refine guarantees one of the two; this only narrows the type.
    // An undefined contains_text is dropped when the criteria are serialized.
    const criteria = sectionTypes
      ? { section_types: sectionTypes, contains_text: containsText }
      : containsText && { contains_text: containsText };
    if (!criteria) {
      throw new Error('Provide sectionTypes, containsText, or both.');
    }
    const response = await slack.webClient.canvases.sections.lookup({
      canvas_id: canvasId,
      criteria,
    });
    return { canvasId, sections: response.sections ?? [] };
  },
});
