import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { resolveUserProfile } from '../../chat/names';
import { channelContext } from '../../lib/context';
import { rawId } from '../../lib/ids';
import { spendSlackCall } from '../../lib/slack-budget';
import { input, output } from '../../types/tools/index';

export const getUserTool = createTool({
  id: 'get_user',
  description:
    "Look up one Slack user's profile by raw user id, such as U0123ABCD. Returns display name, pronouns, title and a profile picture URL. The real name, timezone, status, custom profile fields and email come back only when it is the person asking. Use search_slack instead when you only know the person's name.",
  inputSchema: input({
    userId: z.string().min(1).describe('Slack user id, e.g. U123ABC'),
  }),
  outputSchema: output({
    userId: z.string(),
    userName: z.string().optional(),
    fullName: z.string().optional(),
    pronouns: z.string().optional(),
    title: z.string().optional(),
    status: z.string().optional(),
    timezone: z.string().optional(),
    timezoneLabel: z.string().optional(),
    fields: z
      .array(z.object({ label: z.string(), value: z.string() }))
      .optional(),
    email: z.string().optional(),
    avatarUrl: z.string().optional(),
  }),
  transform: {
    display: {
      input: ({ input }) => ({
        summary: `looking up a user${input?.userId ? ` ${input.userId}` : ''}`,
      }),
    },
  },
  execute: async ({ userId }, context) => {
    spendSlackCall(context?.requestContext);

    const profile = await resolveUserProfile(userId);
    const isRequester =
      rawId(userId) ===
      rawId(channelContext(context?.requestContext).userId ?? '');
    // Many members are minors, so nobody gets another person's private details,
    // whatever the prompt says.
    const own = isRequester
      ? {
          fullName: profile.realName,
          status: profile.status,
          timezone: profile.timezone,
          timezoneLabel: profile.timezoneLabel,
          fields: profile.fields,
          email: profile.email,
        }
      : {};
    return {
      userId,
      userName: profile.displayName,
      pronouns: profile.pronouns,
      title: profile.title,
      avatarUrl: profile.avatarUrl,
      ...own,
    };
  },
});
