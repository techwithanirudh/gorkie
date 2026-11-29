import { z } from 'zod';
import { env } from '@/env';
import { slack } from '../../chat/client';
import { channelContext } from '../../lib/context';
import { rawId } from '../../lib/ids';
import { assertReadableResource, assertSlackFileHost } from '../slack/utils';

export const canvasIdSchema = z
  .string()
  .regex(
    /^F[A-Z0-9]+$/,
    'Must be a bare Slack file id (e.g. F0123ABCD), not a URL or permalink.'
  )
  .describe('Slack canvas id, e.g. F0123ABCD.');

export function assertCanManageChannel({
  channelId,
  ctx,
}: {
  channelId: string;
  ctx: ReturnType<typeof channelContext>;
}): void {
  if (!ctx.channelId) {
    throw new Error('No current Slack channel to compare against.');
  }
  if (rawId(channelId) !== rawId(ctx.channelId)) {
    throw new Error(
      'Can only manage canvases for the current channel, not other channels.'
    );
  }
}

export function canvasReadOnlyMessage(canvasId: string): string {
  return `Can't edit canvas ${canvasId}: only read access, not write. This canvas's sharing settings need to grant the bot write access (its owner can do this from the canvas's "Manage access" menu in Slack), the canvases:write scope alone isn't enough.`;
}

export async function canvasWriteNeedsApproval({
  canvasId,
  requestContext,
}: {
  canvasId: string;
  requestContext?: Parameters<typeof channelContext>[0];
}): Promise<boolean> {
  const { channelId } = channelContext(requestContext);
  const info = await slack.webClient.files
    .info({ file: canvasId })
    .catch(() => undefined);
  const shared = [
    ...(info?.file?.channels ?? []),
    ...(info?.file?.groups ?? []),
    ...(info?.file?.ims ?? []),
  ];
  return !(
    channelId &&
    shared.length > 0 &&
    shared.every((id) => id === rawId(channelId))
  );
}

export async function readCanvasHtml({
  canvasId,
  currentThreadId,
}: {
  canvasId: string;
  currentThreadId?: string;
}): Promise<{ html: string; title?: string }> {
  const info = await slack.webClient.files.info({ file: canvasId });
  // A canvas shared only in a DM is listed under `ims`.
  await assertReadableResource({
    channelIds: [
      ...(info.file?.channels ?? []),
      ...(info.file?.groups ?? []),
      ...(info.file?.ims ?? []),
    ],
    currentThreadId,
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
  return { html, ...(info.file?.title ? { title: info.file.title } : {}) };
}
