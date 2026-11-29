import { posix } from 'node:path';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { image } from '../config';
import { readSandboxImage } from '../lib/media';
import { input, output } from '../types/tools/index';
import { requireSandbox } from '../workspace';

export const viewImageTool = createTool({
  id: 'view_image',
  description:
    'Look at an image in the sandbox (png, jpeg, gif, webp) so you can actually see it. Pass just the path. This is how you view an image: read_file with an encoding returns text or base64, which you cannot see.',
  inputSchema: input({
    path: z.string().min(1).describe('Sandbox path to the image file.'),
  }),
  outputSchema: output({
    path: z.string(),
    mediaType: z.string(),
    data: z.string(),
  }),
  transform: {
    display: {
      input: ({ input }) => ({
        summary: `looking at ${input?.path ? posix.basename(input.path) : 'an image'}`,
      }),
      output: ({ output: out }) => ({
        summary: `viewed ${out?.path.split('/').at(-1) ?? 'image'}`,
      }),
    },
  },
  // Surface the bytes as a native media part the model can see, mirroring
  // Mastra read_file's media handling. moveToolImages then relocates it into a
  // user message, since the OpenAI-compatible gateways drop media in tool
  // results.
  toModelOutput: (out) => ({
    type: 'content',
    value: [
      { type: 'text', text: `${out.path} (${out.mediaType})` },
      { type: 'media', data: out.data, mediaType: out.mediaType },
    ],
  }),
  execute: async ({ path }, context) => {
    const sandbox = await requireSandbox(context.requestContext);
    const { data, mediaType } = await readSandboxImage({
      maxBytes: image.maxViewBytes,
      path,
      sandbox,
    });
    return {
      path,
      mediaType,
      data: data.toString('base64'),
    };
  },
});
