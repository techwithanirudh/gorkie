import { fetchSlackFile } from '@chat-adapter/slack/api';
import type { CanvasesEditArguments } from '@slack/web-api';
import { z } from 'zod';
import { env } from '@/env';
import { slack } from '../../chat/client';
import { channelContext } from '../../lib/context';
import { rawId } from '../../lib/ids';
import { slackError } from '../../lib/slack-error';
import { fileChannels, readableSlackFile, slackFileUrl } from '../slack/utils';

export const canvasIdSchema = z
  .string()
  .regex(
    /^F[A-Z0-9]+$/,
    'Must be a bare Slack file id (e.g. F0123ABCD), not a URL or permalink.'
  )
  .describe('Slack canvas id, e.g. F0123ABCD.');

// A write needs approval unless the canvas is shared only into this channel.
export async function canvasWriteNeedsApproval(
  { canvasId }: { canvasId: string },
  ctx?: { requestContext?: Record<string, unknown> }
): Promise<boolean> {
  const { channelId } = channelContext(ctx?.requestContext);
  const info = await slack.webClient.files
    .info({ file: canvasId })
    .catch(() => undefined);
  const shared = fileChannels(info?.file);
  return !(
    channelId &&
    shared.length > 0 &&
    shared.every((id) => id === rawId(channelId))
  );
}

// Applies one change. `applied` counts the changes of the same request that
// already landed, so a failure tells the model not to repeat them.
export async function editCanvas({
  applied,
  canvasId,
  change,
}: {
  applied?: { done: number; total: number };
  canvasId: string;
  change: CanvasesEditArguments['changes'][number];
}): Promise<void> {
  await slack.webClient.canvases
    .edit({ canvas_id: canvasId, changes: [change] })
    .catch((error: unknown) => {
      const done = applied
        ? ` Applied ${applied.done} of ${applied.total} changes before that, don't repeat them.`
        : '';
      if (slackError(error) === 'restricted_action') {
        throw new Error(
          `Can't edit canvas ${canvasId}: only read access, not write. This canvas's sharing settings need to grant the bot write access (its owner can do this from the canvas's "Manage access" menu in Slack), the canvases:write scope alone isn't enough.${done}`,
          { cause: error }
        );
      }
      if (!applied) {
        throw error;
      }
      throw new Error(`Slack refused change ${applied.done + 1}.${done}`, {
        cause: error,
      });
    });
}

export async function readCanvasHtml({
  canvasId,
  currentThreadId,
}: {
  canvasId: string;
  currentThreadId?: string;
}): Promise<{ html: string; title?: string }> {
  const file = await readableSlackFile({ currentThreadId, fileId: canvasId });
  const url = slackFileUrl({
    file,
    missing: `Could not resolve a content URL for canvas ${canvasId}. It may have been deleted, or the bot may not have access to it.`,
  });
  const response = await fetchSlackFile({ token: env.SLACK_BOT_TOKEN, url });
  // Slack renders a mention as <control><a>@U123</a></control>. Copied into
  // an edit as plain "@U123" it shows as text, so it comes back in the
  // syntax edits take. The line class carries nothing and costs tokens.
  const html = (await response.text())
    .replace(
      /<control\b[^>]*>\s*<a\b[^>]*>([@#][A-Z0-9]+)<\/a>\s*<\/control>/g,
      '![]($1)'
    )
    .replaceAll(' class="line"', '');
  return { html, title: file?.title || undefined };
}
