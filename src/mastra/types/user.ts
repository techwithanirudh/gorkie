import { z } from 'zod';

export const slackUserIdSchema = z.string().regex(/^[UW][A-Z0-9]+$/);

export const profileFieldsSchema = z.record(
  z.string(),
  z.looseObject({ label: z.string().optional(), value: z.string().optional() })
);
export const userInfoSchema = z.looseObject({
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
