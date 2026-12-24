import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { activeRuleNames } from '../../chat/agent-tags';
import { channelAgentTags } from '../../chat/agent-tags-policy';
import { channelContext } from '../../lib/context';
import { chatChannelId } from '../../lib/ids';
import { spendSlackCall } from '../../lib/slack-budget';
import { input, output } from '../../types/tools/index';
import { assertReadableChannel, channelLabel } from './utils';

export const getChannelInfoTool = createTool({
  id: 'get_channel_info',
  description:
    'Inspect one Slack channel by id. Returns its name, member count, DM status, and visibility. Defaults to the current channel. The current conversation is always readable; other channels must be public. This does not read messages or discover channels by name.',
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
    agentTags: z.array(z.string()).optional(),
    agentRules: z.array(z.string()).optional(),
    agentTagsUnknown: z.boolean().optional(),
  }),
  transform: {
    display: {
      input: async ({ input }) => ({
        summary: await channelLabel(input?.channelId).then((c) =>
          c ? `looking up ${c}` : 'looking up a channel'
        ),
      }),
      output: ({ output }) => ({
        summary: output?.name ?? output?.channelId ?? 'channel found',
      }),
    },
  },
  execute: async ({ channelId }, context) => {
    const ctx = channelContext(context?.requestContext);
    const id = channelId ?? ctx.channelId;
    if (!id) {
      throw new Error('No channel to inspect.');
    }
    const chId = chatChannelId(id);
    spendSlackCall(context?.requestContext);

    const info = await assertReadableChannel({
      channelId: chId,
      currentThreadId: ctx.threadId,
    });
    const policy = await channelAgentTags(chId);
    return {
      channelId: info.id,
      name: info.name,
      isDM: info.isDM ?? false,
      memberCount: info.memberCount,
      visibility: info.channelVisibility,
      agentTags: policy.tags.map((tag) => `!--${tag.tag}--! (${tag.source})`),
      agentRules: activeRuleNames(policy.rules),
      agentTagsUnknown: policy.status === 'unknown',
    };
  },
});
