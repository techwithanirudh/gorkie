import { posix } from 'node:path';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { slack } from '../../chat/client';
import { neutralizeBroadcasts } from '../../chat/message';
import { upload } from '../../config';
import { channelContext } from '../../lib/context';
import { refundUpload, spendUpload } from '../../lib/slack-budget';
import { targetSchema } from '../../types/target';
import { input, output } from '../../types/tools/index';
import { requireSandbox } from '../../workspace';
import { assertCanPostTo, joinChannel, slackDestination } from './utils';

function notPosted({ error, path }: { error: unknown; path: string }): Error {
  return new Error(
    `${path} could not be uploaded, so nothing was posted to Slack. ${error instanceof Error ? error.message : String(error)}`,
    { cause: error }
  );
}

async function sendToSlack({
  file: { name, path, size },
  sandbox,
  signal,
}: {
  file: { name: string; path: string; size: number };
  sandbox: Awaited<ReturnType<typeof requireSandbox>>;
  signal?: AbortSignal;
}): Promise<string> {
  const created = await slack.webClient.files.getUploadURLExternal({
    filename: name,
    length: size,
  });
  if (!(created.upload_url && created.file_id)) {
    throw new Error('Slack did not return an upload URL.');
  }
  const source = await sandbox.retryOnDead(() =>
    sandbox.vm.files.read(path, { format: 'stream', signal })
  );
  let uploaded = 0;
  const body = source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        uploaded += chunk.byteLength;
        controller.enqueue(chunk);
      },
    })
  );
  // Node's undici requires `duplex: 'half'` for a stream body, and the DOM
  // `RequestInit` type does not declare it.
  const streamed: RequestInit & { duplex: 'half' } = {
    body,
    duplex: 'half',
    method: 'POST',
    signal,
  };
  const sent = await fetch(created.upload_url, streamed);
  if (!sent.ok) {
    throw new Error(`Upload to Slack failed with ${sent.status}.`);
  }
  // A stream the sandbox provider reclaims ends cleanly rather than erroring, and
  // Slack accepts a body shorter than the promised length, so a truncated
  // file would otherwise publish looking intact.
  if (uploaded !== size) {
    throw new Error(
      `It was truncated in transit: sent ${uploaded} of ${size} bytes. Try the upload again.`
    );
  }
  return created.file_id;
}

export const uploadFileTool = createTool({
  id: 'upload_file',
  description: `Upload files from the sandbox to Slack as one message, in the order given. Put files that belong together in one call: a turn can post at most ${upload.maxPerTurn} of these messages. If any file fails, nothing is posted. Defaults to the current thread; pass target to send it elsewhere. Channel and thread targets must be in the channel this conversation is already in; user targets must be the requester themselves.`,
  inputSchema: input({
    files: z
      .array(
        z.strictObject({
          path: z
            .string()
            .min(1)
            .describe(
              'Path to the file in the sandbox (relative to the working dir).'
            ),
          filename: z
            .string()
            .optional()
            .describe('Optional filename shown in Slack.'),
        })
      )
      .min(1)
      .max(
        upload.maxFiles,
        `One message holds at most ${upload.maxFiles} files, so nothing was posted. Zip them all in the sandbox and upload that one archive instead of splitting them over several calls.`
      )
      .describe(
        `Up to ${upload.maxFiles} files. For more, zip them in the sandbox and send the one archive.`
      ),
    comment: z
      .string()
      .optional()
      .describe('Optional message to post alongside the files.'),
    target: targetSchema
      .optional()
      .describe('Optional destination other than the current thread.'),
  }),
  outputSchema: output({
    files: z.array(
      z.strictObject({
        filename: z.string(),
        path: z.string(),
        fileId: z.string(),
      })
    ),
  }),
  transform: {
    display: {
      input: ({ input }) => {
        const files = input?.files ?? [];
        const [first] = files;
        return {
          summary:
            files.length === 1 && first?.path
              ? `uploading ${posix.basename(first.path)}`
              : `uploading ${files.length || 'some'} files`,
        };
      },
    },
  },
  execute: async ({ files, comment, target }, context) => {
    const sandbox = await requireSandbox(context.requestContext);

    const sized: { name: string; path: string; size: number }[] = [];
    for (const { path, filename } of files) {
      // biome-ignore lint/performance/noAwaitInLoops: when the sandbox has timed out, retryOnDead restarts it for one call and fails the others beside it
      const { size } = await sandbox
        .retryOnDead(() => sandbox.vm.files.getInfo(path))
        .catch((error: unknown) => {
          throw notPosted({ error, path });
        });
      if (size > upload.maxBytes) {
        throw new Error(
          `${path} is ${Math.round(size / 1_000_000)}MB, over the ${upload.maxBytes / 1_000_000}MB upload limit, so nothing was posted.`
        );
      }
      sized.push({
        name: filename ?? (posix.basename(path) || 'file'),
        path,
        size,
      });
    }

    const ctx = channelContext(context.requestContext);
    const resolved =
      target ??
      (ctx.threadId
        ? { type: 'thread' as const, id: ctx.threadId }
        : undefined);
    if (!resolved) {
      throw new Error('No current thread to upload to.');
    }
    assertCanPostTo({ target: resolved, ctx });
    const destination = slackDestination(resolved);
    if (destination.channel) {
      await joinChannel(destination.channel);
    }
    const channel = destination.userId
      ? (
          await slack.webClient.conversations.open({
            users: destination.userId,
          })
        ).channel?.id
      : destination.channel;
    if (!channel) {
      throw new Error(
        'That destination has no channel to upload to, so nothing was uploaded.'
      );
    }

    const sent = await Promise.all(
      sized.map(async (file) => {
        try {
          const fileId = await sendToSlack({
            file,
            sandbox,
            signal: context.abortSignal,
          });
          return { filename: file.name, path: file.path, fileId };
        } catch (error) {
          context.abortSignal?.throwIfAborted();
          throw notPosted({ error, path: file.path });
        }
      })
    );
    // Mastra stops waiting for a stopped tool but does not cancel it.
    context.abortSignal?.throwIfAborted();
    const [first, ...rest] = sent.map(({ fileId, filename }) => ({
      id: fileId,
      title: filename,
    }));
    if (!first) {
      throw new Error('No files to upload.');
    }
    spendUpload(context.requestContext);
    await slack.webClient.files
      .completeUploadExternal({
        channel_id: channel,
        files: [first, ...rest],
        initial_comment: comment && neutralizeBroadcasts(comment),
        thread_ts: destination.threadTs,
      })
      .catch((error: unknown) => {
        refundUpload(context.requestContext);
        throw error;
      });
    return { files: sent };
  },
});
