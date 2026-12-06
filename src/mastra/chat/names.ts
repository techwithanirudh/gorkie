import type { UsersProfileGetResponse } from '@slack/web-api';
import { z } from 'zod';
import { dayMs } from '../config';
import { rawId } from '../lib/ids';
import { logger } from '../lib/logger';
import { slack } from './client';
import { chat } from './instance';

const profileFieldsSchema = z.record(
  z.string(),
  z.looseObject({ label: z.string().optional(), value: z.string().optional() })
);

const userInfoSchema = z.looseObject({
  user: z
    .looseObject({
      name: z.string().optional(),
      real_name: z.string().optional(),
      tz: z.string().optional(),
      tz_label: z.string().optional(),
      profile: z.looseObject({ email: z.string().optional() }).optional(),
    })
    .optional(),
});

interface UserProfile {
  avatarUrl?: string;
  displayName?: string;
  email?: string;
  fields: { label: string; value: string }[];
  pronouns?: string;
  realName?: string;
  status?: string;
  timezone?: string;
  timezoneLabel?: string;
  title?: string;
}

// Slack sends an unset field as "", which the profile leaves out.
const present = (...values: (string | undefined)[]) => values.find(Boolean);

function toProfile({
  info,
  raw,
}: {
  info: z.infer<typeof userInfoSchema>['user'];
  raw: NonNullable<UsersProfileGetResponse['profile']>;
}): UserProfile {
  const fields = profileFieldsSchema.parse(raw.fields ?? {});
  return {
    avatarUrl: present(raw.image_512, raw.image_192),
    displayName: present(
      raw.display_name,
      raw.real_name,
      info?.real_name,
      info?.name
    ),
    // users.profile.get leaves the email out on some workspaces; users.info has it.
    email: present(info?.profile?.email, raw.email),
    fields: Object.values(fields).flatMap((field) =>
      field.value && field.label
        ? [{ label: field.label, value: field.value }]
        : []
    ),
    pronouns: present(raw.pronouns),
    realName: present(info?.real_name, raw.real_name),
    status: present(raw.status_text),
    timezone: present(info?.tz),
    timezoneLabel: present(info?.tz_label),
    title: present(raw.title),
  };
}

export async function resolveUserProfile(id: string): Promise<UserProfile> {
  const userId = rawId(id);
  const cacheKey = `slack:user-profile:v4:${userId}`;
  const bot = chat();
  const cached = await bot.getState().get<UserProfile>(cacheKey);
  if (cached) {
    return cached;
  }

  const [profileResult, infoResult] = await Promise.allSettled([
    slack.webClient.users.profile.get({ include_labels: true, user: userId }),
    slack.webClient.users.info({ user: userId }),
  ]);
  if (profileResult.status === 'rejected' || !profileResult.value.profile) {
    const cause =
      profileResult.status === 'rejected' ? profileResult.reason : undefined;
    logger.warn('[names] users.profile.get failed', { error: cause, userId });
    throw new Error(
      `Slack profile lookup failed for ${userId}. This says nothing about what the profile contains, so retry before concluding anything.`,
      { cause }
    );
  }
  if (infoResult.status === 'rejected') {
    logger.warn('[names] users.info failed', {
      error: infoResult.reason,
      userId,
    });
    return toProfile({ info: undefined, raw: profileResult.value.profile });
  }
  const profile = toProfile({
    info: userInfoSchema.parse(infoResult.value).user,
    raw: profileResult.value.profile,
  });
  // A profile without users.info has no timezone, which a day of caching would hide.
  await bot
    .getState()
    .set(cacheKey, profile, dayMs)
    .catch(() => undefined);
  return profile;
}
