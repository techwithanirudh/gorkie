import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { resolveUserProfile } from '../../chat/names';
import { channelContext } from '../../lib/context';
import { rawId } from '../../lib/ids';
import { spendSlackCall } from '../../lib/slack-budget';
import { display } from '../../lib/tool';

export const getUserTool = createTool({
  id: 'get_user',
  description:
    "Look up one Slack user's profile by raw user id, such as U0123ABCD. Returns names, pronouns, timezone, title, status, and custom profile fields, a profile picture URL, plus the email address when it is the person asking. Use search_slack instead when you only know the person's name.",
  inputSchema: z.strictObject({
    userId: z.string().min(1).describe('Slack user id, e.g. U123ABC'),
  }),
  outputSchema: z.strictObject({
    userId: z.string(),
    userName: z.string().optional(),
    fullName: z.string().optional(),
    pronouns: z.string().optional(),
    title: z.string().optional(),
    status: z.string().optional(),
    timezone: z.string().optional(),
    timezoneLabel: z.string().optional(),
    fields: z.array(z.object({ label: z.string(), value: z.string() })),
    email: z.string().optional(),
    avatarUrl: z.string().optional(),
  }),
  transform: display<{ userId?: string }>(
    (input) => `looking up a user${input?.userId ? ` ${input.userId}` : ''}`
  ),
  execute: async ({ userId }, context) => {
    spendSlackCall(context?.requestContext);
    const profile = await resolveUserProfile(userId);
    const requester = channelContext(context?.requestContext).userId ?? '';
    return {
      userId,
      userName: profile.displayName,
      fullName: profile.realName,
      pronouns: profile.pronouns,
      title: profile.title,
      status: profile.status,
      timezone: profile.timezone,
      timezoneLabel: profile.timezoneLabel,
      fields: profile.fields,
      email: rawId(userId) === rawId(requester) ? profile.email : undefined,
      avatarUrl: profile.avatarUrl,
    };
  },
});
