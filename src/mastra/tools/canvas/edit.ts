import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { slack } from '../../chat/client';
import { channelContext } from '../../lib/context';
import { rawId } from '../../lib/ids';
import { slackError } from '../../lib/slack-error';
import { input, output } from '../../types/tools/index';
import { assertReadableResource } from '../slack/utils';
import { canvasIdSchema } from './utils';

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
    'Edit a Slack canvas by applying ordered markdown changes: insert, replace, or delete sections. Use lookup_canvas_sections to find section ids first. Canvas mentions use ![](@USER_ID) and ![](#CHANNEL_ID), not <@U123>. Markdown tables work in inserts. A table cell id can only be replaced (one cell); to add or remove table rows, read the canvas and replace the whole canvas (replace with no section_id) with the new table.',
  inputSchema: input({
    canvasId: canvasIdSchema,
    changes: z.tuple([canvasChangeSchema]).rest(canvasChangeSchema),
  }),
  outputSchema: output({ canvasId: z.string() }),
  requireApproval: async ({ canvasId }, ctx) => {
    const { channelId } = channelContext(ctx?.requestContext);
    const info = await slack.webClient.files
      .info({ file: canvasId })
      .catch(() => undefined);
    const shared = [
      ...(info?.file?.channels ?? []),
      ...(info?.file?.groups ?? []),
      ...(info?.file?.ims ?? []),
    ];
    return !(
      channelId &&
      shared.length > 0 &&
      shared.every((id) => id === rawId(channelId))
    );
  },
  transform: {
    display: {
      input: () => ({ summary: 'editing a canvas' }),
      output: ({ output }) => ({
        summary: `edited canvas ${output?.canvasId ?? ''}`,
      }),
    },
  },
  execute: async ({ canvasId, changes }, context) => {
    const info = await slack.webClient.files.info({ file: canvasId });
    const ctx = channelContext(context.requestContext);
    // A canvas shared only in this DM is listed under `ims`, and the approval
    // check above counts it too.
    await assertReadableResource({
      channelIds: [
        ...(info.file?.channels ?? []),
        ...(info.file?.groups ?? []),
        ...(info.file?.ims ?? []),
      ],
      currentThreadId: ctx.threadId,
    });
    // Slack takes one change per call, so a failure part way says how many
    // already landed and a retry does not repeat them.
    for (const [index, change] of changes.entries()) {
      // biome-ignore lint/performance/noAwaitInLoops: changes apply in order
      await slack.webClient.canvases
        .edit({ canvas_id: canvasId, changes: [change] })
        .catch((error: unknown) => {
          const applied =
            index === 0
              ? ''
              : ` Applied ${index} of ${changes.length} changes before that, don't repeat them.`;
          if (slackError(error) === 'restricted_action') {
            throw new Error(
              `Can't edit canvas ${canvasId}: only read access, not write. This canvas's sharing settings need to grant the bot write access (its owner can do this from the canvas's "Manage access" menu in Slack), the canvases:write scope alone isn't enough.${applied}`,
              { cause: error }
            );
          }
          if (index === 0) {
            throw error;
          }
          throw new Error(`Slack refused change ${index + 1}.${applied}`, {
            cause: error,
          });
        });
    }
    return { canvasId };
  },
});
