import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { env } from '@/env';
import { emoji, image } from '../config';
import { readSandboxImage } from '../lib/media';
import { emojiNameSchema, input, output } from '../types/tools/index';
import { requireSandbox } from '../workspace';

export const uploadEmojiTool = createTool({
  id: 'upload_emoji',
  description:
    'Add a custom Slack emoji. Pass path (a sandbox image file) to upload a new emoji, or aliasFor (an existing emoji name) to create an alias instead. Exactly one of the two is required.',
  inputSchema: input({
    name: emojiNameSchema.describe('The new emoji name, without colons.'),
    path: z
      .string()
      .optional()
      .describe('Sandbox path to the image to upload as a new emoji.'),
    aliasFor: z
      .string()
      .optional()
      .describe(
        'Name of an existing emoji to alias, instead of uploading a new image.'
      ),
  }).refine((value) => Boolean(value.path) !== Boolean(value.aliasFor), {
    message: 'Pass exactly one of path or aliasFor.',
  }),
  outputSchema: output({
    name: z.string(),
  }),
  transform: {
    display: {
      input: () => ({ summary: 'uploading an emoji' }),
    },
  },
  execute: async ({ name, path, aliasFor }, context) => {
    if (!env.EMOJI_PROXY_TOKEN) {
      throw new Error(
        'Emoji upload is not configured. Set EMOJI_PROXY_TOKEN to enable it.'
      );
    }
    const headers = { authorization: `Bearer ${env.EMOJI_PROXY_TOKEN}` };

    let response: Response;
    if (path) {
      const sandbox = await requireSandbox(context.requestContext);
      const { data } = await readSandboxImage({
        maxBytes: image.maxViewBytes,
        path,
        sandbox,
      });
      const form = new FormData();
      form.set('name', name);
      form.set(
        'file',
        new Blob([new Uint8Array(data)]),
        path.split('/').pop() ?? name
      );
      response = await fetch(`${emoji.proxyUrl}/upload`, {
        method: 'POST',
        headers,
        body: form,
      });
    } else {
      response = await fetch(`${emoji.proxyUrl}/alias`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ name, alias_for: aliasFor }),
      });
    }

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(
        `Emoji ${aliasFor ? 'alias' : 'upload'} failed (${response.status}): ${body.slice(0, 300)}`
      );
    }

    return { name };
  },
});
