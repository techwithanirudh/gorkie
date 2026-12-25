import { refreshToken } from '@octokit/oauth-methods';
import { env } from '@/env';
import {
  getGitHubCredential,
  removeGitHubCredential,
  setGitHubCredential,
} from '../../db/queries/github';
import { type GitHubCredential, refreshErrorSchema } from '../../types';
import { logger } from '../logger';
import { toAccount } from './device-flow';

const refreshes = new Map<string, Promise<string | undefined>>();

async function refreshAccount({
  account,
  spent,
  userId,
}: {
  account: GitHubCredential;
  spent: string;
  userId: string;
}): Promise<string | undefined> {
  let refreshed: ReturnType<typeof toAccount>;
  try {
    const { authentication } = await refreshToken({
      clientId: env.GITHUB_APP_CLIENT_ID,
      clientSecret: env.GITHUB_APP_CLIENT_SECRET,
      clientType: 'github-app',
      refreshToken: spent,
    });
    refreshed = toAccount(authentication);
  } catch (error) {
    // Never log `error` directly: an octokit refresh failure carries the
    // client_secret and refresh_token. Pull out only the status and error code.
    const parsed = refreshErrorSchema.safeParse(error).data;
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
  const save = async () => {
    // Disconnect or a new sign-in may have replaced the row while GitHub answered.
    const current = await getGitHubCredential(userId);
    if (current?.refreshToken !== spent) {
      return current?.token;
    }
    await setGitHubCredential({
      credential: { ...refreshed, login: account.login },
      userId,
    });
    return refreshed.token;
  };
  // The old refresh token is spent, so losing this pair signs the person out.
  return save().catch(save);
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

  const inFlight = refreshes.get(userId);
  if (inFlight) {
    return inFlight;
  }
  const started = refreshAccount({
    account,
    spent: account.refreshToken,
    userId,
  }).finally(() => refreshes.delete(userId));
  refreshes.set(userId, started);
  return started;
}
