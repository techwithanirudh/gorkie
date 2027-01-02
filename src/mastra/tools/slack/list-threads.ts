import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { slack } from '../../chat/client';
import { isIgnored } from '../../chat/message';
import { channelContext } from '../../lib/context';
import { chatChannelId } from '../../lib/ids';
import { spendSlackCall } from '../../lib/slack-budget';
import { input, output, slackMessageSchema } from '../../types/tools/index';
import {
  assertReadableMessages,
  channelLabel,
  formatMessage,
  joinChannel,
  slackDate,
  threadReplies,
} from './utils';

export const listThreadsTool = createTool({
  id: 'list_threads',
  description:
    'List recent threads in a Slack channel. The current conversation is always readable; other channels must be public, and public channels are joined automatically. Defaults to the current channel.',
  inputSchema: input({
    channelId: z
      .string()
      .optional()
      .describe(
        'Conversation id (slack:C..., slack:D..., or slack:G...); defaults to the current conversation.'
      ),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    cursor: z.string().optional(),
  }),
  outputSchema: output({
    channelId: z.string(),
    threads: z.array(
      z.strictObject({
        id: z.string(),
        replyCount: z.number().optional(),
        lastReplyAt: z.string().optional(),
        rootMessage: slackMessageSchema,
      })
    ),
    nextCursor: z.string().optional(),
    note: z.string().optional(),
  }),
  transform: {
    display: {
      input: async ({ input }) => ({
        summary: `listing threads${await channelLabel(input?.channelId).then((c) => (c ? ` in ${c}` : ''))}${input?.cursor ? ' (next page)' : ''}`,
      }),
    },
  },
  execute: async ({ channelId, limit, cursor }, context) => {
    spendSlackCall(context.requestContext);
    const ctx = channelContext(context.requestContext);
    const id = channelId ?? ctx.channelId;
    if (!id) {
      throw new Error('No channel to list threads from.');
    }

    const chId = chatChannelId(id);
    await assertReadableMessages({ channelId: chId, ctx });
    await joinChannel(chId);

    // slack.listThreads drops every thread past `limit` on a page and still
    // returns a cursor beyond them, so no later page would show them.
    const page = await slack.fetchChannelMessages(chId, {
      limit: Math.min(limit * 3, 200),
      cursor,
    });
    const threads = page.messages
      .flatMap((message) => {
        const { count, latestAt } = threadReplies(message);
        return count > 0
          ? [
              {
                id: message.threadId,
                replyCount: count,
                lastReplyAt: latestAt,
                rootMessage: isIgnored(message)
                  ? {
                      ...formatMessage(message),
                      attachments: [],
                      text: '(left out: it starts with ##, ;; or aside ##, so it is not for you)',
                    }
                  : formatMessage(message),
              },
            ]
          : [];
      })
      .reverse();
    const shown = threads.slice(0, limit);
    const nextCursor =
      threads.length > limit ? shown.at(-1)?.rootMessage.id : page.nextCursor;
    return {
      channelId: chId,
      threads: shown,
      nextCursor,
      note: nextCursor
        ? `Threads started before ${slackDate(nextCursor)} are not listed here, even ones with newer replies. Pass nextCursor to list them.`
        : undefined,
    };
  },
});
