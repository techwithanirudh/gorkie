import { createDeviceCode, exchangeDeviceCode } from '@octokit/oauth-methods';
import { request } from '@octokit/request';
import { z } from 'zod';
import { env } from '@/env';
import type { GitHubCredential } from '../../types/github';
import { logger } from '../logger';
import { githubAccessToken, toCredential } from '.';

type Result<T> = ({ ok: true } & T) | { ok: false; error: string };

async function githubApi({
  path,
  token,
}: {
  path: string;
  token: string;
}): Promise<Result<{ data: unknown }>> {
  try {
    const response = await request(`GET ${path}`, {
      headers: { authorization: `Bearer ${token}`, 'user-agent': 'gorkie' },
      request: { signal: AbortSignal.timeout(10_000) },
    });
    return { ok: true, data: response.data };
  } catch (error) {
    const status = z.object({ status: z.number() }).safeParse(error)
      .data?.status;
    return {
      ok: false,
      error: status ? `GitHub returned ${status}.` : "Couldn't reach GitHub.",
    };
  }
}

export async function githubUser(
  token: string
): Promise<Result<{ login: string }>> {
  const body = await githubApi({ path: '/user', token });
  if (!body.ok) {
    return body;
  }
  const login = z.object({ login: z.string().min(1) }).safeParse(body.data)
    .data?.login;
  return login
    ? { ok: true, login }
    : { ok: false, error: "GitHub didn't return an account for that token." };
}

const installationsSchema = z.object({
  total_count: z.number(),
  installations: z.array(
    z.object({
      id: z.number(),
      account: z.object({ login: z.string() }).nullable(),
      repository_selection: z.enum(['all', 'selected']),
    })
  ),
});

async function listInstallations(
  token: string
): Promise<z.infer<typeof installationsSchema> | undefined> {
  const body = await githubApi({
    path: '/user/installations?per_page=100',
    token,
  });
  if (!body.ok) {
    logger.warn('[github] could not list installations', { error: body.error });
    return;
  }
  return installationsSchema.safeParse(body.data).data;
}

export async function countInstallations(
  token: string
): Promise<number | undefined> {
  return (await listInstallations(token))?.total_count;
}

// A user token from a GitHub App writes only where the App is installed, while
// `permissions.push` on the repo reflects the user alone. An installation
// covers only its own account's repositories, so only that one is checked.
async function installationCovers({
  repository,
  token,
}: {
  repository: string;
  token: string;
}): Promise<boolean> {
  const [owner = '', name = ''] = repository.toLowerCase().split('/');
  const installation = (await listInstallations(token))?.installations.find(
    (entry) => entry.account?.login.toLowerCase() === owner
  );
  if (installation?.repository_selection !== 'selected') {
    return installation !== undefined;
  }
  for (let page = 1; ; page++) {
    // biome-ignore lint/performance/noAwaitInLoops: pages are sequential
    const body = await githubApi({
      path: `/user/installations/${installation.id}/repositories?per_page=100&page=${page}`,
      token,
    });
    const repositories = body.ok
      ? z
          .object({ repositories: z.array(z.object({ name: z.string() })) })
          .safeParse(body.data).data?.repositories
      : undefined;
    if (repositories?.some((entry) => entry.name.toLowerCase() === name)) {
      return true;
    }
    if ((repositories?.length ?? 0) < 100) {
      return false;
    }
  }
}

export type RepoPush = 'allowed' | 'denied' | 'not-installed';

// Fails closed: anything unreadable counts as private with no push.
export async function repoAccess({
  repository,
  userId,
}: {
  repository: string;
  userId: string;
}): Promise<{ private: boolean; push: RepoPush }> {
  const token = await githubAccessToken(userId);
  const body = token
    ? await githubApi({ path: `/repos/${repository}`, token })
    : undefined;
  if (!(token && body?.ok)) {
    return { private: true, push: 'denied' };
  }
  const parsed = z
    .object({
      private: z.boolean().optional(),
      permissions: z.object({ push: z.boolean() }).optional(),
    })
    .safeParse(body.data).data;
  let push: RepoPush = 'denied';
  if (parsed?.permissions?.push === true) {
    push = (await installationCovers({ repository, token }))
      ? 'allowed'
      : 'not-installed';
  }
  return { private: parsed?.private !== false, push };
}

export interface DeviceLogin {
  deviceCode: string;
  expiresIn: number;
  interval: number;
  userCode: string;
  verificationUri: string;
}

export async function startDeviceLogin(): Promise<DeviceLogin> {
  const { data } = await createDeviceCode({
    clientId: env.GITHUB_APP_CLIENT_ID,
    clientType: 'github-app',
  });
  return {
    deviceCode: data.device_code,
    expiresIn: data.expires_in,
    interval: data.interval,
    userCode: data.user_code,
    verificationUri: data.verification_uri,
  };
}

// Resolves to the signed-in account, already confirmed against GitHub.
export async function awaitDeviceLogin({
  deviceCode,
  expiresIn,
  interval,
  signal,
}: DeviceLogin & { signal: AbortSignal }): Promise<
  Result<{ credential: GitHubCredential }>
> {
  const deadline = Date.now() + expiresIn * 1000;
  let waitMs = interval * 1000;

  while (Date.now() < deadline) {
    // biome-ignore lint/performance/noAwaitInLoops: polling is the protocol
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    if (signal.aborted) {
      return { ok: false, error: 'cancelled' };
    }
    try {
      const { authentication } = await exchangeDeviceCode({
        clientId: env.GITHUB_APP_CLIENT_ID,
        clientType: 'github-app',
        code: deviceCode,
      });
      const user = await githubUser(authentication.token);
      if (!user.ok) {
        logger.warn('[github] authorized but could not read the account', {
          error: user.error,
        });
        return { ok: false, error: 'unknown' };
      }
      return {
        ok: true,
        credential: toCredential({ authentication, login: user.login }),
      };
    } catch (error) {
      const code = z
        .object({
          response: z.object({ data: z.object({ error: z.string() }) }),
        })
        .safeParse(error).data?.response.data.error;
      if (code === 'authorization_pending') {
        continue;
      }
      if (code === 'slow_down') {
        waitMs += 5000;
        continue;
      }
      return { ok: false, error: code ?? 'unknown' };
    }
  }
  return { ok: false, error: 'expired_token' };
}
