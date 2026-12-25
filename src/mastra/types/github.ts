import { z } from 'zod';
import type { ApprovalLevel } from './approval';

const GITHUB_PERMISSIONS = [
  'all',
  'write',
  'never',
] as const satisfies readonly ApprovalLevel[];

export interface GitHubCredential {
  expiresAt: Date | undefined;
  login: string;
  refreshToken: string | undefined;
  token: string;
}

export type RepoPush = 'allowed' | 'denied' | 'not-installed' | 'unknown';

export type GitHubPermission = (typeof GITHUB_PERMISSIONS)[number];

export const githubPermissionSchema = z.enum(GITHUB_PERMISSIONS).catch('all');

export const repositorySchema = z
  .string()
  .regex(
    /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9._-]+$/,
    'Expected "owner/repo".'
  )
  .refine(
    (value) => !['.', '..'].includes(value.split('/')[1]),
    'Expected "owner/repo".'
  );

// What `git check-ref-format --branch` refuses, plus a leading `+`, which would
// make a fetch of the name a forced one.
const INVALID_BRANCH =
  /^[-+/.]|^@?$|[\s\p{Cc}~^:?*[\\]|\.\.|\/[/.]|@\{|\.lock(?:\/|$)|[/.]$/u;

export const branchSchema = z
  .string()
  .refine((value) => !INVALID_BRANCH.test(value), 'Not a valid branch name.')
  .refine(
    (value) => !(value.startsWith('refs/') || value === 'HEAD'),
    'Pass the branch name without a refs/ prefix.'
  );

export const pullRequestRefSchema = z.object({
  owner: z.string(),
  repo: z.string(),
  base: z.string(),
  head: z.string(),
});

export const updatePullRequestSchema = z.object({
  owner: z.string(),
  repo: z.string(),
  pullNumber: z.number(),
  title: z.string().optional(),
  body: z.string().optional(),
  state: z.string().optional(),
  base: z.string().optional(),
  draft: z.boolean().optional(),
});

export interface DeviceLogin {
  deviceCode: string;
  expiresIn: number;
  interval: number;
  userCode: string;
  verificationUri: string;
}

export const oauthErrorSchema = z.object({
  response: z.object({ data: z.object({ error: z.string() }) }),
});

export const refreshErrorSchema = z.object({
  status: z.number().optional(),
  response: z
    .object({ data: z.object({ error: z.string().optional() }).optional() })
    .optional(),
});

export type GitHubAccess =
  | { state: 'unreadable' }
  | { state: 'disconnected' }
  | {
      state: 'connected';
      credential: GitHubCredential;
      direct: boolean;
      level: GitHubPermission;
    };

export interface GitHubSettings {
  permission: GitHubPermission;
  threads: boolean;
}
