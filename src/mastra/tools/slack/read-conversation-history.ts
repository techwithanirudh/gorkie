import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { slack } from '../../chat/client';
import { isComment, isIgnored } from '../../chat/message';
import { channelContext } from '../../lib/context';
import { chatChannelId, parseSlackId, rawId } from '../../lib/ids';
import { spendSlackCall } from '../../lib/slack-budget';
import { input, output, slackMessageSchema } from '../../types/tools/index';
import {
  assertReadableMessages,
  channelLabel,
  formatMessage,
  joinChannel,
  slackDate,
  slackThreadId,
  threadReplies,
} from './utils';

export const readConversationHistoryTool = createTool({
  id: 'read_conversation_history',
  description:
    'Read one chronological page of raw messages from a Slack channel or thread when exact wording matters. Use search_slack for one keyword query, Slack code mode for query-driven or exhaustive conversation analysis, and summarize_thread when a long thread only needs a summary. A channel page holds only top-level messages: the replies are in unreadThreads, and each needs its own read with threadId. The current conversation is always readable; other channels must be public, and public channels are joined automatically.',
  inputSchema: input({
    channelId: z
      .string()
      .optional()
      .describe(
        'Conversation id (slack:C..., slack:D..., or slack:G...) to read conversation-level history. Omit for the current conversation. Never derive this from a user id.'
      ),
    threadId: z
      .string()
      .optional()
      .describe(
        'Thread id (slack:<conversation-id>:ts), Slack message permalink, or message timestamp paired with channelId. Omit for the current conversation.'
      ),
    limit: z.coerce.number().int().min(1).max(1000).default(40),
    cursor: z
      .string()
      .optional()
      .describe('Slack pagination cursor from a previous response.'),
    includeComments: z
      .boolean()
      .default(false)
      .describe(
        'Include messages that start with ##, ;;, aside ##, -- or an em dash. People use those for side remarks they are not asking you to act on, so they are left out unless you ask for them. The result says so when any were dropped.'
      ),
  }),
  outputSchema: output({
    channelId: z.string(),
    messageCount: z.number(),
    messages: z.array(slackMessageSchema),
    unreadThreads: z.array(
      z.strictObject({ threadId: z.string(), replyCount: z.number() })
    ),
    nextCursor: z.string().optional(),
    note: z.string(),
  }),
  transform: {
    display: {
      input: async ({ input }) => {
        const channel = await channelLabel(
          parseSlackId(input?.threadId, { channel: input?.channelId }).channel
        );
        const page = input?.cursor ? ' (next page)' : '';
        if (input?.threadId) {
          return {
            summary: `reading a thread${channel ? ` in ${channel}` : ''}${page}`,
          };
        }
        return {
          summary: `${channel ? `reading ${channel}` : 'reading Slack history'}${page}`,
        };
      },
    },
  },
  execute: async (
    { channelId, threadId, limit, cursor, includeComments },
    context
  ) => {
    const ctx = channelContext(context.requestContext);
    const suppliedThreadId = threadId ?? (channelId ? undefined : ctx.threadId);
    const tid = suppliedThreadId
      ? slackThreadId({ channelId, threadId: suppliedThreadId })
      : undefined;
    const resolvedChannelId = tid
      ? slack.decodeThreadId(tid).channel
      : channelId;
    if (!resolvedChannelId) {
      throw new Error('Pass channelId or threadId, or run inside a thread.');
    }

    const chId = chatChannelId(resolvedChannelId);
    const scope = await assertReadableMessages({
      channelId: chId,
      ctx,
      threadId: tid,
    });
    await joinChannel(chId);

    spendSlackCall(context.requestContext);

    const result = tid
      ? await slack.fetchMessages(tid, { limit, cursor })
      : await slack.fetchChannelMessages(chId, { limit, cursor });

    const readable =
      scope === 'mentions'
        ? result.messages.filter(
            ({ author, isMention }) => author.isMe || isMention
          )
        : result.messages;
    const isDM = rawId(chId).startsWith('D');
    const kept = includeComments
      ? readable
      : readable.filter(
          (message) =>
            message.author.isMe ||
            !(
              isIgnored(message) ||
              (!(isDM || message.isMention) && isComment(message))
            )
        );
    const omitted = readable.length - kept.length;

    const unreadThreads = tid
      ? []
      : result.messages.flatMap((message) => {
          const { count } = threadReplies(message);
          return count > 0
            ? [{ threadId: message.threadId, replyCount: count }]
            : [];
        });
    const unreadReplies = unreadThreads.reduce(
      (total, { replyCount }) => total + replyCount,
      0
    );

    return {
      channelId: chId,
      messageCount: kept.length,
      messages: kept.map(formatMessage),
      unreadThreads,
      nextCursor: result.nextCursor,
      note: [
        `This page has ${kept.length} ${tid ? 'messages of the thread' : 'top-level messages'}.`,
        unreadReplies > 0
          ? `Not read: ${unreadReplies} replies in the ${unreadThreads.length} threads in unreadThreads.`
          : '',
        result.nextCursor
          ? `Not read: anything before ${slackDate(result.nextCursor)}. Pass nextCursor for the page before this one.`
          : '',
        omitted > 0
          ? `Left out: ${omitted} side comments starting with ##, ;;, aside ##, -- or an em dash, which nobody addressed to you. Pass includeComments: true if you need them.`
          : '',
        scope === 'mentions'
          ? "This channel's topic or description keeps AI agents from reading it, so only messages that mention you are here."
          : '',
        unreadReplies > 0 || result.nextCursor
          ? 'Read what the question needs, and tell the person what you did not read.'
          : '',
      ]
        .filter(Boolean)
        .join(' '),
    };
  },
});
