import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { slack } from '../../chat/client';
import { channelContext } from '../../lib/context';
import { rawId } from '../../lib/ids';
import { spendSlackCall } from '../../lib/slack-budget';
import { display } from '../../lib/tool';
import { assertReadableChannel } from '../slack/utils';

export const listCanvasesTool = createTool({
  id: 'list_canvases',
  description:
    'List one page of Slack canvases visible to the bot, optionally filtered by title. Channel scope defaults to the current channel. Workspace scope includes standalone canvases and canvases from other accessible channels. Use Slack code mode for exhaustive pagination or further filtering.',
  inputSchema: z
    .strictObject({
      query: z
        .string()
        .min(1)
        .optional()
        .describe('Case-insensitive title filter.'),
      scope: z
        .enum(['channel', 'workspace'])
        .default('channel')
        .describe(
          'Use channel for the current or specified channel, or workspace for all accessible canvases.'
        ),
      channelId: z
        .string()
        .optional()
        .describe(
          'Channel id (slack:C...) to use instead of the current channel. Only valid with channel scope.'
        ),
      limit: z.coerce.number().int().min(1).max(100).default(20),
      page: z.coerce.number().int().min(1).default(1),
    })
    .refine(({ scope, channelId }) => !(scope === 'workspace' && channelId), {
      message: 'channelId cannot be used with workspace scope.',
      path: ['channelId'],
    }),
  outputSchema: z.strictObject({
    scope: z.enum(['channel', 'workspace']),
    channelId: z.string().optional(),
    canvases: z.array(
      z.strictObject({
        canvasId: z.string(),
        title: z.string().optional(),
        created: z.number().optional(),
        updated: z.number().optional(),
        permalink: z.string().optional(),
      })
    ),
    nextPage: z.number().optional(),
  }),
  transform: display('listing canvases'),
  execute: async ({ query, scope, channelId, limit, page }, context) => {
    const ctx = channelContext(context?.requestContext);
    const id = scope === 'workspace' ? undefined : (channelId ?? ctx.channelId);
    if (scope === 'channel' && !id) {
      throw new Error('No channel to list canvases from.');
    }
    if (id) {
      await assertReadableChannel({
        channelId: id,
        currentThreadId: ctx.threadId,
      });
    }

    spendSlackCall(context?.requestContext);

    const response = await slack.webClient.files.list({
      types: 'canvas',
      count: limit,
      page,
      channel: id && rawId(id),
    });
    const canvases = (response.files ?? []).flatMap((file) => {
      const title = file.title || file.name;
      const matches =
        !query || title?.toLowerCase().includes(query.toLowerCase());
      return file.id && matches
        ? [
            {
              canvasId: file.id,
              title,
              created: file.created,
              updated: file.updated,
              permalink: file.permalink,
            },
          ]
        : [];
    });
    const { page: current = 0, pages = 0 } = response.paging ?? {};
    return {
      scope,
      channelId: id,
      canvases,
      nextPage: current && current < pages ? current + 1 : undefined,
    };
  },
});
