import { posix } from 'node:path';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { slack } from '../../chat/client';
import { neutralizeBroadcasts } from '../../chat/message';
import { upload } from '../../config';
import { rawId } from '../../lib/ids';
import { display, type SlackTurn, slackTurn } from '../../lib/tool';
import { targetSchema } from '../../types/target';
import { requireSandbox } from '../../workspace';
import {
  countBytes,
  joinChannel,
  type SlackDestination,
  slackDestination,
} from './utils';

async function uploadChannel({
  destination,
  turn,
}: {
  destination: SlackDestination;
  turn: SlackTurn;
}): Promise<string> {
  if (destination.kind !== 'user') {
    if (destination.channel !== rawId(turn.channelId)) {
      throw new Error(
        'gorkie can only post into the channel this conversation is already in, not another channel. Ask someone in that channel to post there instead.'
      );
    }
    await joinChannel(destination.channel);
    return destination.channel;
  }
  if (destination.userId !== rawId(turn.userId)) {
    throw new Error(
      'gorkie can only DM the person currently asking, not a third party on their behalf. Ask that person to message gorkie directly instead.'
    );
  }
  const { channel } = await slack.webClient.conversations.open({
    users: destination.userId,
  });
  if (!channel?.id) {
    throw new Error(
      'That destination has no channel to upload to, so nothing was uploaded.'
    );
  }
  return channel.id;
}

export const uploadFileTool = createTool({
  id: 'upload_file',
  description:
    'Upload a file from the sandbox to Slack. Defaults to the current thread; pass target to send it elsewhere. Channel and thread targets must be in the channel this conversation is already in; user targets must be the requester themselves.',
  inputSchema: z.strictObject({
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
    comment: z
      .string()
      .optional()
      .describe('Optional message to post alongside the file.'),
    target: targetSchema
      .optional()
      .describe('Optional destination other than the current thread.'),
  }),
  transform: display<{ path?: string }>(
    (input) =>
      `uploading ${input?.path ? posix.basename(input.path) : 'a file'}`
  ),
  execute: async ({ path, filename, comment, target }, context) => {
    const sandbox = await requireSandbox(context.requestContext);

    const stat = await sandbox.retryOnDead(() =>
      sandbox.e2b.files.getInfo(path)
    );
    if (stat.size > upload.maxBytes) {
      throw new Error(
        `${path} is ${Math.round(stat.size / 1_000_000)}MB, over the ${upload.maxBytes / 1_000_000}MB upload limit.`
      );
    }
    const name = filename ?? (posix.basename(path) || 'file');

    const turn = slackTurn(context.requestContext);
    const destination = slackDestination(
      target ?? { type: 'thread', id: turn.threadId }
    );
    const channel = await uploadChannel({ destination, turn });

    const created = await slack.webClient.files.getUploadURLExternal({
      filename: name,
      length: stat.size,
    });
    if (!(created.upload_url && created.file_id)) {
      throw new Error('Slack did not return an upload URL.');
    }
    const source = await sandbox.retryOnDead(() =>
      // The read is drained at whatever rate Slack accepts bytes, and the idle
      // window defaults to the 60s request timeout, so a large file over a
      // slow link trips it partway through. 0 disables it.
      sandbox.e2b.files.read(path, {
        format: 'stream',
        streamIdleTimeoutMs: 0,
      })
    );
    const uploaded = countBytes();
    // Node's undici requires `duplex: 'half'` for a stream body, and the DOM
    // `RequestInit` type does not declare it.
    const streamed: RequestInit & { duplex: 'half' } = {
      body: source.pipeThrough(uploaded.stream),
      duplex: 'half',
      method: 'POST',
    };
    const sent = await fetch(created.upload_url, streamed);
    if (!sent.ok) {
      throw new Error(`Upload to Slack failed with ${sent.status}.`);
    }
    // A stream E2B reclaims server-side ends cleanly rather than erroring, and
    // Slack accepts a body shorter than the promised length, so a truncated
    // file would otherwise publish looking intact.
    if (uploaded.counter.bytes !== stat.size) {
      throw new Error(
        `${path} was truncated in transit: sent ${uploaded.counter.bytes} of ${stat.size} bytes. Nothing was posted to Slack, try the upload again.`
      );
    }
    await slack.webClient.files.completeUploadExternal({
      channel_id: channel,
      files: [{ id: created.file_id, title: name }],
      initial_comment: comment && neutralizeBroadcasts(comment),
      thread_ts:
        destination.kind === 'thread' ? destination.threadTs : undefined,
    });
    return { filename: name, path, fileId: created.file_id };
  },
});
