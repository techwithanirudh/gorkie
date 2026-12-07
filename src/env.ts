import 'dotenv/config';
import { createEnv } from '@t3-oss/env-core';
import { z } from 'zod';
import { slackUserIdSchema } from './mastra/types/user';

export const env = createEnv({
  server: {
    NODE_ENV: z
      .enum(['development', 'production', 'test'])
      .default('development'),

    // Set in .env: the Mastra CLI does not inject it, and `mastra dev` runs
    // with a cwd that is not the repo root. Not `MASTRA_PROJECT_ROOT`: the CLI
    // sets that after .env loads and points it at `.mastra`.
    PROJECT_ROOT: z.string().default(process.cwd()),

    HOST: z.string().default('127.0.0.1'),
    SLACK_BOT_TOKEN: z.string().min(1),
    SLACK_APP_TOKEN: z.string().min(1),
    SLACK_USER_TOKEN: z.string().min(1),
    OPT_IN_CHANNEL: z
      .string()
      .regex(/^[CG][A-Z0-9]+$/, 'must be a Slack channel id')
      .optional(),
    // Bot token of another app in the same workspace that holds
    // channels:write.invites and is a member of OPT_IN_CHANNEL. The main app's
    // install was not granted that scope, so opt-in invites go through it.
    OPT_IN_INVITER_TOKEN: z.string().min(1).optional(),
    LOGS_CHANNEL: z
      .string()
      .regex(/^[CG][A-Z0-9]+$/, 'must be a Slack channel id')
      .optional(),
    MODERATORS: z
      .string()
      .optional()
      .transform(
        (value) =>
          value
            ?.split(',')
            .map((id) => id.trim())
            .filter(Boolean) ?? []
      )
      .pipe(z.array(slackUserIdSchema)),

    HACKCLUB_API_KEY: z.string().min(1),
    AI_GATEWAY_API_KEY: z.string().min(1),

    DATABASE_URL: z.url(),

    LANGFUSE_BASE_URL: z.string().default('https://cloud.langfuse.com'),
    LANGFUSE_PUBLIC_KEY: z.string().min(1),
    LANGFUSE_SECRET_KEY: z.string().min(1),

    E2B_API_KEY: z.string().min(1),

    CREDENTIALS_KEY: z
      .base64()
      .refine((value) => Buffer.from(value, 'base64').length === 32, {
        message:
          'CREDENTIALS_KEY must be 32 bytes, base64 encoded. Generate one with: openssl rand -base64 32',
      }),

    GITHUB_APP_SLUG: z.string().min(1),
    GITHUB_APP_CLIENT_ID: z.string().min(1),
    GITHUB_APP_CLIENT_SECRET: z.string().min(1),

    EXA_API_KEY: z.string().min(1),

    AGENTMAIL_API_KEY: z.string().min(1).optional(),
    EMOJI_PROXY_TOKEN: z.string().min(1).optional(),
  },
  runtimeEnv: process.env,
  emptyStringAsUndefined: true,
});
