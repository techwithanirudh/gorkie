import type { RequestContext } from '@mastra/core/request-context';
import { refreshToken } from '@octokit/oauth-methods';
import { z } from 'zod';
import { env } from '@/env';
import {
  getGitHubCredential,
  removeGitHubCredential,
  setGitHubCredential,
} from '../../db/queries/github';
import { getGitHubSettings } from '../../db/queries/settings';
import type {
  GitHubAccess,
  GitHubCredential,
  GitHubPermission,
} from '../../types/github';
import { logger } from '../logger';

export function levelsFor(where: 'dm' | 'thread'): GitHubPermission[] {
  return where === 'dm' ? ['all', 'write', 'never'] : ['all', 'write'];
}

async function read({
  isDM,
  userId,
}: {
  isDM: boolean;
  userId: string;
}): Promise<GitHubAccess> {
  try {
    const [credential, settings] = await Promise.all([
      getGitHubCredential(userId),
      getGitHubSettings(userId),
    ]);
    if (!credential) {
      return { state: 'disconnected' };
    }
    if (!(isDM || settings.threads)) {
      return { state: 'connected', credential, route: { kind: 'handoff' } };
    }
    const level = levelsFor(isDM ? 'dm' : 'thread').includes(
      settings.permission
    )
      ? settings.permission
      : 'write';
    return { state: 'connected', credential, route: { kind: 'direct', level } };
  } catch (error) {
    logger.warn('[github] could not read the connection', { error, userId });
    return { state: 'unreadable' };
  }
}

const perRequest = new WeakMap<RequestContext, Promise<GitHubAccess>>();

export function githubAccess({
  isDM,
  requestContext,
  userId,
}: {
  isDM: boolean;
  requestContext?: RequestContext;
  userId: string;
}): Promise<GitHubAccess> {
  if (!requestContext) {
    return read({ isDM, userId });
  }
  const access = perRequest.get(requestContext) ?? read({ isDM, userId });
  perRequest.set(requestContext, access);
  return access;
}

export function toCredential({
  authentication,
  login,
}: {
  authentication: { expiresAt?: string; refreshToken?: string; token: string };
  login: string;
}): GitHubCredential {
  return {
    expiresAt: authentication.expiresAt
      ? new Date(authentication.expiresAt)
      : undefined,
    login,
    refreshToken: authentication.refreshToken,
    token: authentication.token,
  };
}

const refreshes = new Map<string, Promise<string | undefined>>();

async function refresh({
  account,
  spent,
  userId,
}: {
  account: GitHubCredential;
  spent: string;
  userId: string;
}): Promise<string | undefined> {
  try {
    const { authentication } = await refreshToken({
      clientId: env.GITHUB_APP_CLIENT_ID,
      clientSecret: env.GITHUB_APP_CLIENT_SECRET,
      clientType: 'github-app',
      refreshToken: spent,
    });
    const credential = toCredential({ authentication, login: account.login });
    await setGitHubCredential({ credential, userId });
    return credential.token;
  } catch (error) {
    // Never log `error` directly: an octokit refresh failure carries the
    // client_secret and refresh_token. Pull out only the status and error code.
    const parsed = z
      .object({
        status: z.number().optional(),
        response: z
          .object({
            data: z.object({ error: z.string().optional() }).optional(),
          })
          .optional(),
      })
      .safeParse(error).data;
    const code = parsed?.response?.data?.error;
    logger.warn('[github] token refresh failed', {
      userId,
      status: parsed?.status,
      code,
    });
    const current = await getGitHubCredential(userId);
    if (current && current.refreshToken !== spent) {
      return current.token;
    }
    // Only forget the credential when GitHub says the refresh token itself is
    // dead. A transient failure (network, 5xx, timeout) must not delete it, or a
    // blip logs the user out for good. Keep it and hand back the current token.
    if (code === 'bad_refresh_token') {
      await removeGitHubCredential(userId);
      return;
    }
    return current?.token;
  }
}

export async function githubAccessToken(
  userId: string
): Promise<string | undefined> {
  const account = await getGitHubCredential(userId);
  if (!account) {
    return;
  }
  const expiresSoon =
    account.expiresAt !== undefined &&
    account.expiresAt.getTime() - Date.now() < 5 * 60 * 1000;
  if (!(expiresSoon && account.refreshToken)) {
    return account.token;
  }

  const inFlight =
    refreshes.get(userId) ??
    refresh({ account, spent: account.refreshToken, userId }).finally(() =>
      refreshes.delete(userId)
    );
  refreshes.set(userId, inFlight);
  return inFlight;
}
