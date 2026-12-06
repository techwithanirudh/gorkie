import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { slack } from '../../chat/client';
import { channelContext } from '../../lib/context';
import { chatChannelId, rawId } from '../../lib/ids';
import { slackError } from '../../lib/slack-error';
import { display } from '../../lib/tool';

function assertCurrentChannel({
  channelId,
  current,
}: {
  channelId: string;
  current: string | undefined;
}): void {
  if (!current) {
    throw new Error('No current Slack channel to compare against.');
  }
  if (rawId(channelId) !== rawId(current)) {
    throw new Error(
      'Can only manage canvases for the current channel, not other channels.'
    );
  }
}

export const createCanvasTool = createTool({
  id: 'create_canvas',
  description:
    'Create either a standalone Slack canvas or the Canvas tab for a channel. A channel canvas defaults to the current channel and fails if that channel already has one. A standalone canvas can optionally be shared with the current channel. Canvas markdown uses ![](@USER_ID) for user mentions and ![](#CHANNEL_ID) for channel mentions. Regular Slack message syntax such as <@U123> and <#C123> renders as literal text in a canvas.',
  inputSchema: z.strictObject({
    mode: z.enum(['standalone', 'channel']).default('standalone'),
    title: z.string().min(1).optional(),
    channelId: z
      .string()
      .optional()
      .describe(
        'Current channel id (slack:C...). For channel mode, defaults to the current channel. For standalone mode, shares the new canvas into that channel.'
      ),
    markdown: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Initial canvas content as Markdown. For a user mention, write ![](@U123ABC). For a channel mention, write ![](#C123ABC). Do not write <@U123ABC> or <#C123ABC>; message mention syntax renders as literal text in canvases.'
      ),
  }),
  transform: display('writing a canvas'),
  execute: async ({ mode, title, channelId, markdown }, context) => {
    const ctx = channelContext(context.requestContext);
    const target =
      mode === 'channel' ? (channelId ?? ctx.channelId) : channelId;
    if (target) {
      assertCurrentChannel({ channelId: target, current: ctx.channelId });
    }
    // The Web API client drops undefined arguments.
    const content = {
      title,
      document_content: markdown
        ? { type: 'markdown' as const, markdown }
        : undefined,
    };
    if (mode === 'standalone') {
      const { canvas_id } = await slack.webClient.canvases.create({
        ...content,
        channel_id: target ? rawId(target) : undefined,
      });
      if (!canvas_id) {
        throw new Error('Slack created the canvas without returning its id.');
      }
      return {
        mode,
        canvasId: canvas_id,
        channelId: target ? chatChannelId(target) : undefined,
      };
    }
    if (!target) {
      throw new Error('No channel to create a channel canvas for.');
    }
    const { canvas_id } = await slack.webClient.conversations.canvases
      .create({ ...content, channel_id: rawId(target) })
      .catch((error: unknown) => {
        if (slackError(error) === 'channel_canvas_already_exists') {
          throw new Error(
            `${target} already has a canvas. Use edit_canvas to change it instead.`,
            { cause: error }
          );
        }
        throw error;
      });
    if (!canvas_id) {
      throw new Error(
        'Slack created the channel canvas without returning its id.'
      );
    }
    return { mode, channelId: chatChannelId(target), canvasId: canvas_id };
  },
});
