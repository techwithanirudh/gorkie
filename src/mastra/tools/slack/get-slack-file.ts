import { fetchSlackFile } from '@chat-adapter/slack/api';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { env } from '@/env';
import { channelContext } from '../../lib/context';
import { formatBytes } from '../../lib/media';
import { spendSlackCall } from '../../lib/slack-budget';
import { sh } from '../../lib/utils';
import { commandExitSchema } from '../../types';
import { input, output } from '../../types/tools/index';
import { sandboxPath as p, requireSandbox } from '../../workspace';
import { downloadEmoji } from './emoji';
import { assertSlackFileHost, readableSlackFile, safeFilename } from './utils';

export const getSlackFileTool = createTool({
  id: 'get_slack_file',
  description:
    'Download a Slack file or custom emoji into the thread sandbox and return its saved path. Pass :emoji-name: for a custom emoji. Pass a Slack file id such as F0123ABCD, or a Slack file permalink containing one. Use fetch_url for web URLs and read_canvas for canvases. Use view_image with the saved path when you need to inspect an image.',
  inputSchema: input({
    file: z
      .string()
      .min(1)
      .describe(
        'Slack file id, file permalink, or custom emoji shortcode such as :party-parrot:.'
      ),
    filename: z.string().optional().describe('Optional name to save it as.'),
  }),
  outputSchema: output({
    path: z.string(),
    filename: z.string(),
    mimeType: z.string().optional(),
    size: z.number(),
  }),
  transform: {
    display: {
      input: () => ({ summary: 'downloading a Slack file' }),
    },
  },
  execute: async ({ file, filename }, context) => {
    const sandbox = await requireSandbox(context.requestContext);

    if (/^:[^:]+:(?::skin-tone-[2-6]:)?$/.test(file.trim())) {
      return downloadEmoji({
        shortcode: file,
        filename,
        sandbox,
        requestContext: context.requestContext,
        signal: context.abortSignal,
      });
    }

    const fileId = /\bF[A-Z0-9]{6,}\b/.exec(file)?.[0];
    if (!fileId) {
      throw new Error(
        `Not a Slack file id: "${file}". Pass a Slack file id like F0123ABCD (or a Slack file permalink that contains one). get_slack_file only downloads Slack files; use fetch_url for arbitrary web URLs.`
      );
    }

    spendSlackCall(context.requestContext);

    const fileInfo = await readableSlackFile({
      currentThreadId: channelContext(context.requestContext).threadId,
      fileId,
    });
    const url = fileInfo.url_private_download ?? fileInfo.url_private;
    if (!url) {
      throw new Error(
        `Could not resolve a download URL for Slack file ${fileId}. It may have been deleted, or the bot may not have access to it.`
      );
    }
    // Slack names every pasted screenshot image.png, so the id keeps them apart.
    const defaultName = fileInfo.name ? `${fileId}-${fileInfo.name}` : fileId;
    const name = safeFilename({
      name: filename ?? defaultName,
      fallback: 'slack-file',
    });
    const path = p('downloads', name);
    await sandbox.retryOnDead(() => sandbox.e2b.files.makeDir(p('downloads')));
    // Keyed by file id, so a partial download never resumes into another file
    // saved under the same name.
    const partPath = p('downloads', `${fileId}.part`);
    const nextPath = p('downloads', `${fileId}.next`);
    const mergePath = p('downloads', `${fileId}.merge`);
    const formatResult = (size: number) => ({
      path,
      filename: name,
      mimeType: fileInfo.mimetype,
      size,
    });
    const commitDownload = async () => {
      await sandbox.retryOnDead(async () => {
        await sandbox.e2b.files.remove(path).catch(() => undefined);
        await sandbox.e2b.files.rename(partPath, path);
        await sandbox.e2b.files.remove(nextPath).catch(() => undefined);
        await sandbox.e2b.files.remove(mergePath).catch(() => undefined);
      });
    };
    assertSlackFileHost(url);
    const expectedSize = fileInfo.size;

    // Only the default name holds the file id. A file under a chosen name can be
    // a different one of the same size.
    if (!filename && expectedSize !== undefined) {
      const existing = await sandbox
        .retryOnDead(() => sandbox.e2b.files.getInfo(path))
        .catch(() => undefined);
      if (existing?.size === expectedSize) {
        return formatResult(expectedSize);
      }
    }

    if (expectedSize === 0) {
      await sandbox.retryOnDead(() =>
        sandbox.e2b.commands.run(`rm -f ${sh(path)} && : > ${sh(path)}`)
      );
      return formatResult(expectedSize);
    }

    const existingPart = await sandbox
      .retryOnDead(() => sandbox.e2b.files.getInfo(partPath))
      .catch(() => undefined);
    const resumeAt = existingPart?.size ?? 0;
    if (expectedSize !== undefined && resumeAt === expectedSize) {
      await commitDownload();
      return formatResult(expectedSize);
    }

    const resumeOffset =
      expectedSize !== undefined && resumeAt < expectedSize ? resumeAt : 0;
    const response = await fetchSlackFile({
      fetch: Object.assign(
        (input: URL | RequestInfo, init?: RequestInit) => {
          const requestHeaders = new Headers(init?.headers);
          if (resumeOffset > 0) {
            requestHeaders.set('range', `bytes=${resumeOffset}-`);
          }
          return fetch(input, {
            ...init,
            headers: requestHeaders,
            signal: context.abortSignal,
          });
        },
        { preconnect: fetch.preconnect }
      ),
      token: env.SLACK_BOT_TOKEN,
      url,
    });
    // fetchSlackFile throws on a non-2xx, but a server that ignores the range
    // answers 200 with the whole file, which must replace the part, not extend it.
    const resumed = response.status === 206;
    if (!response.body) {
      throw new Error('Slack file response did not include a body.');
    }

    let downloadedSize = 0;
    // Not wrapped in retryOnDead: a ReadableStream is single-use, so a retry
    // would re-pipe an already-locked stream (and double-count the size). A
    // dead sandbox mid-download surfaces as an error; the next call resumes
    // from the `.part` file instead.
    await sandbox.e2b.files.write(
      resumed ? nextPath : partPath,
      response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            context.abortSignal?.throwIfAborted();
            downloadedSize += chunk.byteLength;
            controller.enqueue(chunk);
          },
        })
      ),
      { signal: context.abortSignal, useOctetStream: true }
    );
    context.abortSignal?.throwIfAborted();

    if (resumed) {
      await sandbox
        .retryOnDead(() =>
          sandbox.e2b.commands.run(
            `cat ${sh(partPath)} ${sh(nextPath)} > ${sh(mergePath)} && mv ${sh(mergePath)} ${sh(partPath)} && rm -f ${sh(nextPath)}`
          )
        )
        .catch((error: unknown) => {
          const exit = commandExitSchema.safeParse(error);
          if (!exit.success) {
            throw error;
          }
          throw new Error(
            `Failed to merge resumed download: ${exit.data.stderr}`,
            { cause: error }
          );
        });
    }

    const finalPart = await sandbox.retryOnDead(() =>
      sandbox.e2b.files.getInfo(partPath)
    );
    if (expectedSize !== undefined && finalPart.size !== expectedSize) {
      throw new Error(
        `Downloaded ${formatBytes(finalPart.size)} but expected ${formatBytes(expectedSize)}.`
      );
    }
    await commitDownload();

    return formatResult(expectedSize ?? downloadedSize);
  },
});
