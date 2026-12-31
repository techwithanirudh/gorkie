import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { slack } from '../../chat/client';
import { channelContext } from '../../lib/context';
import { chatChannelId } from '../../lib/ids';
import { spendSlackCall } from '../../lib/slack-budget';
import { agentRestrictions, channelTextSchema } from '../../types';
import { input, output } from '../../types/tools/index';
import { assertReadableChannel, channelLabel } from './utils';

export const getChannelInfoTool = createTool({
  id: 'get_channel_info',
  description:
    'Inspect one Slack channel by id. Returns its name, topic, description, member count, DM status, visibility, and the rules its topic or description sets for AI agents. Defaults to the current channel. The current conversation is always readable; other channels must be public. This does not read messages or discover channels by name.',
  inputSchema: input({
    channelId: z
      .string()
      .optional()
      .describe(
        'Conversation id (slack:C..., slack:D..., or slack:G...). Omit for the current conversation. Never derive this from a user id.'
      ),
  }),
  outputSchema: output({
    channelId: z.string(),
    name: z.string().optional(),
    isDM: z.boolean(),
    memberCount: z.number().optional(),
    visibility: z.string().optional(),
    topic: z.string().optional(),
    channelDescription: z.string().optional(),
    agentRules: z.array(z.enum(agentRestrictions)),
  }),
  transform: {
    display: {
      input: async ({ input }) => ({
        summary: await channelLabel(input?.channelId).then((c) =>
          c ? `looking up ${c}` : 'looking up a channel'
        ),
      }),
    },
  },
  execute: async ({ channelId }, context) => {
    const ctx = channelContext(context.requestContext);
    const id = channelId ?? ctx.channelId;
    if (!id) {
      throw new Error('No channel to inspect.');
    }
    const chId = chatChannelId(id);
    spendSlackCall(context.requestContext);

    const info = await assertReadableChannel({
      channelId: chId,
      currentThreadId: ctx.threadId,
    });
    const { purpose, topic } = channelTextSchema.parse(info.metadata);
    const { restrictions } = await slack.policy.rules(chId);
    return {
      channelId: info.id,
      name: info.name,
      isDM: info.isDM ?? false,
      memberCount: info.memberCount,
      visibility: info.channelVisibility,
      topic,
      channelDescription: purpose,
      agentRules: [...restrictions],
    };
  },
});
