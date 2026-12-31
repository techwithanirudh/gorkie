import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { slack } from '../../chat/client';
import { channelContext } from '../../lib/context';
import { parseSlackId } from '../../lib/ids';
import { logger } from '../../lib/logger';
import { redactSecrets } from '../../lib/redact';
import { spendSlackCall } from '../../lib/slack-budget';
import { workDescriptionSchema } from '../../types/progress';
import { requireSandbox, sandboxPath } from '../../workspace';
import { assertReadableChannel, assertReadableMessages } from './utils';

const slackId = z
  .string()
  .min(1)
  .transform((value) => parseSlackId(value).channel ?? value);
const slackTs = z
  .string()
  .min(1)
  .transform((value) => parseSlackId(value).ts ?? value);

const methods = new Map<
  string,
  {
    params: z.ZodType<Record<string, unknown>>;
    channelParam?: string;
    returnsMessages?: true;
  }
>([
  [
    'reactions.get',
    {
      params: z.strictObject({
        channel: slackId,
        timestamp: slackTs,
        full: z.boolean().optional(),
      }),
      channelParam: 'channel',
      returnsMessages: true,
    },
  ],
  [
    'pins.list',
    {
      params: z.strictObject({ channel: slackId }),
      channelParam: 'channel',
      returnsMessages: true,
    },
  ],
  [
    'bookmarks.list',
    {
      params: z.strictObject({ channel_id: slackId }),
      channelParam: 'channel_id',
    },
  ],
  [
    'usergroups.list',
    {
      params: z.strictObject({
        include_count: z.boolean().optional(),
        include_disabled: z.boolean().optional(),
        include_users: z.boolean().optional(),
      }),
    },
  ],
  [
    'usergroups.users.list',
    {
      params: z.strictObject({
        usergroup: z.string().min(1),
        include_disabled: z.boolean().optional(),
      }),
    },
  ],
  ['users.getPresence', { params: z.strictObject({ user: slackId }) }],
  ['team.info', { params: z.strictObject({}) }],
  [
    'emoji.list',
    {
      params: z.strictObject({ include_categories: z.boolean().optional() }),
    },
  ],
]);

export const callSlackApiTool = createTool({
  id: 'call_slack_api',
  description: `Call one of a fixed set of read-only Slack Web API methods and get its raw JSON, for data the dedicated tools do not expose. Allowed methods and their params:
- reactions.get: channel, timestamp, full. Reactions on one message.
- pins.list: channel. Pinned items in a channel.
- bookmarks.list: channel_id. Bookmarks in a channel.
- usergroups.list: include_count, include_disabled, include_users.
- usergroups.users.list: usergroup (S...), include_disabled.
- users.getPresence: user (U...).
- team.info: no params.
- emoji.list: include_categories.
Any other method or param is refused, and never pass a token. Channel params must be the current conversation or a public channel; slack: ids are accepted and converted. For loops, joins, or counting across several calls, use Slack code mode instead.

A response too large to return whole is written in full to a file in the thread sandbox, and only a capped preview comes back. When the preview is truncated, read the file with read_file, or report its path if you have no read_file. If truncated is true and no path came back, the sandbox was unavailable, so narrow the request and call again.`,
  inputSchema: z.strictObject({
    description: workDescriptionSchema,
    method: z.string().min(1).describe('Slack API method, e.g. "pins.list".'),
    params: z
      .record(z.string(), z.unknown())
      .optional()
      .describe('Method arguments as documented by Slack.'),
  }),
  outputSchema: z.strictObject({
    path: z.string().optional(),
    size: z.number(),
    truncated: z.boolean(),
    preview: z.string(),
  }),
  transform: {
    display: {
      input: ({ input }) => ({
        summary: input?.description ?? `calling ${input?.method ?? 'Slack'}`,
      }),
    },
  },
  execute: async ({ method, params = {} }, context) => {
    const allowed = methods.get(method);
    if (!allowed) {
      throw new Error(
        `${method} is not an allowed Slack method. Allowed: ${[...methods.keys()].join(', ')}.`
      );
    }
    const parsed = allowed.params.safeParse(params);
    if (!parsed.success) {
      throw new Error(
        `Bad params for ${method}: ${z.prettifyError(parsed.error)}`
      );
    }
    const args = parsed.data;
    const channel = allowed.channelParam && args[allowed.channelParam];
    if (typeof channel === 'string') {
      const ctx = channelContext(context.requestContext);
      await (allowed.returnsMessages
        ? assertReadableMessages({ channelId: channel, ctx })
        : assertReadableChannel({
            channelId: channel,
            currentThreadId: ctx.threadId,
          }));
    }
    spendSlackCall(context.requestContext);

    // apiCall throws on ok: false, so a returned body is always a success.
    const response = await slack.webClient.apiCall(method, args);
    // emoji.list keys are emoji names, so :token: would lose its image.
    const body = JSON.stringify(
      method === 'emoji.list' ? response : redactSecrets(response),
      null,
      2
    );
    const truncated = body.length > 16_384;
    let path: string | undefined;
    if (truncated) {
      try {
        const sandbox = await requireSandbox(context.requestContext);
        const target = sandboxPath('slack-api', `${method}-${Date.now()}.json`);
        await sandbox.retryOnDead(async () => {
          await sandbox.e2b.files.write(target, body);
        });
        path = target;
      } catch (error) {
        logger.debug('[call_slack_api] could not save the full response', {
          error,
          method,
        });
      }
    }

    return {
      path,
      size: body.length,
      truncated,
      preview: truncated ? body.slice(0, 16_384) : body,
    };
  },
});
