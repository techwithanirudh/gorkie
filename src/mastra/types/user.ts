import { z } from 'zod';

export const slackUserIdSchema = z.string().regex(/^[UW][A-Z0-9]+$/);

// Slack sends an empty array when a profile has no custom fields.
export const profileFieldsSchema = z.union([
  z.array(z.never()).transform(() => ({})),
  z.record(
    z.string(),
    z.looseObject({
      label: z.string().optional(),
      value: z.string().optional(),
    })
  ),
]);
export const userInfoSchema = z.looseObject({
  user: z
    .looseObject({
      name: z.string().nullish(),
      real_name: z.string().nullish(),
      tz: z.string().nullish(),
      tz_label: z.string().nullish(),
      profile: z.looseObject({ email: z.string().nullish() }).nullish(),
    })
    .optional(),
});

export interface UserProfile {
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
