import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { env } from '@/env';
import { slack } from '../../chat/client';
import { channelContext } from '../../lib/context';
import { spendSlackCall } from '../../lib/slack-budget';
import { input, output } from '../../types/tools/index';
import { assertReadableResource, assertSlackFileHost } from '../slack/utils';
import { canvasIdSchema } from './utils';

export const readCanvasTool = createTool({
  id: 'read_canvas',
  description:
    'Read one Slack canvas as HTML by its canvas id, such as F0123ABCD. Get the id from list_canvases or create_canvas. Use lookup_canvas_sections before a targeted edit. Mentions come back in canvas syntax, ![](@U123) and ![](#C123): copy them unchanged into edits.',
  inputSchema: input({
    canvasId: canvasIdSchema,
  }),
  outputSchema: output({
    canvasId: z.string(),
    title: z.string().optional(),
    html: z.string(),
  }),
  transform: {
    display: {
      input: () => ({ summary: 'reading a canvas' }),
      output: ({ output }) => ({
        summary: output?.title ?? output?.canvasId ?? 'canvas read',
      }),
    },
  },
  execute: async ({ canvasId }, context) => {
    spendSlackCall(context.requestContext);

    const info = await slack.webClient.files.info({ file: canvasId });
    const ctx = channelContext(context.requestContext);
    await assertReadableResource({
      channelIds: [
        ...(info.file?.channels ?? []),
        ...(info.file?.groups ?? []),
        ...(info.file?.ims ?? []),
      ],
      currentThreadId: ctx.threadId,
    });
    const url = info.file?.url_private_download ?? info.file?.url_private;
    if (!url) {
      throw new Error(
        `Could not resolve a content URL for canvas ${canvasId}. It may have been deleted, or the bot may not have access to it.`
      );
    }
    assertSlackFileHost(url);
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${env.SLACK_BOT_TOKEN}` },
    });
    if (!response.ok) {
      throw new Error(`Failed to read canvas ${canvasId}: ${response.status}`);
    }
    // Slack renders a mention as <control><a>@U123</a></control>. Copied into
    // an edit as plain "@U123" it shows as text, so it comes back in the
    // syntax edits take. The line class carries nothing and costs tokens.
    const html = (await response.text())
      .replace(
        /<control\b[^>]*>\s*<a\b[^>]*>([@#][A-Z0-9]+)<\/a>\s*<\/control>/g,
        '![]($1)'
      )
      .replaceAll(' class="line"', '');
    return {
      canvasId,
      title: info.file?.title,
      html,
    };
  },
});
