import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { slack } from '../../chat/client';
import { channelContext } from '../../lib/context';
import { rawId } from '../../lib/ids';
import { spendSlackCall } from '../../lib/slack-budget';
import { input, output } from '../../types/tools/index';
import { assertReadableChannel, fileAccess } from '../slack/utils';

const canvasFile = z
  .looseObject({
    id: z.string(),
    title: z.string().optional(),
    name: z.string().optional(),
    created: z.number().optional(),
    updated: z.number().optional(),
    permalink: z.string().optional(),
  })
  .transform((f) => ({
    canvasId: f.id,
    title: f.title || f.name,
    created: f.created,
    updated: f.updated,
    permalink: f.permalink,
  }));

export const listCanvasesTool = createTool({
  id: 'list_canvases',
  description:
    'List one page of Slack canvases, optionally filtered by title. Channel scope defaults to the current channel. Workspace scope lists only canvases read_canvas can open here: those shared in a public channel or this conversation, and standalone ones made in this thread. The rest are left out, so a page can come back short or empty while nextPage is set. Use Slack code mode for exhaustive pagination or further filtering.',
  inputSchema: input({
    query: z
      .string()
      .min(1)
      .optional()
      .describe('Case-insensitive title filter.'),
    scope: z
      .enum(['channel', 'workspace'])
      .default('channel')
      .describe(
        'Use channel for the current or specified channel, or workspace for every canvas you can read.'
      ),
    channelId: z
      .string()
      .optional()
      .describe(
        'Channel id (slack:C...) to use instead of the current channel. Only valid with channel scope.'
      ),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    page: z.coerce.number().int().min(1).default(1),
  }).refine(({ scope, channelId }) => !(scope === 'workspace' && channelId), {
    message: 'channelId cannot be used with workspace scope.',
    path: ['channelId'],
  }),
  outputSchema: output({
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
    note: z.string().optional(),
  }),
  transform: {
    display: {
      input: () => ({ summary: 'listing canvases' }),
    },
  },
  execute: async ({ query, scope, channelId, limit, page }, context) => {
    const id =
      scope === 'workspace'
        ? undefined
        : (channelId ?? channelContext(context.requestContext).channelId);
    if (scope === 'channel' && !id) {
      throw new Error('No channel to list canvases from.');
    }
    const currentThreadId = channelContext(context.requestContext).threadId;
    if (id) {
      await assertReadableChannel({ channelId: id, currentThreadId });
    }

    spendSlackCall(context.requestContext);

    const response = await slack.webClient.files.list({
      types: 'canvas',
      count: limit,
      page,
      ...(id ? { channel: rawId(id) } : {}),
    });
    const matches = (response.files ?? []).filter(
      (file) =>
        !query ||
        (file.title || file.name)?.toLowerCase().includes(query.toLowerCase())
    );
    // The channel filter already limits channel scope to a readable channel.
    const access = id
      ? matches.map(() => 'readable')
      : await fileAccess({ currentThreadId, files: matches });
    const canvases = matches
      .filter((_, index) => access[index] === 'readable')
      .map((file) => canvasFile.parse(file));
    const unchecked = access.filter((entry) => entry === 'unchecked').length;
    const nextPage =
      response.paging?.page &&
      response.paging.pages &&
      response.paging.page < response.paging.pages
        ? response.paging.page + 1
        : undefined;

    return {
      scope,
      channelId: id,
      canvases,
      nextPage,
      note: unchecked
        ? `${unchecked} more could not be checked for access and were left out. Call this page again before saying a canvas does not exist.`
        : undefined,
    };
  },
});
