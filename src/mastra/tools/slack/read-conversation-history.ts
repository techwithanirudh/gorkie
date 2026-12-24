import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { isAgentAsidePrefix, readScope } from '../../chat/agent-tags';
import { slack } from '../../chat/client';
import { isComment, rawText } from '../../chat/message';
import { channelContext } from '../../lib/context';
import { chatChannelId } from '../../lib/ids';
import { spendSlackCall } from '../../lib/slack-budget';
import { input, output, slackMessageSchema } from '../../types/tools/index';
import {
  assertAgentCanReadMessages,
  assertReadableChannel,
  channelLabel,
  formatMessage,
  joinChannel,
  slackThreadId,
} from './utils';

export const readConversationHistoryTool = createTool({
  id: 'read_conversation_history',
  description:
    'Read one chronological page of raw messages from a Slack channel or thread when exact wording matters. Use search_slack for one keyword query, Slack code mode for query-driven or exhaustive conversation analysis, and summarize_thread when a long thread only needs a summary. The current conversation is always readable; other channels must be public, and public channels are joined automatically.',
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
        'Include messages whose first line starts with ##. People use those for side remarks they are not asking you to act on, so they are left out unless you ask for them. The result says so when any were dropped.'
      ),
  }),
  outputSchema: output({
    channelId: z.string(),
    messages: z.array(slackMessageSchema),
    nextCursor: z.string().optional(),
    note: z.string().optional(),
  }),
  transform: {
    display: {
      input: async ({ input }) => {
        const channel = await channelLabel(input?.threadId ?? input?.channelId);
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
      output: ({ input, output }) => ({
        summary: `read ${output?.messages.length ?? 0} messages from ${input?.threadId ?? input?.channelId ?? output?.channelId ?? 'the current conversation'}`,
      }),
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
    await assertReadableChannel({
      channelId: chId,
      currentThreadId: ctx.threadId,
    });
    const policy = await assertAgentCanReadMessages({
      channelId: chId,
      threadId: tid,
      currentThreadId: ctx.threadId,
    });
    await joinChannel(chId);

    spendSlackCall(context.requestContext);

    const result = tid
      ? await slack.fetchMessages(tid, { limit, cursor })
      : await slack.fetchChannelMessages(chId, { limit, cursor });

    const directOnly = readScope(policy.rules) === 'direct-mentions-only';
    const readable = result.messages.filter(
      (message) =>
        !isAgentAsidePrefix(rawText(message)) &&
        (!directOnly || message.isMention === true)
    );
    const kept = includeComments
      ? readable
      : readable.filter((message) => !isComment(message));
    const omitted = readable.length - kept.length;

    return {
      channelId: chId,
      messages: kept.map(formatMessage),
      nextCursor: result.nextCursor,
      note:
        omitted > 0
          ? `${omitted} ${omitted === 1 ? 'message' : 'messages'} starting with ## were left out of this page. They are side comments nobody addressed to you. Call this again with includeComments: true if you need them.`
          : undefined,
    };
  },
});
