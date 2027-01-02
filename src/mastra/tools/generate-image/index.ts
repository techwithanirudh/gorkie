import { createTool } from '@mastra/core/tools';
import { APICallError, type FilePart, generateText } from 'ai';
import { z } from 'zod';
import { image } from '../../config';
import { readSandboxImage, viewableImageType } from '../../lib/media';
import { imageModel } from '../../providers';
import { input, output } from '../../types/tools/index';
import { sandboxPath as p, requireSandbox } from '../../workspace';
import type { DaytonaSandbox } from '../../workspace/daytona/sandbox';
import { SandboxFilesystem } from '../../workspace/filesystem';

export const generateImageTool = createTool({
  id: 'generate_image',
  description:
    'Generate or edit AI images. With just a prompt it generates from scratch. Pass referenceImages (sandbox file paths to existing images) to edit them instead: change something, add something, restyle, or combine several. Write results into the sandbox downloads/ directory. Use upload_file afterward to send them to Slack (defaults to the current thread; pass target for elsewhere) or process them first (resize, composite, edit) with other sandbox tools.',
  inputSchema: input({
    prompt: z
      .string()
      .min(1)
      .max(1500)
      .describe('What to generate, or how to edit the reference images.'),
    n: z
      .number()
      .int()
      .min(1)
      .max(4)
      .default(1)
      .describe(
        'How many images to generate. Ignored when referenceImages is set.'
      ),
    referenceImages: z
      .array(z.string())
      .max(4)
      .optional()
      .describe(
        'Sandbox paths of existing images to edit or combine instead of generating from scratch.'
      ),
  }),
  outputSchema: output({
    prompt: z.string(),
    paths: z.array(z.string()),
    note: z.string().optional(),
  }),
  transform: {
    display: {
      input: () => ({ summary: 'creating an image' }),
    },
  },
  execute: async ({ prompt, n, referenceImages }, context) => {
    const sandbox = await requireSandbox(context.requestContext);

    const requests = await Promise.allSettled(
      Array.from({ length: referenceImages?.length ? 1 : n }, () =>
        requestImages({
          abortSignal: context.abortSignal,
          prompt,
          referenceImages: referenceImages ?? [],
          sandbox,
        })
      )
    );
    const generated = requests.flatMap((request) =>
      request.status === 'fulfilled' ? request.value : []
    );
    const failed = requests.filter((request) => request.status === 'rejected');
    if (generated.length === 0) {
      throw failed[0]?.reason;
    }

    await sandbox.retryOnDead(() => sandbox.vm.files.makeDir(p('downloads')));

    const batch =
      context.agent?.toolCallId.replace(/[^\w-]/g, '').slice(-8) ||
      Date.now().toString(36);
    const paths = await Promise.all(
      generated.map(async ({ data, mediaType }, index) => {
        const ext = mediaType.replace('image/', '');
        const path = p(
          'downloads',
          `gorkie-image-${batch}-${index + 1}.${ext}`
        );
        await sandbox.retryOnDead(() =>
          sandbox.vm.files.write(path, new Uint8Array(data).buffer)
        );
        return path;
      })
    );

    return {
      prompt,
      paths,
      ...(failed.length > 0
        ? {
            note: `${failed.length} of ${n} images failed: ${failed[0]?.reason}`,
          }
        : {}),
    };
  },
});

async function requestImages({
  abortSignal,
  prompt,
  referenceImages,
  sandbox,
}: {
  abortSignal?: AbortSignal;
  prompt: string;
  referenceImages: string[];
  sandbox: DaytonaSandbox;
}): Promise<{ data: Buffer; mediaType: string }[]> {
  const filesystem = new SandboxFilesystem(sandbox);
  const references = await Promise.all(
    referenceImages.map(async (path) =>
      readSandboxImage({
        maxBytes: image.maxEditBytes,
        path: await filesystem.realpath(path),
        sandbox,
      })
    )
  );

  const timeout = AbortSignal.timeout(image.requestTimeoutMs);
  try {
    const result = await generateText({
      model: imageModel,
      maxRetries: 0,
      abortSignal: abortSignal
        ? AbortSignal.any([abortSignal, timeout])
        : timeout,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            ...references.map(
              ({ data, mediaType }): FilePart => ({
                type: 'file',
                data,
                mediaType,
              })
            ),
          ],
        },
      ],
    });
    const generated = result.files.flatMap((file) => {
      const data = Buffer.from(file.uint8Array);
      const mediaType = viewableImageType(data);
      return mediaType ? [{ data, mediaType }] : [];
    });
    if (generated.length === 0) {
      throw new Error(
        `The image model returned no image${result.text ? `. It said: ${result.text.slice(0, 300)}` : '.'}`
      );
    }
    return generated;
  } catch (error) {
    if (APICallError.isInstance(error)) {
      if (
        error.statusCode === 429 &&
        error.responseBody?.includes('spending limit')
      ) {
        throw new Error(
          'Hack Club image generation is blocked by its upstream spending limit. Do not retry or wait and retry. Tell the user the provider needs its spending limit restored before image generation can work.',
          { cause: error }
        );
      }
      if (
        error.statusCode === 404 ||
        error.responseBody?.includes('not a valid model ID')
      ) {
        throw new Error(
          `Image model unavailable (${error.statusCode} for "${imageModel.modelId}"). Do not retry, and do not wait and retry. Tell the user image generation is currently down.`,
          { cause: error }
        );
      }
    }
    throw error;
  }
}
