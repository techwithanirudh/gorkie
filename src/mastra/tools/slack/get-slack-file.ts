import { fetchSlackFile } from '@chat-adapter/slack/api';
import { createTool } from '@mastra/core/tools';
import type { E2BSandbox } from '@mastra/e2b';
import { z } from 'zod';
import { env } from '@/env';
import { channelContext } from '../../lib/context';
import { formatBytes } from '../../lib/media';
import { spendSlackCall } from '../../lib/slack-budget';
import { display } from '../../lib/tool';
import { sh } from '../../lib/utils';
import { commandExitSchema } from '../../types/sandbox';
import { sandboxPath as p, requireSandbox } from '../../workspace';
import { downloadEmoji } from './emoji';
import {
  countBytes,
  readableSlackFile,
  safeFilename,
  slackFileUrl,
} from './utils';

// Writes the response into `${path}.part`, or appends it there when resuming,
// and returns the bytes received.
async function fetchInto({
  path,
  resumeOffset,
  sandbox,
  signal,
  url,
}: {
  path: string;
  resumeOffset: number;
  sandbox: E2BSandbox;
  signal: AbortSignal | undefined;
  url: string;
}): Promise<number> {
  const partPath = `${path}.part`;
  const nextPath = `${path}.next`;
  const mergePath = `${path}.merge`;
  const response = await fetchSlackFile({
    fetch: Object.assign(
      (input: URL | RequestInfo, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        if (resumeOffset > 0) {
          headers.set('range', `bytes=${resumeOffset}-`);
        }
        return fetch(input, { ...init, headers, signal });
      },
      { preconnect: fetch.preconnect }
    ),
    token: env.SLACK_BOT_TOKEN,
    url,
  });
  // fetchSlackFile throws on a non-2xx, but a server that ignores the range
  // answers 200 with the whole file, which must not be appended.
  if (resumeOffset > 0 && response.status !== 206) {
    throw new Error(`Failed to download Slack file: ${response.status}`);
  }
  if (!response.body) {
    throw new Error('Slack file response did not include a body.');
  }

  const downloaded = countBytes(signal);
  // Not wrapped in retryOnDead: a ReadableStream is single-use, so a retry
  // would re-pipe an already-locked stream (and double-count the size). A
  // dead sandbox mid-download surfaces as an error; the next call resumes
  // from the `.part` file instead.
  await sandbox.e2b.files.write(
    resumeOffset > 0 ? nextPath : partPath,
    response.body.pipeThrough(downloaded.stream),
    { signal, useOctetStream: true }
  );
  signal?.throwIfAborted();

  if (resumeOffset > 0) {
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

  return downloaded.counter.bytes;
}

// Downloads into `${path}.part` and resumes from it with a Range request, so a
// retry after an interrupted download fetches only the missing tail.
async function download({
  expectedSize,
  path,
  sandbox,
  signal,
  url,
}: {
  expectedSize: number | undefined;
  path: string;
  sandbox: E2BSandbox;
  signal: AbortSignal | undefined;
  url: string;
}): Promise<number> {
  const partPath = `${path}.part`;
  const nextPath = `${path}.next`;
  const mergePath = `${path}.merge`;
  const commit = async () => {
    await sandbox.retryOnDead(async () => {
      await sandbox.e2b.files.remove(path).catch(() => undefined);
      await sandbox.e2b.files.rename(partPath, path);
      await sandbox.e2b.files.remove(nextPath).catch(() => undefined);
      await sandbox.e2b.files.remove(mergePath).catch(() => undefined);
    });
  };
  const existingFinal = await sandbox
    .retryOnDead(() => sandbox.e2b.files.getInfo(path))
    .catch(() => undefined);
  if (expectedSize !== undefined && existingFinal?.size === expectedSize) {
    return expectedSize;
  }
  if (expectedSize === 0) {
    await sandbox.retryOnDead(() =>
      sandbox.e2b.commands.run(`rm -f ${sh(path)} && : > ${sh(path)}`)
    );
    return expectedSize;
  }

  const existingPart = await sandbox
    .retryOnDead(() => sandbox.e2b.files.getInfo(partPath))
    .catch(() => undefined);
  const resumeAt = existingPart?.size ?? 0;
  if (expectedSize !== undefined && resumeAt === expectedSize) {
    await commit();
    return expectedSize;
  }
  if (expectedSize !== undefined && resumeAt > expectedSize) {
    await sandbox.retryOnDead(() =>
      sandbox.e2b.files.remove(partPath).catch(() => undefined)
    );
  }
  await sandbox.retryOnDead(async () => {
    await sandbox.e2b.files.remove(nextPath).catch(() => undefined);
    await sandbox.e2b.files.remove(mergePath).catch(() => undefined);
  });

  const downloaded = await fetchInto({
    path,
    resumeOffset:
      expectedSize !== undefined && resumeAt < expectedSize ? resumeAt : 0,
    sandbox,
    signal,
    url,
  });

  const finalPart = await sandbox.retryOnDead(() =>
    sandbox.e2b.files.getInfo(partPath)
  );
  if (expectedSize !== undefined && finalPart.size !== expectedSize) {
    throw new Error(
      `Downloaded ${formatBytes(finalPart.size)} but expected ${formatBytes(expectedSize)}.`
    );
  }
  await commit();
  return expectedSize ?? downloaded;
}

export const getSlackFileTool = createTool({
  id: 'get_slack_file',
  description:
    'Download a Slack file or custom emoji into the thread sandbox and return its saved path. Pass :emoji-name: for a custom emoji. Pass a Slack file id such as F0123ABCD, or a Slack file permalink containing one. Use fetch_url for web URLs and read_canvas for canvases. Use view_image with the saved path when you need to inspect an image.',
  inputSchema: z.strictObject({
    file: z
      .string()
      .min(1)
      .describe(
        'Slack file id, file permalink, or custom emoji shortcode such as :party-parrot:.'
      ),
    filename: z.string().optional().describe('Optional name to save it as.'),
  }),
  outputSchema: z.strictObject({
    path: z.string(),
    filename: z.string(),
    mimeType: z.string().optional(),
    size: z.number(),
  }),
  transform: display('downloading a Slack file'),
  execute: async ({ file, filename }, context) => {
    const sandbox = await requireSandbox(context.requestContext);
    const signal = context.abortSignal;

    if (/^:[^:]+:(?::skin-tone-[2-6]:)?$/.test(file.trim())) {
      return downloadEmoji({
        shortcode: file,
        filename,
        sandbox,
        requestContext: context.requestContext,
        signal,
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
    const url = slackFileUrl({
      file: fileInfo,
      missing: `Could not resolve a download URL for Slack file ${fileId}. It may have been deleted, or the bot may not have access to it.`,
    });
    // Slack names every pasted screenshot image.png, so the id keeps them apart.
    const name = safeFilename({
      name:
        filename ?? (fileInfo?.name ? `${fileId}-${fileInfo.name}` : fileId),
      fallback: 'slack-file',
    });
    const path = p('downloads', name);
    await sandbox.retryOnDead(() => sandbox.e2b.files.makeDir(p('downloads')));
    const expectedSize =
      fileInfo?.size ??
      (await fetch(url, {
        headers: { authorization: `Bearer ${env.SLACK_BOT_TOKEN}` },
        method: 'HEAD',
        signal,
      })
        .then((response) => Number(response.headers.get('content-length')))
        .then((size) => (Number.isFinite(size) && size >= 0 ? size : undefined))
        .catch(() => undefined));
    const size = await download({ expectedSize, path, sandbox, signal, url });
    return { path, filename: name, mimeType: fileInfo?.mimetype, size };
  },
});
