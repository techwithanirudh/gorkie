import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { env } from '@/env';
import { emoji } from '../config';
import { input, output } from '../types/tools/index';

export const removeEmojiTool = createTool({
  id: 'remove_emoji',
  description:
    'Delete a custom Slack emoji that was added with upload_emoji. Emoji added any other way cannot be removed: those need a workspace admin.',
  inputSchema: input({
    name: z
      .string()
      .regex(
        /^[a-z0-9_+-]+$/,
        'Emoji names are lowercase letters, numbers, dashes, and underscores only, no spaces or colons.'
      )
      .describe('The emoji name to delete, without colons.'),
  }),
  outputSchema: output({
    name: z.string(),
  }),
  transform: {
    display: {
      input: () => ({ summary: 'removing an emoji' }),
    },
  },
  execute: async ({ name }) => {
    if (!env.EMOJI_PROXY_TOKEN) {
      throw new Error(
        'Emoji removal is not configured. Set EMOJI_PROXY_TOKEN to enable it.'
      );
    }

    const response = await fetch(`${emoji.proxyUrl}/remove`, {
      method: 'DELETE',
      headers: {
        authorization: `Bearer ${env.EMOJI_PROXY_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name }),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(
        `Emoji removal failed (${response.status}): ${body.slice(0, 300)}`
      );
    }

    return { name };
  },
});
