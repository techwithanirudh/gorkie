import { z } from 'zod';
import type { ApprovalLevel } from '../lib/approval';

const GITHUB_PERMISSIONS = [
  'all',
  'write',
  'never',
] as const satisfies readonly ApprovalLevel[];

export type GitHubPermission = (typeof GITHUB_PERMISSIONS)[number];

export const githubPermissionSchema = z.enum(GITHUB_PERMISSIONS).catch('all');

export interface GitHubCredential {
  expiresAt: Date | undefined;
  login: string;
  refreshToken: string | undefined;
  token: string;
}

export type GitHubAccess =
  | { state: 'unreadable' }
  | { state: 'disconnected' }
  | {
      state: 'connected';
      credential: GitHubCredential;
      route: { kind: 'direct'; level: GitHubPermission } | { kind: 'handoff' };
    };

export interface GitHubSettings {
  permission: GitHubPermission;
  threads: boolean;
}
